import { ensurePlatformSettingsTable, getSetting } from './platformSettings.js';
import { getBookingById } from '../routes/bookings.js';
import { getJourneyById } from '../routes/journeys.js';
import { debitForCashCommission } from '../routes/driverBalance.js';
import { recordAuditEvent } from './audit.js';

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
export async function markPendingConfirmation(db, env, paymentId) {
  await ensureSettlementColumns(db);
  const windowDays = await confirmationWindowDays(db, env);
  const deadline = new Date(Date.now() + windowDays * 86400_000).toISOString();
  await db
    .prepare(
      `UPDATE payments SET settlement_status = 'pending', confirmation_deadline = ? WHERE id = ? AND settlement_status = 'confirmed' AND settled_at IS NULL`
    )
    .bind(deadline, paymentId)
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
// 'pending' row alike).
export async function markReversed(db, paymentId) {
  await db.prepare(`UPDATE payments SET settlement_status = 'reversed' WHERE id = ?`).bind(paymentId).run();
}

// The actual settle step, shared by the passenger's explicit confirmation,
// the daily sweep, and a dispute resolved in the driver's favour. The
// conditional UPDATE (only a 'pending' or 'disputed' row moves) is what
// makes this idempotent — a race between two of those three callers only
// ever debits once, the same pattern driverBalance.js's activateTopup
// already uses for a topup callback vs. poll race.
export async function finalizePayment(db, env, paymentId) {
  const result = await db
    .prepare(`UPDATE payments SET settlement_status = 'confirmed', settled_at = CURRENT_TIMESTAMP WHERE id = ? AND settlement_status IN ('pending', 'disputed')`)
    .bind(paymentId)
    .run();
  if (!result.meta?.changes) return null;

  const payment = await db.prepare('SELECT * FROM payments WHERE id = ?').bind(paymentId).first();
  if (payment.method === 'cash' && Number(payment.commission_amount) > 0) {
    const booking = await getBookingById(db, payment.booking_id);
    const journey = booking ? await getJourneyById(db, booking.journeyId) : null;
    if (journey?.ownerId) {
      await debitForCashCommission(db, {
        driverUserId: journey.ownerId,
        currency: payment.currency,
        amount: payment.commission_amount,
        bookingId: payment.booking_id,
      });
    }
  }

  await recordAuditEvent(db, {
    eventType: 'payment.settled',
    entityType: 'payment',
    entityId: payment.id,
    metadata: { bookingId: payment.booking_id, method: payment.method, commissionAmount: payment.commission_amount },
  });
  return payment;
}

// Daily sweep (called from index.js's `scheduled` export, alongside the
// owner digest): auto-settles anything whose window ran out with no
// confirmation and no (open) dispute. Returns how many it settled.
export async function sweepDuePayments(db, env) {
  await ensureSettlementColumns(db);
  const { results } = await db
    .prepare(`SELECT id FROM payments WHERE settlement_status = 'pending' AND confirmation_deadline <= CURRENT_TIMESTAMP`)
    .all();
  let settled = 0;
  for (const row of results) {
    if (await finalizePayment(db, env, row.id)) settled += 1;
  }
  return settled;
}
