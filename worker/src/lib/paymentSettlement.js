import { ensurePlatformSettingsTable, getSetting } from './platformSettings.js';
import { getBookingById } from '../routes/bookings.js';
import { getJourneyById } from '../routes/journeys.js';
import { debitForCashCommission, creditBackCommission } from '../routes/driverBalance.js';
import { creditEarning, clawbackEarning } from './driverPayouts.js';
import { recordAuditEvent } from './audit.js';

// Whether a method's capture actually moved real money, checked live
// (never cached) rather than hardcoded — a captured card_stripe/wallet
// payment is only "the platform actually holds this money" when the
// payment processor backing it is truly configured for real funds, not a
// test/sandbox mode. This is NOT the same question as "did the capture
// succeed" — Stripe/M-Pesa sandboxes report success for fake money too.
// Getting this wrong lets anyone mint a real, withdrawable driver payout
// (see lib/driverPayouts.js) from a payment that moved zero real money:
// pay with a Stripe test card (CLAUDE.md documents the production key is
// test-mode today) or fund a Wallet top-up the same way, then withdraw
// the "earning" as a real M-Pesa/bank transfer. commissionRateForBooking
// and the settlement window itself are unaffected either way — this only
// gates whether a driver payout is ever created from the capture. Mirrors
// backend/src/payments/settlement.js exactly.
function isStripeLive(env) {
  return (env.STRIPE_SECRET_KEY || '').startsWith('sk_live_');
}
function isMpesaLive(env) {
  const { MPESA_CONSUMER_KEY, MPESA_CONSUMER_SECRET, MPESA_SHORTCODE, MPESA_PASSKEY, MPESA_ENV } = env;
  return !!(MPESA_CONSUMER_KEY && MPESA_CONSUMER_SECRET && MPESA_SHORTCODE && MPESA_PASSKEY) && MPESA_ENV === 'production';
}
// A Wallet balance is fungible — it can't tell which top-up funded a given
// spend — so it's only payout-eligible while every currently-active
// top-up rail actually moves real money. If that's ever not precise enough
// (e.g. a long transition period after flipping Stripe live, with stale
// test-funded balances still in wallets), tightening this needs per-topup
// provenance tracking on balance_topups, not a change here.
function isLiveMoneyMethod(env, method) {
  if (method === 'card_stripe') return isStripeLive(env);
  if (method === 'wallet') return isStripeLive(env) || isMpesaLive(env);
  return false;
}

// Confirm-or-auto-settle window on a captured payment, modelled on the
// escrow/pending-balance pattern online marketplaces (Vinted among them)
// use: the thing it protects isn't the money — Genesis never holds rider
// or driver funds (see TrustAndSafety copy) — it's the DRIVER'S commission
// debit. A cash payment is captured (the fare physically changed hands)
// but its commission isn't taken from the driver's balance until the ride
// is actually settled, which happens on whichever comes first:
//   1. The passenger explicitly confirms ("Everything is OK").
//   2. A dispute is filed against it — freezes settlement until an admin
//      resolves it (resolved_denied/resolved_other settles it now;
//      resolved_refunded reverses it — no debit ever happens).
//   3. The confirmation window elapses with no action — the daily cron
//      sweep (see index.js's `scheduled` export) settles it automatically.
// This only changes WHEN the commission debit happens, never whether it
// happens or how much — commissionRateForBooking in payments.js is
// untouched. Mirrors backend/src/payments/settlement.js exactly.

// payments predates these columns; self-provision the same way payments.js
// already does for commission_rate/commission_amount. Default 'confirmed'
// on this ALTER is deliberate: every payment that already exists is
// historical and must stay untouched; only a payment captured *after*
// this ships ever starts life as 'pending' (set explicitly in code, not
// by the column default).
let columnsEnsured = false;
export async function ensureSettlementColumns(db) {
  if (columnsEnsured) return;
  for (const stmt of [
    `ALTER TABLE payments ADD COLUMN settlement_status TEXT NOT NULL DEFAULT 'confirmed'`,
    `ALTER TABLE payments ADD COLUMN confirmation_deadline TEXT`,
    `ALTER TABLE payments ADD COLUMN settled_at TEXT`,
  ]) {
    try {
      await db.exec(stmt);
    } catch (err) {
      if (!/duplicate column/i.test(err.message || '')) throw err;
    }
  }
  columnsEnsured = true;
}

