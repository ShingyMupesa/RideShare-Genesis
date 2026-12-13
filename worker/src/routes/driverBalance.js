import { Hono } from 'hono';
import { requireAuth } from '../lib/auth.js';
import { newId } from '../lib/ids.js';
import { BadRequest, Forbidden, NotFound } from '../lib/errors.js';
import { recordAuditEvent } from '../lib/audit.js';
import { createPaymentIntent, retrievePaymentIntent } from '../lib/stripe.js';
import { initiateStkPush, queryStkPushStatus, parseCallbackMetadata } from '../lib/mpesa.js';
import { mpesaLimiter } from '../lib/rateLimit.js';
import { requireAdmin } from '../lib/adminAuth.js';
import { ensurePlatformSettingsTable, getSetting } from '../lib/platformSettings.js';

// Driver prepaid balance — solves cash commission collection. A cash ride
// payment (see payments.js) never touches the platform, so there's nothing
// to take a cut *from* at payment time the way a real Stripe/M-Pesa capture
// would be. Instead, every cash payment debits the driving driver's balance
// by the commission owed; drivers top that balance up by card or M-Pesa
// (same provider-verified pattern as driverBilling.js's Pro subscriptions —
// nothing is credited until a provider confirms success server-side), and
// are blocked from posting new offer journeys (see journeys.js) once a
// balance drops below the admin-configurable threshold (platform_settings
// key driver_balance_block_threshold, default 0 — see admin/screens/config.js).

export const driverBalance = new Hono();

let tablesEnsured = false;
export async function ensureDriverBalanceTables(db) {
  if (tablesEnsured) return;
  await ensurePlatformSettingsTable(db);
  await db.exec(
    `CREATE TABLE IF NOT EXISTS driver_balances (user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, currency TEXT NOT NULL, balance REAL NOT NULL DEFAULT 0, updated_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP), PRIMARY KEY (user_id, currency))`
  );
  await db.exec(
    `CREATE TABLE IF NOT EXISTS driver_balance_entries (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, currency TEXT NOT NULL, amount REAL NOT NULL, entry_type TEXT NOT NULL, booking_id TEXT REFERENCES bookings(id) ON DELETE SET NULL, note TEXT, created_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP))`
  );
  await db.exec('CREATE INDEX IF NOT EXISTS idx_driver_balance_entries_user ON driver_balance_entries(user_id, currency, created_at)');
  await db.exec(
    `CREATE TABLE IF NOT EXISTS balance_topups (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, method TEXT NOT NULL, amount REAL NOT NULL, currency TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'PENDING', reference TEXT, created_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP), updated_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP))`
  );
  await db.exec('CREATE INDEX IF NOT EXISTS idx_balance_topups_user ON balance_topups(user_id)');
  tablesEnsured = true;
}

function mpesaConfigFromEnv(env) {
  return {
    consumerKey: env.MPESA_CONSUMER_KEY,
    consumerSecret: env.MPESA_CONSUMER_SECRET,
    shortcode: env.MPESA_SHORTCODE,
    passkey: env.MPESA_PASSKEY,
    environment: env.MPESA_ENV || 'sandbox',
  };
}
const mpesaEnabled = (env) => {
  const c = mpesaConfigFromEnv(env);
  return !!(c.consumerKey && c.consumerSecret && c.shortcode && c.passkey);
};

