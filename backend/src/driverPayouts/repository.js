import { db } from '../db/connection.js';
import { newId } from '../utils/ids.js';
import { recordAuditEvent } from '../governance/auditLog.js';
import { getSetting } from '../governance/platformSettings.js';
import { encryptSecret, decryptSecret } from '../utils/cryptoBox.js';

// Driver payout ledger — the money side of a card/wallet-paid ride that
// driver_balance/repository.js's Wallet ledger deliberately never touches
// (see database/migrations/0020_driver_payouts.sql for why they're kept
// separate). Mirrors worker/src/lib/driverPayouts.js.

function holdDays() {
  // getSetting returns null, not undefined, when nothing is stored, and
  // Number(null) is 0 — must check `stored !== null` first (same trap
  // documented throughout the codebase; see CLAUDE.md).
  const stored = getSetting('payout_hold_days');
  return stored !== null && Number.isFinite(Number(stored)) ? Number(stored) : 14;
}

function ensureBalanceRow(userId, currency) {
  db.prepare(
    `INSERT INTO driver_payout_balances (user_id, currency) VALUES (?, ?) ON CONFLICT(user_id, currency) DO NOTHING`
  ).run(userId, currency);
}

// Called from payments/settlement.js's finalizePayment when a card_stripe
// or wallet payment settles — the platform actually received this money
// (unlike cash), so the driver is owed amount - commission. Held for
// holdDays() before it's withdrawable, same anti-fraud buffer a real
// payments platform gives itself before letting money leave for good.
export function creditEarning({ driverUserId, currency, amount, paymentId, bookingId }) {
  if (!driverUserId || !(amount > 0)) return;
  const days = holdDays();
  ensureBalanceRow(driverUserId, currency);
  const entryId = newId('payoutEntry');
  if (days <= 0) {
    db.prepare(
      `UPDATE driver_payout_balances SET available = available + ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ? AND currency = ?`
    ).run(amount, driverUserId, currency);
    db.prepare(
      `INSERT INTO driver_payout_entries (id, user_id, currency, amount, entry_type, payment_id, available_at, matured, note)
       VALUES (?, ?, ?, ?, 'earning_credit', ?, CURRENT_TIMESTAMP, 1, 'Ride earning (no hold configured)')`
    ).run(entryId, driverUserId, currency, amount, paymentId || null);
    return;
  }
  db.prepare(
    `UPDATE driver_payout_balances SET pending = pending + ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ? AND currency = ?`
  ).run(amount, driverUserId, currency);
  db.prepare(
    `INSERT INTO driver_payout_entries (id, user_id, currency, amount, entry_type, payment_id, available_at, matured, note)
     VALUES (?, ?, ?, ?, 'earning_credit', ?, datetime('now', '+' || ? || ' days'), 0, 'Ride earning, held ' || ? || ' day(s)')`
  ).run(entryId, driverUserId, currency, amount, paymentId || null, days, days);
}

// Called from payments/settlement.js's markReversed, only for a payment
// whose earning had already been credited before a dispute resolved
// against it. Clawed back from `available` directly — if it had already
// been reserved or paid out via a withdrawal, this can take the balance
// negative, which simply blocks further withdrawals until new earnings
// offset it. No money is clawed back from a driver who was already paid;
// the platform absorbs that specific loss operationally rather than
// chasing it, same tradeoff the settlement window already makes for cash.
export function clawbackEarning({ driverUserId, currency, amount, paymentId, bookingId }) {
  if (!driverUserId || !(amount > 0)) return;
  ensureBalanceRow(driverUserId, currency);
  db.prepare(
    `UPDATE driver_payout_balances SET available = available - ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ? AND currency = ?`
  ).run(amount, driverUserId, currency);
  db.prepare(
    `INSERT INTO driver_payout_entries (id, user_id, currency, amount, entry_type, payment_id, matured, note)
     VALUES (?, ?, ?, ?, 'earning_clawback', ?, 1, 'Earning reversed — dispute resolved against this ride after it was already credited')`
  ).run(newId('payoutEntry'), driverUserId, currency, -amount, paymentId || null);
}

// Daily sweep (called alongside settlement.js's sweepDuePayments) — moves
// any earning_credit entry whose hold has elapsed from `pending` into
// `available`. Idempotent: the conditional UPDATE on the entry itself
// means only the first sweep to see a given row actually moves money.
const MAX_MATURITY_SWEEP_BATCH = 500;
export function sweepMaturedEarnings() {
  const due = db
    .prepare(
      `SELECT id, user_id, currency, amount FROM driver_payout_entries
       WHERE entry_type = 'earning_credit' AND matured = 0 AND available_at <= CURRENT_TIMESTAMP
       LIMIT ?`
    )
    .all(MAX_MATURITY_SWEEP_BATCH);
  let matured = 0;
  for (const row of due) {
    const claimed = db.prepare(`UPDATE driver_payout_entries SET matured = 1 WHERE id = ? AND matured = 0`).run(row.id);
    if (!claimed.changes) continue;
    db.prepare(
      `UPDATE driver_payout_balances SET pending = pending - ?, available = available + ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ? AND currency = ?`
    ).run(row.amount, row.amount, row.user_id, row.currency);
    matured += 1;
  }
  return matured;
}

export function getPayoutBalances(userId) {
  return db.prepare('SELECT currency, available, pending, reserved FROM driver_payout_balances WHERE user_id = ?').all(userId).map((r) => ({
    currency: r.currency,
    available: Number(r.available),
    pending: Number(r.pending),
    reserved: Number(r.reserved),
  }));
}

export function getRecentPayoutEntries(userId, limit = 20) {
  return db.prepare('SELECT * FROM driver_payout_entries WHERE user_id = ? ORDER BY created_at DESC LIMIT ?').all(userId, limit);
}