async function confirmationWindowDays(db, env) {
  await ensurePlatformSettingsTable(db);
  const stored = await getSetting(db, 'payment_confirmation_window_days');
  return stored !== null && Number.isFinite(Number(stored)) ? Number(stored) : 2;
}

// Called right after a payment's `status` becomes CAPTURED (cash's
// synchronous authorize+capture, a Stripe confirm, or an M-Pesa
// callback/poll success) — starts the window instead of settling on the
// spot. Returns the fresh row so the caller's response doesn't serialize
// a pre-mutation snapshot.
//
// The deadline is computed by SQLite's own datetime(), not
// `new Date().toISOString()` — both land on the same instant, but
// toISOString()'s "2026-12-14T12:00:00.000Z" and CURRENT_TIMESTAMP's
// "2026-12-12 12:00:00" compare unreliably as plain text (the literal "T"
// always sorts after a space, so two timestamps on the same calendar day
// compare backwards regardless of the actual time of day). Using
// datetime() for both sides keeps every comparison in the one format
// that's safe to compare as text.
export async function markPendingConfirmation(db, env, paymentId) {
  await ensureSettlementColumns(db);
  const windowDays = await confirmationWindowDays(db, env);
  await db
    .prepare(
      `UPDATE payments SET settlement_status = 'pending', confirmation_deadline = datetime('now', '+' || ? || ' days') WHERE id = ? AND settlement_status = 'confirmed' AND settled_at IS NULL`
    )
    .bind(windowDays, paymentId)
    .run();
  return db.prepare('SELECT * FROM payments WHERE id = ?').bind(paymentId).first();
}

// A dispute freezes settlement — the sweep and the passenger's own
// "confirm" button both only ever touch a payment still in 'pending', so
// once this runs neither can finalize it out from under the dispute. A
// no-op if it's already settled by the time the dispute lands; that
// settlement already happened and the dispute proceeds against a
// finalized payment instead, same as it always has.
export async function markDisputed(db, paymentId) {
  await db.prepare(`UPDATE payments SET settlement_status = 'disputed' WHERE id = ? AND settlement_status = 'pending'`).bind(paymentId).run();
}

// A dispute resolved as refunded: the commission debit this payment was
// holding never happens. Safe regardless of current settlement_status (a
// refund can land on a 'disputed' or already-expired-but-not-yet-swept
// 'pending' row alike) — but if the payment had ALREADY settled (confirmed)
// by the time the dispute resolved — the sweep beat the dispute to it, or
// the dispute was filed late, or an earlier resolution on the same dispute
// already settled it — the commission was already debited, and this
// credits it straight back rather than silently relabelling the payment
// as reversed while leaving a stale debit sitting in the driver's balance.
// `refundFraction` (0–1, default 1) is how much of the fare the dispute
// actually refunded — a dispute can be for only part of the fare (see
// routes/disputes.js's refundAmount), so a partial refund claws back only
// that same proportion of the commission/earning, never the whole thing.
export async function markReversed(db, env, paymentId, refundFraction = 1) {
  const before = await db.prepare('SELECT * FROM payments WHERE id = ?').bind(paymentId).first();
  if (!before) return;
  const wasAlreadySettled = before.settlement_status === 'confirmed' && before.settled_at != null;

  await db.prepare(`UPDATE payments SET settlement_status = 'reversed' WHERE id = ?`).bind(paymentId).run();

  if (!wasAlreadySettled) return;

  const booking = await getBookingById(db, before.booking_id);
  const journey = booking ? await getJourneyById(db, booking.journeyId) : null;
  if (!journey?.ownerId) return;

  const fraction = Number.isFinite(refundFraction) ? Math.min(1, Math.max(0, refundFraction)) : 1;

  if (before.method === 'cash' && Number(before.commission_amount) > 0) {
    const amount = Math.round(Number(before.commission_amount) * fraction * 100) / 100;
    if (amount > 0) {
      await creditBackCommission(db, { driverUserId: journey.ownerId, currency: before.currency, amount, bookingId: before.booking_id });
    }
  } else if (isLiveMoneyMethod(env, before.method)) {
    const earning = Math.round((Number(before.amount) - Number(before.commission_amount)) * fraction * 100) / 100;
    if (earning > 0) {
      await clawbackEarning(db, { driverUserId: journey.ownerId, currency: before.currency, amount: earning, paymentId: before.id, bookingId: before.booking_id });
    }
  }
}