// Atomic upsert-increment: a fresh row starts at `amount`, an existing one
// adds to it. Always paired with a ledger entry, so a balance is never
// anything but the sum of its own entries — there's no other place the
// number comes from.
async function applyBalanceDelta(db, { userId, currency, amount, entryType, bookingId = null, note = null }) {
  await db
    .prepare(
      `INSERT INTO driver_balances (user_id, currency, balance) VALUES (?, ?, ?)
       ON CONFLICT(user_id, currency) DO UPDATE SET balance = balance + excluded.balance, updated_at = CURRENT_TIMESTAMP`
    )
    .bind(userId, currency, amount)
    .run();
  await db
    .prepare('INSERT INTO driver_balance_entries (id, user_id, currency, amount, entry_type, booking_id, note) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(newId('balanceEntry'), userId, currency, amount, entryType, bookingId, note)
    .run();
}

// A new driver's first rides are commission-free — a reason to come back,
// not a reason to bail on day one. Grace ends at whichever comes first:
// driver_grace_free_rides completed rides, or driver_grace_days since the
// *first* one (so an inactive driver doesn't burn days doing nothing —
// the clock starts when they actually start earning). Both admin-editable
// from the Config screen, defaulting to 5 rides / 7 days. Called from
// payments.js's commissionRateForBooking, which returns 0% whenever this
// is true — so the existing cash-debit code (`commission_amount > 0`)
// already no-ops for a grace-period ride with no changes needed there.
export async function getGraceStatus(db, driverUserId) {
  await ensurePlatformSettingsTable(db);
  // getSetting returns null, not undefined, when nothing is stored — and
  // Number(null) is 0, which Number.isFinite happily accepts, so a bare
  // `Number.isFinite(Number(stored)) ? ... : fallback` silently picks 0
  // over the intended fallback. Must check `stored !== null` first, the
  // same pattern commissionRateFromSettings above already uses.
  const storedRides = await getSetting(db, 'driver_grace_free_rides');
  const freeRides = storedRides !== null && Number.isFinite(Number(storedRides)) ? Number(storedRides) : 5;
  const storedDays = await getSetting(db, 'driver_grace_days');
  const graceDays = storedDays !== null && Number.isFinite(Number(storedDays)) ? Number(storedDays) : 7;

  const row = await db
    .prepare(
      `SELECT COUNT(*) AS rideCount, MIN(p.created_at) AS firstRideAt
       FROM payments p JOIN bookings b ON b.id = p.booking_id JOIN journeys j ON j.id = b.journey_id
       WHERE j.owner_id = ? AND p.status = 'CAPTURED'`
    )
    .bind(driverUserId)
    .first();

  const ridesUsed = Number(row?.rideCount || 0);
  const daysUsed = row?.firstRideAt ? (Date.now() - Date.parse(row.firstRideAt.replace(' ', 'T') + 'Z')) / 86400000 : 0;
  const active = ridesUsed < freeRides && daysUsed < graceDays;
  return {
    active,
    freeRides,
    graceDays,
    ridesRemaining: Math.max(0, freeRides - ridesUsed),
    daysRemaining: Math.max(0, Math.ceil(graceDays - daysUsed)),
  };
}

export async function isDriverInGracePeriod(db, driverUserId) {
  return (await getGraceStatus(db, driverUserId)).active;
}

// This table (despite its name) is the generic per-user Wallet ledger: any
// registered user — rider or driver — can hold a balance here, topped up
// via Card or mobile money (checkout routes below, already generic) and
// spent on rides. Deliberately never withdrawable to cash — see
// lib/driverPayouts.js for the separate, withdrawable ledger that tracks
// real driver earnings instead.

// Pays for a booking out of the payer's Wallet balance. The conditional
// `balance >= ?` in the WHERE clause is what makes this safe against two
// concurrent requests for the same booking: only one can ever see enough
// balance and actually win the UPDATE, the same shape as
// lib/driverPayouts.js's withdrawal reservation.
export async function debitWalletForRide(db, { userId, currency, amount, bookingId }) {
  if (!(amount > 0)) return false;
  await ensureDriverBalanceTables(db);
  const result = await db
    .prepare(`UPDATE driver_balances SET balance = balance - ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ? AND currency = ? AND balance >= ?`)
    .bind(amount, userId, currency, amount)
    .run();
  if (!result.meta?.changes) return false;
  await db
    .prepare('INSERT INTO driver_balance_entries (id, user_id, currency, amount, entry_type, booking_id, note) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(newId('balanceEntry'), userId, currency, -amount, 'wallet_ride_payment', bookingId, 'Paid for a ride with Wallet')
    .run();
  return true;
}

// Refunds a wallet-paid ride straight back into the rider's Wallet — no
// external provider call needed, since the money never left the
// platform's own ledger in the first place.
export async function creditWalletRefund(db, { userId, currency, amount, bookingId }) {
  if (!(amount > 0)) return;
  await ensureDriverBalanceTables(db);
  await applyBalanceDelta(db, { userId, currency, amount, entryType: 'wallet_ride_refund', bookingId, note: 'Ride refunded back to Wallet' });
}

export async function getWalletBalance(db, userId, currency) {
  await ensureDriverBalanceTables(db);
  const row = await db.prepare('SELECT balance FROM driver_balances WHERE user_id = ? AND currency = ?').bind(userId, currency).first();
  return Number(row?.balance || 0);
}

// Called from payments.js when a cash payment is captured. Negative amount
// (a debit) — the only place this module is driven from outside itself.
export async function debitForCashCommission(db, { driverUserId, currency, amount, bookingId }) {
  if (!driverUserId || !(amount > 0)) return;
  await ensureDriverBalanceTables(db);
  await applyBalanceDelta(db, {
    userId: driverUserId,
    currency,
    amount: -amount,
    entryType: 'commission_debit',
    bookingId,
    note: 'Cash ride commission',
  });
}

// Called from lib/paymentSettlement.js's markReversed, only for a payment
// whose commission had already been debited (settled) before a dispute
// resolved against it — a refund must never leave a stale debit sitting
// in the driver's balance for a ride that's since been ruled invalid.
export async function creditBackCommission(db, { driverUserId, currency, amount, bookingId }) {
  if (!driverUserId || !(amount > 0)) return;
  await ensureDriverBalanceTables(db);
  await applyBalanceDelta(db, {
    userId: driverUserId,
    currency,
    amount,
    entryType: 'commission_reversal',
    bookingId,
    note: 'Commission reversed — dispute resolved in the driver’s favour after it was already debited',
  });
}

// Called from journeys.js before accepting a new offer posting.
export async function isDriverBlocked(db, userId) {
  await ensureDriverBalanceTables(db);
  const stored = await getSetting(db, 'driver_balance_block_threshold');
  const threshold = stored !== null && Number.isFinite(Number(stored)) ? Number(stored) : 0;
  const { results } = await db.prepare('SELECT currency, balance FROM driver_balances WHERE user_id = ?').bind(userId).all();
  const over = results.find((r) => Number(r.balance) < threshold);
  if (!over) return { blocked: false, threshold };
  return { blocked: true, threshold, currency: over.currency, balance: Number(over.balance) };
}

function serializeTopup(t) {
  return { id: t.id, method: t.method, amount: t.amount, currency: t.currency, status: t.status, createdAt: t.created_at };
}

async function getOwnTopup(db, id, userId) {
  const topup = await db.prepare('SELECT * FROM balance_topups WHERE id = ?').bind(id).first();
  if (!topup) throw NotFound('Top-up not found');
  if (topup.user_id !== userId) throw Forbidden('You do not have access to this top-up');
  return topup;
}

function validateTopupAmount(amount) {
  const n = Number(amount);
  if (!Number.isFinite(n) || n <= 0) throw BadRequest('amount must be a positive number');
  return n;
}

async function createTopup(db, { userId, method, amount, currency }) {
  const id = newId('balanceTopup');
  await db
    .prepare(`INSERT INTO balance_topups (id, user_id, method, amount, currency, status) VALUES (?, ?, ?, ?, ?, 'PENDING')`)
    .bind(id, userId, method, amount, currency)
    .run();
  return id;
}

async function setTopupStatus(db, id, status, reference) {
  await db
    .prepare('UPDATE balance_topups SET status = ?, reference = COALESCE(?, reference), updated_at = CURRENT_TIMESTAMP WHERE id = ?')
    .bind(status, reference || null, id)
    .run();
}

// Idempotent: the conditional UPDATE means only the first of a
// callback/poll race actually credits the balance.
async function activateTopup(db, topup, meta = {}) {
  const claimed = await db
    .prepare("UPDATE balance_topups SET status = 'CAPTURED', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'PENDING'")
    .bind(topup.id)
    .run();
  if (!claimed.meta?.changes) return;

  await applyBalanceDelta(db, {
    userId: topup.user_id,
    currency: topup.currency,
    amount: topup.amount,
    entryType: 'topup',
    note: `Top-up via ${topup.method}`,
  });

  await recordAuditEvent(db, {
    actorId: topup.user_id,
    eventType: 'driver_balance.topup',
    entityType: 'balance_topup',
    entityId: topup.id,
    metadata: { amount: topup.amount, currency: topup.currency, method: topup.method, ...meta },
  });
}

// ---- Driver: my balance ----------------------------------------------------

driverBalance.get('/me', requireAuth, async (c) => {
  const db = c.env.DB;
  await ensureDriverBalanceTables(db);
  const user = c.get('user');
  const { results: balances } = await db.prepare('SELECT currency, balance FROM driver_balances WHERE user_id = ?').bind(user.id).all();
  const { results: entries } = await db
    .prepare('SELECT * FROM driver_balance_entries WHERE user_id = ? ORDER BY created_at DESC LIMIT 20')
    .bind(user.id)
    .all();
  const status = await isDriverBlocked(db, user.id);
  const grace = await getGraceStatus(db, user.id);
  return c.json({
    balances: balances.map((b) => ({ currency: b.currency, balance: Number(b.balance) })),
    blocked: status.blocked,
    threshold: status.threshold,
    grace,
    entries: entries.map((e) => ({
      id: e.id,
      currency: e.currency,
      amount: Number(e.amount),
      entryType: e.entry_type,
      note: e.note,
      createdAt: e.created_at,
    })),
    checkout: { stripe: !!c.env.STRIPE_SECRET_KEY, mpesa: mpesaEnabled(c.env) },
  });
});

// ---- Stripe top-up -----------------------------------------------------

driverBalance.post('/checkout/stripe', requireAuth, async (c) => {
  const db = c.env.DB;
  const secretKey = c.env.STRIPE_SECRET_KEY;
  if (!secretKey) throw BadRequest('Card payments are not configured on this server');
  await ensureDriverBalanceTables(db);
  const user = c.get('user');
  const body = await c.req.json().catch(() => ({}));
  const amount = validateTopupAmount(body.amount);
  const currency = (body.currency || 'KES').toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw BadRequest('currency must be a 3-letter code');

  const topupId = await createTopup(db, { userId: user.id, method: 'card_stripe', amount, currency });
  let intent;
  try {
    intent = await createPaymentIntent({
      amount,
      currency,
      description: 'Genesis driver balance top-up',
      metadata: { balanceTopupId: topupId, userId: user.id },
      secretKey,
    });
  } catch (err) {
    await setTopupStatus(db, topupId, 'FAILED', null);
    throw BadRequest(err.message || 'Could not start the card payment');
  }
  await setTopupStatus(db, topupId, 'PENDING', intent.id);
  return c.json({ topupId, clientSecret: intent.client_secret }, 201);
});

driverBalance.post('/checkout/stripe/:id/confirm', requireAuth, async (c) => {
  const db = c.env.DB;
  const secretKey = c.env.STRIPE_SECRET_KEY;
  if (!secretKey) throw BadRequest('Card payments are not configured on this server');
  await ensureDriverBalanceTables(db);
  const topup = await getOwnTopup(db, c.req.param('id'), c.get('user').id);
  if (!topup.reference) throw BadRequest('This top-up was never started with Stripe');

  const intent = await retrievePaymentIntent(topup.reference, { secretKey });
  if (intent.status === 'succeeded' && topup.status === 'PENDING') {
    await activateTopup(db, topup, { provider: 'stripe' });
  } else if (['canceled', 'requires_payment_method'].includes(intent.status) && topup.status === 'PENDING') {
    await setTopupStatus(db, topup.id, 'FAILED', null);
  }
  const updated = await db.prepare('SELECT * FROM balance_topups WHERE id = ?').bind(topup.id).first();
  return c.json({ topup: serializeTopup(updated), stripeStatus: intent.status });
});

// ---- M-Pesa top-up -------------------------------------------------------

driverBalance.post('/checkout/mpesa', requireAuth, mpesaLimiter, async (c) => {
  const db = c.env.DB;
  if (!mpesaEnabled(c.env)) throw BadRequest('M-Pesa is not configured on this server');
  await ensureDriverBalanceTables(db);
  const user = c.get('user');
  const body = await c.req.json().catch(() => ({}));
  if (!body.phone) throw BadRequest('phone is required');
  const amount = validateTopupAmount(body.amount);

  const topupId = await createTopup(db, { userId: user.id, method: 'mpesa', amount, currency: 'KES' });
  const origin = c.env.MPESA_CALLBACK_BASE_URL || new URL(c.req.url).origin;
  let stk;
  try {
    stk = await initiateStkPush({
      phone: body.phone,
      amount,
      accountReference: 'GenesisBalance',
      transactionDesc: 'Genesis driver balance top-up',
      callbackUrl: `${origin}/api/driver-balance/mpesa/callback?topupId=${topupId}`,
      config: mpesaConfigFromEnv(c.env),
    });
  } catch (err) {
    await setTopupStatus(db, topupId, 'FAILED', null);
    throw BadRequest(err.message || 'Could not start the M-Pesa payment');
  }
  await setTopupStatus(db, topupId, 'PENDING', stk.checkoutRequestId);
  return c.json({ topupId, customerMessage: stk.customerMessage }, 201);
});

// Public — Safaricom calls this with no auth. Correlated by the topupId in
// the URL and double-checked against the stored CheckoutRequestID, the same
// scheme as /api/payments/mpesa/callback and /api/pro/mpesa/callback.
driverBalance.post('/mpesa/callback', async (c) => {
  const db = c.env.DB;
  const ack = () => c.json({ ResultCode: 0, ResultDesc: 'Accepted' });
  const topupId = c.req.query('topupId');
  const body = await c.req.json().catch(() => ({}));
  const cb = body?.Body?.stkCallback;
  if (!topupId || !cb) return ack();
  await ensureDriverBalanceTables(db);
  const topup = await db.prepare('SELECT * FROM balance_topups WHERE id = ?').bind(topupId).first();
  if (!topup || topup.reference !== cb.CheckoutRequestID || topup.status !== 'PENDING') return ack();
  if (cb.ResultCode === 0) {
    await activateTopup(db, topup, { provider: 'mpesa', ...parseCallbackMetadata(cb.CallbackMetadata?.Item) });
  } else {
    await setTopupStatus(db, topup.id, 'FAILED', null);
  }
  return ack();
});

driverBalance.get('/checkout/mpesa/:id/status', requireAuth, async (c) => {
  const db = c.env.DB;
  await ensureDriverBalanceTables(db);
  let topup = await getOwnTopup(db, c.req.param('id'), c.get('user').id);
  if (topup.status === 'PENDING' && topup.reference && mpesaEnabled(c.env)) {
    const result = await queryStkPushStatus({ checkoutRequestId: topup.reference, config: mpesaConfigFromEnv(c.env) });
    if (!result.pending) {
      if (result.success) await activateTopup(db, topup, { provider: 'mpesa' });
      else await setTopupStatus(db, topup.id, 'FAILED', null);
      topup = await db.prepare('SELECT * FROM balance_topups WHERE id = ?').bind(topup.id).first();
    }
  }
  return c.json({ topup: serializeTopup(topup) });
});

// ---- Admin: visibility + manual adjustment --------------------------------

export const driverBalanceAdmin = new Hono();

driverBalanceAdmin.get('/', requireAdmin, async (c) => {
  const db = c.env.DB;
  await ensureDriverBalanceTables(db);
  const { results } = await db
    .prepare(
      `SELECT b.user_id AS userId, b.currency, b.balance, b.updated_at AS updatedAt, u.full_name AS fullName, u.email
       FROM driver_balances b JOIN users u ON u.id = b.user_id
       ORDER BY b.balance ASC`
    )
    .all();
  return c.json({ balances: results.map((r) => ({ ...r, balance: Number(r.balance) })) });
});

// Manual credit/debit — for comping a driver, correcting a mistaken debit,
// or settling a dispute. Never a replace: always an additive entry, same
// ledger discipline as a real top-up or commission debit.
driverBalanceAdmin.post('/:userId/adjust', requireAdmin, async (c) => {
  const db = c.env.DB;
  await ensureDriverBalanceTables(db);
  const userId = c.req.param('userId');
  const body = await c.req.json().catch(() => ({}));
  const amount = Number(body.amount);
  if (!Number.isFinite(amount) || amount === 0) throw BadRequest('amount must be a non-zero number');
  const currency = (body.currency || 'KES').toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw BadRequest('currency must be a 3-letter code');

  await applyBalanceDelta(db, { userId, currency, amount, entryType: 'admin_adjustment', note: body.note || null });
  await recordAuditEvent(db, {
    eventType: 'driver_balance.admin_adjustment',
    entityType: 'driver_balance',
    entityId: userId,
    metadata: { amount, currency, note: body.note || null },
  });
  const row = await db.prepare('SELECT balance FROM driver_balances WHERE user_id = ? AND currency = ?').bind(userId, currency).first();
  return c.json({ userId, currency, balance: Number(row?.balance || 0) });
});
