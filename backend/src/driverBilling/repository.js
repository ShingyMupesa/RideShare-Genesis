import { db } from '../db/connection.js';
import { newId } from '../utils/ids.js';
import { recordAuditEvent } from '../governance/auditLog.js';
import { BadRequest } from '../utils/errors.js';

// Self-serve, paid driver subscriptions ("Genesis Pro Driver") — mirrors
// worker/src/routes/driverBilling.js. Schema (the commission_rate_pct
// column and subscription_payments table) comes from a real migration here
// (database/migrations/0017_pro_driver_billing.sql, applied by
// runMigrations()) rather than worker's self-provisioning ALTER/CREATE,
// consistent with this backend's convention — see governance/platformSettings.js's
// equivalent note. Only the one-time plan *seeding* (data, not schema) still
// needs to happen lazily here, same as on the worker side.

const PERIOD_MODIFIER = { weekly: '+7 days', monthly: '+1 month', yearly: '+1 year' };

const DEFAULT_PLANS = [
  {
    id: 'plan_pro_monthly',
    name: 'Pro Driver — Monthly',
    description: 'Pay 5% commission instead of 10% on every ride you drive.',
    priceAmount: 500,
    billingPeriod: 'monthly',
    commissionRatePct: 5,
    perks: ['5% commission instead of 10%', 'Keep 95% of every fare'],
  },
  {
    id: 'plan_pro_yearly',
    name: 'Pro Driver — Yearly',
    description: 'Everything in Monthly, two months free.',
    priceAmount: 5000,
    billingPeriod: 'yearly',
    commissionRatePct: 5,
    perks: ['5% commission instead of 10%', 'Keep 95% of every fare', '2 months free vs monthly'],
  },
];

// Seed once, race-safe within a single process via fixed plan IDs + INSERT
// OR IGNORE (matches the worker side, which additionally has to be
// concurrency-safe across isolates — better-sqlite3 is synchronous and
// single-process, so the race worker/driverBilling.js's comment describes
// can't happen here the same way, but the idempotent approach costs nothing
// and keeps the two implementations identical). The platform_settings flag
// stops re-seeding after an admin deletes or replaces the launch plans.
let seedChecked = false;
export function ensurePlansSeeded() {
  if (seedChecked) return;
  seedChecked = true;
  const seeded = db.prepare("SELECT value FROM platform_settings WHERE key = 'pro_plans_seeded'").get();
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM driver_subscription_plans').get();
  if (!seeded && Number(n) === 0) {
    for (const p of DEFAULT_PLANS) {
      db.prepare(
        `INSERT OR IGNORE INTO driver_subscription_plans (id, name, description, price_amount, currency, billing_period, perks_json, active, commission_rate_pct)
         VALUES (?, ?, ?, ?, 'KES', ?, ?, 1, ?)`
      ).run(p.id, p.name, p.description, p.priceAmount, p.billingPeriod, JSON.stringify(p.perks), p.commissionRatePct);
    }
  }
  if (!seeded) {
    db.prepare("INSERT OR IGNORE INTO platform_settings (key, value) VALUES ('pro_plans_seeded', '1')").run();
  }
}

/**
 * The commission percentage a driver's current subscription entitles them
 * to, or null if they have no current subscription with a commission perk.
 * The caller (payments/routes.js) takes the lower of this and the platform
 * rate, so a plan can never *raise* a driver's commission.
 */
export function subscriberCommissionPct(userId) {
  if (!userId) return null;
  ensurePlansSeeded();
  const row = db
    .prepare(
      `SELECT MIN(p.commission_rate_pct) AS pct
       FROM driver_subscriptions s JOIN driver_subscription_plans p ON p.id = s.plan_id
       WHERE s.user_id = ? AND s.status = 'active' AND p.commission_rate_pct IS NOT NULL
         AND (s.ended_at IS NULL OR s.ended_at > CURRENT_TIMESTAMP)`
    )
    .get(userId);
  return row?.pct != null ? Number(row.pct) : null;
}

export function listActivePaidPlans() {
  ensurePlansSeeded();
  return db.prepare('SELECT * FROM driver_subscription_plans WHERE active = 1 AND price_amount > 0 ORDER BY price_amount ASC').all();
}

export function getActivePlan(planId) {
  ensurePlansSeeded();
  const plan = db.prepare('SELECT * FROM driver_subscription_plans WHERE id = ? AND active = 1').get(planId);
  if (plan && !PERIOD_MODIFIER[plan.billing_period]) throw BadRequest('This plan has an unsupported billing period');
  return plan;
}