// The actual settle step, shared by the passenger's explicit confirmation,
// the daily sweep, and a dispute resolved in the driver's favour. The
// conditional UPDATE (only a 'pending' or 'disputed' row moves) is what
// makes this idempotent — a race between two of those three callers only
// ever debits once, the same pattern driverBalance.js's activateTopup
// already uses for a topup callback vs. poll race.
// `trigger` is purely for the audit trail ('passenger_confirm' | 'sweep' |
// 'dispute_resolved') — it doesn't change what happens, only how it reads
// afterwards. Worth having: tracing exactly which of the three callers
// settled a given payment is otherwise a matter of guessing from timing.
export async function finalizePayment(db, env, paymentId, trigger = 'unspecified') {
  const result = await db
    .prepare(`UPDATE payments SET settlement_status = 'confirmed', settled_at = CURRENT_TIMESTAMP WHERE id = ? AND settlement_status IN ('pending', 'disputed')`)
    .bind(paymentId)
    .run();
  if (!result.meta?.changes) return null;

  const payment = await db.prepare('SELECT * FROM payments WHERE id = ?').bind(paymentId).first();
  const booking = await getBookingById(db, payment.booking_id);
  const journey = booking ? await getJourneyById(db, booking.journeyId) : null;
  if (journey?.ownerId) {
    if (payment.method === 'cash' && Number(payment.commission_amount) > 0) {
      await debitForCashCommission(db, { driverUserId: journey.ownerId, currency: payment.currency, amount: payment.commission_amount, bookingId: payment.booking_id });
    } else if (isLiveMoneyMethod(env, payment.method)) {
      // The platform already holds this money (a real Stripe charge, or a
      // Wallet debit funded by an earlier top-up) — the driver is owed
      // fare minus commission, held in lib/driverPayouts.js's separate
      // ledger until payout_hold_days clears.
      const earning = Number(payment.amount) - Number(payment.commission_amount);
      if (earning > 0) {
        await creditEarning(db, env, { driverUserId: journey.ownerId, currency: payment.currency, amount: earning, paymentId: payment.id, bookingId: payment.booking_id });
      }
    }
  }

  await recordAuditEvent(db, {
    eventType: 'payment.settled',
    entityType: 'payment',
    entityId: payment.id,
    metadata: { bookingId: payment.booking_id, method: payment.method, commissionAmount: payment.commission_amount, trigger },
  });
  return payment;
}

// Daily sweep (called from index.js's `scheduled` export, alongside the
// owner digest): auto-settles anything whose window ran out with no
// confirmation and no (open) dispute. Returns how many it settled. Capped
// per run so a backlog (the sweep having been down for a while) can't turn
// one run into an unbounded loop that risks the Worker's own CPU-time
// limit — anything left over is picked up by the next run instead.
const MAX_SWEEP_BATCH = 500;
export async function sweepDuePayments(db, env) {
  await ensureSettlementColumns(db);
  const { results } = await db
    .prepare(`SELECT id FROM payments WHERE settlement_status = 'pending' AND confirmation_deadline <= CURRENT_TIMESTAMP LIMIT ?`)
    .bind(MAX_SWEEP_BATCH)
    .all();
  let settled = 0;
  for (const row of results) {
    if (await finalizePayment(db, env, row.id, 'sweep')) settled += 1;
  }
  return settled;
}