function last4(destination) {
  const digits = String(destination).replace(/\D/g, '');
  return digits.slice(-4) || null;
}

// The core fix for "two withdrawals at once can get past the hold": this
// conditional UPDATE re-checks `available >= ?` atomically against
// whatever the row *actually* holds at the moment the statement runs, not
// a value read earlier in the request. If two requests race, the second
// one's UPDATE sees the first one's already-applied decrement and fails
// the WHERE clause — `result.changes` comes back 0, and only then does it
// get rejected. Nothing here depends on application-level locking.
export function requestWithdrawal({ userId, amount, currency, method, destination }) {
  if (!(amount > 0)) throw new Error('amount must be a positive number');
  const result = db
    .prepare(
      `UPDATE driver_payout_balances SET available = available - ?, reserved = reserved + ?, updated_at = CURRENT_TIMESTAMP
       WHERE user_id = ? AND currency = ? AND available >= ?`
    )
    .run(amount, amount, userId, currency, amount);
  if (!result.changes) return null; // insufficient withdrawable balance, or lost the race to a concurrent request

  const payoutId = newId('payout');
  db.prepare(
    `INSERT INTO driver_payouts (id, user_id, amount, currency, method, destination_encrypted, destination_last4)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(payoutId, userId, amount, currency, method, encryptSecret(destination), last4(destination));
  db.prepare(
    `INSERT INTO driver_payout_entries (id, user_id, currency, amount, entry_type, payout_id, matured, note)
     VALUES (?, ?, ?, ?, 'withdrawal_reserved', ?, 1, 'Withdrawal requested')`
  ).run(newId('payoutEntry'), userId, currency, -amount, payoutId);

  recordAuditEvent({
    actorId: userId,
    eventType: 'driver_payout.requested',
    entityType: 'driver_payout',
    entityId: payoutId,
    metadata: { amount, currency, method },
  });
  return getPayoutById(payoutId);
}

export function getPayoutById(id) {
  return db.prepare('SELECT * FROM driver_payouts WHERE id = ?').get(id);
}

// The one place the real destination ever comes back out of storage — an
// admin actually sending the money by hand needs it. Every call is
// audited (see routes.js), so "who looked this number up and when" is
// always on record, the same accountability tradeoff as the photo reveal
// in driverVerification.
export function revealDestination(id) {
  const payout = getPayoutById(id);
  if (!payout) return null;
  return decryptSecret(payout.destination_encrypted);
}

export function listPayoutsForUser(userId, limit = 20) {
  return db.prepare('SELECT * FROM driver_payouts WHERE user_id = ? ORDER BY requested_at DESC LIMIT ?').all(userId, limit);
}

export function listPendingPayouts() {
  return db
    .prepare(
      `SELECT p.*, u.full_name AS applicant_name, u.email AS applicant_email
       FROM driver_payouts p JOIN users u ON u.id = p.user_id
       WHERE p.status = 'REQUESTED' ORDER BY p.requested_at ASC`
    )
    .all();
}

// Admin marks a payout as actually sent (after wiring the money by hand
// via M-Pesa/bank). `resolvedBy` must be a real admin identity, never a
// free-text name — see driverVerification's admin-gating fix for the same
// accountability requirement.
export function markPayoutPaid(id, { resolvedBy, note }) {
  const payout = getPayoutById(id);
  if (!payout || payout.status !== 'REQUESTED') return null;
  db.prepare(
    `UPDATE driver_payout_balances SET reserved = reserved - ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ? AND currency = ?`
  ).run(payout.amount, payout.user_id, payout.currency);
  db.prepare(
    `UPDATE driver_payouts SET status = 'PAID', resolved_at = CURRENT_TIMESTAMP, resolved_by = ?, resolution_note = ? WHERE id = ?`
  ).run(resolvedBy, note || null, id);
  db.prepare(
    `INSERT INTO driver_payout_entries (id, user_id, currency, amount, entry_type, payout_id, matured, note)
     VALUES (?, ?, ?, 0, 'withdrawal_paid', ?, 1, 'Withdrawal paid out')`
  ).run(newId('payoutEntry'), payout.user_id, payout.currency, id);
  recordAuditEvent({
    actorId: resolvedBy,
    eventType: 'driver_payout.paid',
    entityType: 'driver_payout',
    entityId: id,
    metadata: { amount: payout.amount, currency: payout.currency, method: payout.method },
  });
  return getPayoutById(id);
}

export function rejectPayout(id, { resolvedBy, note }) {
  const payout = getPayoutById(id);
  if (!payout || payout.status !== 'REQUESTED') return null;
  db.prepare(
    `UPDATE driver_payout_balances SET reserved = reserved - ?, available = available + ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ? AND currency = ?`
  ).run(payout.amount, payout.amount, payout.user_id, payout.currency);
  db.prepare(
    `UPDATE driver_payouts SET status = 'REJECTED', resolved_at = CURRENT_TIMESTAMP, resolved_by = ?, resolution_note = ? WHERE id = ?`
  ).run(resolvedBy, note || null, id);
  db.prepare(
    `INSERT INTO driver_payout_entries (id, user_id, currency, amount, entry_type, payout_id, matured, note)
     VALUES (?, ?, ?, ?, 'withdrawal_released', ?, 1, 'Withdrawal rejected, funds released')`
  ).run(newId('payoutEntry'), payout.user_id, payout.currency, payout.amount, id);
  recordAuditEvent({
    actorId: resolvedBy,
    eventType: 'driver_payout.rejected',
    entityType: 'driver_payout',
    entityId: id,
    metadata: { amount: payout.amount, currency: payout.currency, note: note || null },
  });
  return getPayoutById(id);
}