export function createSubscriptionPayment({ userId, plan, method }) {
  const id = newId('subpay');
  db.prepare(
    `INSERT INTO subscription_payments (id, user_id, plan_id, method, amount, currency, status) VALUES (?, ?, ?, ?, ?, ?, 'PENDING')`
  ).run(id, userId, plan.id, method, plan.price_amount, plan.currency);
  return id;
}

export function setPaymentStatus(id, status, reference) {
  db.prepare('UPDATE subscription_payments SET status = ?, reference = COALESCE(?, reference), updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(
    status,
    reference || null,
    id
  );
}

export function getSubscriptionPaymentById(id) {
  return db.prepare('SELECT * FROM subscription_payments WHERE id = ?').get(id);
}

export function listSubscriptionPaymentsForUser(userId) {
  return db.prepare('SELECT * FROM subscription_payments WHERE user_id = ? ORDER BY created_at DESC LIMIT 20').all(userId);
}

export function getCurrentSubscription(userId) {
  return db
    .prepare(
      `SELECT s.*, p.name AS plan_name, p.commission_rate_pct
       FROM driver_subscriptions s JOIN driver_subscription_plans p ON p.id = s.plan_id
       WHERE s.user_id = ? AND s.status = 'active' AND (s.ended_at IS NULL OR s.ended_at > CURRENT_TIMESTAMP)
       ORDER BY s.ended_at IS NULL DESC, s.ended_at DESC LIMIT 1`
    )
    .get(userId);
}

/**
 * Marks a verified subscription payment CAPTURED and grants one billing
 * period. Idempotent: the conditional UPDATE means only the first of a
 * callback/poll race actually activates anything (mirrors
 * worker/src/routes/driverBilling.js's activateFromPayment exactly).
 */
export function activateFromPayment(payment, meta = {}) {
  const claimed = db
    .prepare("UPDATE subscription_payments SET status = 'CAPTURED', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'PENDING'")
    .run(payment.id);
  if (!claimed.changes) return;

  const plan = db.prepare('SELECT * FROM driver_subscription_plans WHERE id = ?').get(payment.plan_id);
  const modifier = PERIOD_MODIFIER[plan?.billing_period] || '+1 month';

  // Renewal of the same plan stacks onto the time already paid for.
  const current = db
    .prepare(
      `SELECT * FROM driver_subscriptions WHERE user_id = ? AND plan_id = ? AND status = 'active'
         AND ended_at IS NOT NULL AND ended_at > CURRENT_TIMESTAMP ORDER BY ended_at DESC LIMIT 1`
    )
    .get(payment.user_id, payment.plan_id);

  let subscriptionId;
  if (current) {
    subscriptionId = current.id;
    db.prepare('UPDATE driver_subscriptions SET ended_at = datetime(ended_at, ?) WHERE id = ?').run(modifier, current.id);
  } else {
    subscriptionId = newId('subscription');
    db.prepare(
      `INSERT INTO driver_subscriptions (id, user_id, plan_id, status, started_at, ended_at)
       VALUES (?, ?, ?, 'active', CURRENT_TIMESTAMP, datetime('now', ?))`
    ).run(subscriptionId, payment.user_id, payment.plan_id, modifier);
  }
  db.prepare('UPDATE subscription_payments SET subscription_id = ? WHERE id = ?').run(subscriptionId, payment.id);

  recordAuditEvent({
    actorId: payment.user_id,
    eventType: 'driver_subscription.paid',
    entityType: 'driver_subscription',
    entityId: subscriptionId,
    metadata: { planId: payment.plan_id, amount: payment.amount, currency: payment.currency, method: payment.method, ...meta },
  });
}

export function subscriptionRevenue() {
  return db
    .prepare(
      `SELECT currency, COUNT(*) AS payments, SUM(amount) AS total,
              SUM(CASE WHEN created_at > datetime('now', '-30 days') THEN amount ELSE 0 END) AS last30
       FROM subscription_payments WHERE status = 'CAPTURED' GROUP BY currency`
    )
    .all();
}

export function activeSubscriberCount() {
  const row = db
    .prepare("SELECT COUNT(*) AS n FROM driver_subscriptions WHERE status = 'active' AND (ended_at IS NULL OR ended_at > CURRENT_TIMESTAMP)")
    .get();
  return Number(row?.n || 0);
}
