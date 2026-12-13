import { db } from '../db/connection.js';
import { getSetting } from '../governance/platformSettings.js';
import { getJourneyById } from '../journeys/repository.js';
import { getBookingById } from '../bookings/repository.js';
import { debitForCashCommission, creditBackCommission } from '../driverBalance/repository.js';
import { creditEarning, clawbackEarning } from '../driverPayouts/repository.js';
import { recordAuditEvent } from '../governance/auditLog.js';

// Whether a method's capture actually moved real money, checked live
// (never cached) rather than hardcoded — a captured card_stripe/wallet
// payment is only "the platform actually holds this money" when the
// payment processor backing it is truly configured for real funds, not a
// test/sandbox mode. This is NOT the same question as "did the capture
// succeed" — Stripe/M-Pesa sandboxes report success for fake money too.
// Getting this wrong lets anyone mint a real, withdrawable driver payout
// (see driverPayouts/) from a payment that moved zero real money: pay
// with a Stripe test card (CLAUDE.md documents the production key is
// test-mode today) or fund a Wallet top-up the same way, then withdraw
// the "earning" as a real M-Pesa/bank transfer. commissionRateForBooking
// and the settlement window itself are unaffected either way — this only
// gates whether a driver payout is ever created from the capture.
function isStripeLive() {
  return (process.env.STRIPE_SECRET_KEY || '').startsWith('sk_live_');
}
function isMpesaLive() {
  const { MPESA_CONSUMER_KEY, MPESA_CONSUMER_SECRET, MPESA_SHORTCODE, MPESA_PASSKEY, MPESA_ENV } = process.env;
  return !!(MPESA_CONSUMER_KEY && MPESA_CONSUMER_SECRET && MPESA_SHORTCODE && MPESA_PASSKEY) && MPESA_ENV === 'production';
}
// A Wallet balance is fungible — it can't tell which top-up funded a given
// spend — so it's only payout-eligible while every currently-active
// top-up rail actually moves real money. If that's ever not precise enough
// (e.g. a long transition period after flipping Stripe live, with stale
// test-funded balances still in wallets), tightening this needs per-topup
// provenance tracking on balance_topups, not a change here.
function isLiveMoneyMethod(method) {
  if (method === 'card_stripe') return isStripeLive();
  if (method === 'wallet') return isStripeLive() || isMpesaLive();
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
//   3. The confirmation window elapses with no action — the daily sweep
//      settles it automatically, same as case 1.
// This only changes WHEN the commission debit happens, never whether it
// happens or how much — commissionRateForBooking in routes.js is
// untouched.

function confirmationWindowDays() {
  const stored = getSetting('payment_confirmation_window_days');
  return stored !== null && Number.isFinite(Number(stored)) ? Number(stored) : 2;
}

// Called right after a payment's `status` becomes CAPTURED (cash's
// synchronous authorize+capture, a Stripe confirm, or an M-Pesa
// callback/poll success) — starts the window instead of settling on the
// spot. Every pre-existing payment keeps the column's 'confirmed' default
// untouched; only a payment captured after this ships ever becomes
// 'pending'.
//
// The deadline is computed by SQLite's own datetime(), not
// `new Date().toISOString()` — both land on the same instant, but
// toISOString()'s "2026-12-14T12:00:00.000Z" and CURRENT_TIMESTAMP's
// "2026-12-12 12:00:00" compare unreliably as plain text (the literal "T"
// always sorts after a space, so two timestamps on the same calendar day
// compare backwards regardless of the actual time of day). Using
// datetime() for both sides keeps every comparison in the one format
// that's safe to compare as text.
export function markPendingConfirmation(paymentId) {
  const windowDays = confirmationWindowDays();
  db.prepare(
    `UPDATE payments SET settlement_status = 'pending', confirmation_deadline = datetime('now', '+' || ? || ' days') WHERE id = ? AND settlement_status = 'confirmed' AND settled_at IS NULL`
  ).run(windowDays, paymentId);
  // The caller already has a pre-mutation snapshot of this row (it just
  // captured the payment) — hand back the fresh one so a response built
  // from it reflects the pending state instead of serializing stale data.
  return db.prepare('SELECT * FROM payments WHERE id = ?').get(paymentId);
}

// A dispute freezes settlement — the sweep and the passenger's own
// "confirm" button both only ever touch a payment still in 'pending', so
// once this runs neither can finalize it out from under the dispute.
// A no-op if it's already settled (confirmed) by the time the dispute
// lands; that settlement already happened and the dispute proceeds against
// a finalized payment instead, same as it always has.
export function markDisputed(paymentId) {
  db.prepare(`UPDATE payments SET settlement_status = 'disputed' WHERE id = ? AND settlement_status = 'pending'`).run(paymentId);
}

// A dispute resolved as refunded: the commission debit this payment was
// holding never happens. Safe to call regardless of current
// settlement_status (a refund can land on a 'disputed' or already-expired-
// but-not-yet-swept 'pending' row alike) — but if the payment had ALREADY
// settled (confirmed) by the time the dispute resolved — the sweep beat
// the dispute to it, or the dispute was filed late, or an earlier
// resolution on the same dispute already settled it — the commission was
// already debited, and this credits it straight back rather than silently
// relabelling the payment as reversed while leaving a stale debit sitting
// in the driver's balance.
//
// `refundFraction` (0–1, default 1) is how much of the fare the dispute
// actually refunded — a dispute can be for only part of the fare (see
// disputes/routes.js's refundAmount), so a partial refund claws back only
// that same proportion of the commission/earning, never the whole thing.
export function markReversed(paymentId, refundFraction = 1) {
  const before = db.prepare('SELECT * FROM payments WHERE id = ?').get(paymentId);
  if (!before) return;
  const wasAlreadySettled = before.settlement_status === 'confirmed' && before.settled_at != null;

  db.prepare(`UPDATE payments SET settlement_status = 'reversed' WHERE id = ?`).run(paymentId);

  if (!wasAlreadySettled) return;

  const booking = getBookingById(before.booking_id);
  const journey = booking ? getJourneyById(booking.journeyId) : null;
  if (!journey?.ownerId) return;

  const fraction = Number.isFinite(refundFraction) ? Math.min(1, Math.max(0, refundFraction)) : 1;

  if (before.method === 'cash' && Number(before.commission_amount) > 0) {
    const amount = Math.round(Number(before.commission_amount) * fraction * 100) / 100;
    if (amount > 0) {
      creditBackCommission({ driverUserId: journey.ownerId, currency: before.currency, amount, bookingId: before.booking_id });
    }
  } else if (isLiveMoneyMethod(before.method)) {
    const earning = Math.round((Number(before.amount) - Number(before.commission_amount)) * fraction * 100) / 100;
    if (earning > 0) {
      clawbackEarning({ driverUserId: journey.ownerId, currency: before.currency, amount: earning, paymentId: before.id, bookingId: before.booking_id });
    }
  }
}

// The actual settle step, shared by the passenger's explicit confirmation,
// the daily sweep, and a dispute resolved in the driver's favour. The
// conditional UPDATE (only a 'pending' or 'disputed' row moves) is what
// makes this idempotent — a race between two of those three callers only
// ever debits once, the same pattern driverBalance/repository.js's
// activateTopup already uses for a topup callback vs. poll race.
// `trigger` is purely for the audit trail ('passenger_confirm' | 'sweep' |
// 'dispute_resolved') — it doesn't change what happens, only how it reads
// afterwards. Worth having: tracing exactly which of the three callers
// settled a given payment is otherwise a matter of guessing from timing.
export function finalizePayment(paymentId, trigger = 'unspecified') {
  const result = db
    .prepare(`UPDATE payments SET settlement_status = 'confirmed', settled_at = CURRENT_TIMESTAMP WHERE id = ? AND settlement_status IN ('pending', 'disputed')`)
    .run(paymentId);
  if (!result.changes) return null;

  const payment = db.prepare('SELECT * FROM payments WHERE id = ?').get(paymentId);
  const booking = getBookingById(payment.booking_id);
  const journey = booking ? getJourneyById(booking.journeyId) : null;
  if (journey?.ownerId) {
    if (payment.method === 'cash' && Number(payment.commission_amount) > 0) {
      debitForCashCommission({ driverUserId: journey.ownerId, currency: payment.currency, amount: payment.commission_amount, bookingId: payment.booking_id });
    } else if (isLiveMoneyMethod(payment.method)) {
      // The platform already holds this money (a real Stripe charge, or a
      // Wallet debit funded by an earlier top-up) — the driver is owed
      // fare minus commission, held in driverPayouts' separate ledger
      // until payout_hold_days clears (see driverPayouts/repository.js).
      const earning = Number(payment.amount) - Number(payment.commission_amount);
      if (earning > 0) {
        creditEarning({ driverUserId: journey.ownerId, currency: payment.currency, amount: earning, paymentId: payment.id, bookingId: payment.booking_id });
      }
    }
  }

  recordAuditEvent({
    eventType: 'payment.settled',
    entityType: 'payment',
    entityId: payment.id,
    metadata: { bookingId: payment.booking_id, method: payment.method, commissionAmount: payment.commission_amount, trigger },
  });
  return payment;
}

// Daily sweep: auto-settles anything whose window ran out with no
// confirmation and no (open) dispute. Returns how many it settled, purely
// so a caller (a test, a manual admin trigger) can assert on it. Capped
// per run so a backlog (the sweep having been down for a while) can't turn
// one run into an unbounded loop — anything left over is picked up by the
// next run instead.
const MAX_SWEEP_BATCH = 500;
export function sweepDuePayments() {
  const due = db
    .prepare(`SELECT id FROM payments WHERE settlement_status = 'pending' AND confirmation_deadline <= CURRENT_TIMESTAMP LIMIT ?`)
    .all(MAX_SWEEP_BATCH);
  let settled = 0;
  for (const row of due) {
    if (finalizePayment(row.id, 'sweep')) settled += 1;
  }
  return settled;
}
