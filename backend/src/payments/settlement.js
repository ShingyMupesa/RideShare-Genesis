import { db } from '../db/connection.js';
import { getSetting } from '../governance/platformSettings.js';
import { getJourneyById } from '../journeys/repository.js';
import { getBookingById } from '../bookings/repository.js';
import { debitForCashCommission } from '../driverBalance/repository.js';
import { recordAuditEvent } from '../governance/auditLog.js';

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
export function markPendingConfirmation(paymentId) {
  const deadline = new Date(Date.now() + confirmationWindowDays() * 86400_000).toISOString();
  db.prepare(
    `UPDATE payments SET settlement_status = 'pending', confirmation_deadline = ? WHERE id = ? AND settlement_status = 'confirmed' AND settled_at IS NULL`
  ).run(deadline, paymentId);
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
// but-not-yet-swept 'pending' row alike).
export function markReversed(paymentId) {
  db.prepare(`UPDATE payments SET settlement_status = 'reversed' WHERE id = ?`).run(paymentId);
}

// The actual settle step, shared by the passenger's explicit confirmation,
// the daily sweep, and a dispute resolved in the driver's favour. The
// conditional UPDATE (only a 'pending' or 'disputed' row moves) is what
// makes this idempotent — a race between two of those three callers only
// ever debits once, the same pattern driverBalance/repository.js's
// activateTopup already uses for a topup callback vs. poll race.
export function finalizePayment(paymentId) {
  const result = db
    .prepare(`UPDATE payments SET settlement_status = 'confirmed', settled_at = CURRENT_TIMESTAMP WHERE id = ? AND settlement_status IN ('pending', 'disputed')`)
    .run(paymentId);
  if (!result.changes) return null;

  const payment = db.prepare('SELECT * FROM payments WHERE id = ?').get(paymentId);
  if (payment.method === 'cash' && Number(payment.commission_amount) > 0) {
    const booking = getBookingById(payment.booking_id);
    const journey = booking ? getJourneyById(booking.journeyId) : null;
    if (journey?.ownerId) {
      debitForCashCommission({ driverUserId: journey.ownerId, currency: payment.currency, amount: payment.commission_amount, bookingId: payment.booking_id });
    }
  }

  recordAuditEvent({
    eventType: 'payment.settled',
    entityType: 'payment',
    entityId: payment.id,
    metadata: { bookingId: payment.booking_id, method: payment.method, commissionAmount: payment.commission_amount },
  });
  return payment;
}

// Daily sweep: auto-settles anything whose window ran out with no
// confirmation and no (open) dispute. Returns how many it settled, purely
// so a caller (a test, a manual admin trigger) can assert on it.
export function sweepDuePayments() {
  const due = db.prepare(`SELECT id FROM payments WHERE settlement_status = 'pending' AND confirmation_deadline <= CURRENT_TIMESTAMP`).all();
  let settled = 0;
  for (const row of due) {
    if (finalizePayment(row.id)) settled += 1;
  }
  return settled;
}
