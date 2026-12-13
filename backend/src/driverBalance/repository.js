import { db } from '../db/connection.js';
import { newId } from '../utils/ids.js';
import { recordAuditEvent } from '../governance/auditLog.js';
import { getSetting } from '../governance/platformSettings.js';

// Driver prepaid balance — mirrors worker/src/routes/driverBalance.js. See
// that file's header comment for the product rationale (cash never touches
// the platform, so a cash ride's commission is debited from this balance
// instead of taken out of a capture). Schema (driver_balances,
// driver_balance_entries, balance_topups) comes from a real migration here
// (database/migrations/0018_driver_balances.sql, applied by
// runMigrations()), consistent with this backend's convention.

function applyBalanceDelta({ userId, currency, amount, entryType, bookingId = null, note = null }) {
  db.prepare(
    `INSERT INTO driver_balances (user_id, currency, balance) VALUES (?, ?, ?)
     ON CONFLICT(user_id, currency) DO UPDATE SET balance = balance + excluded.balance, updated_at = CURRENT_TIMESTAMP`
  ).run(userId, currency, amount);
  db.prepare(
    'INSERT INTO driver_balance_entries (id, user_id, currency, amount, entry_type, booking_id, note) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(newId('balanceEntry'), userId, currency, amount, entryType, bookingId, note);
}

// A new driver's first rides are commission-free — a reason to come back,
// not a reason to bail on day one. Grace ends at whichever comes first:
// driver_grace_free_rides completed rides, or driver_grace_days since the
// *first* one (so an inactive driver doesn't burn days doing nothing — the
// clock starts when they actually start earning). Mirrors
// worker/src/routes/driverBalance.js's getGraceStatus exactly. Called from
// payments/routes.js's commissionRateForBooking, which returns 0% whenever
// this is true — so the existing cash-debit code (`commission_amount > 0`)
// already no-ops for a grace-period ride with no changes needed there.
export function getGraceStatus(driverUserId) {
  // getSetting returns null, not undefined, when nothing is stored — and
  // Number(null) is 0, which Number.isFinite happily accepts, so a bare
  // `Number.isFinite(Number(stored)) ? ... : fallback` silently picks 0
  // over the intended fallback. Must check `stored !== null` first.
  const storedRides = getSetting('driver_grace_free_rides');
  const freeRides = storedRides !== null && Number.isFinite(Number(storedRides)) ? Number(storedRides) : 5;
  const storedDays = getSetting('driver_grace_days');
  const graceDays = storedDays !== null && Number.isFinite(Number(storedDays)) ? Number(storedDays) : 7;

  const row = db
    .prepare(
      `SELECT COUNT(*) AS rideCount, MIN(p.created_at) AS firstRideAt
       FROM payments p JOIN bookings b ON b.id = p.booking_id JOIN journeys j ON j.id = b.journey_id
       WHERE j.owner_id = ? AND p.status = 'CAPTURED'`
    )
    .get(driverUserId);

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

export function isDriverInGracePeriod(driverUserId) {
  return getGraceStatus(driverUserId).active;
}

// This table (despite its name) is the generic per-user Wallet ledger: any
// registered user — rider or driver — can hold a balance here, topped up
// via Card or mobile money (createTopup/activateTopup below, already
// generic) and spent on rides. It's deliberately never withdrawable to
// cash — see driverPayouts/repository.js for the separate, withdrawable
// ledger that tracks real driver earnings instead.

// Pays for a booking out of the payer's Wallet balance. The conditional
// `balance >= ?` in the WHERE clause is what makes this safe to call from
// two concurrent requests for the same booking (or an over-eager retry):
// only one can ever see enough balance and actually win the UPDATE.
export function debitWalletForRide({ userId, currency, amount, bookingId }) {
  if (!(amount > 0)) return false;
  const result = db
    .prepare(`UPDATE driver_balances SET balance = balance - ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ? AND currency = ? AND balance >= ?`)
    .run(amount, userId, currency, amount);
  if (!result.changes) return false;
  db.prepare(
    'INSERT INTO driver_balance_entries (id, user_id, currency, amount, entry_type, booking_id, note) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(newId('balanceEntry'), userId, currency, -amount, 'wallet_ride_payment', bookingId, 'Paid for a ride with Wallet');
  return true;
}

// Refunds a wallet-paid ride straight back into the rider's Wallet — no
// external provider call needed (unlike a Stripe refund), since the money
// never left the platform's own ledger in the first place.
export function creditWalletRefund({ userId, currency, amount, bookingId }) {
  if (!(amount > 0)) return;
  applyBalanceDelta({ userId, currency, amount, entryType: 'wallet_ride_refund', bookingId, note: 'Ride refunded back to Wallet' });
}

export function getWalletBalance(userId, currency) {
  const row = db.prepare('SELECT balance FROM driver_balances WHERE user_id = ? AND currency = ?').get(userId, currency);
  return Number(row?.balance || 0);
}

// Called from payments/routes.js when a cash payment is captured.
export function debitForCashCommission({ driverUserId, currency, amount, bookingId }) {
  if (!driverUserId || !(amount > 0)) return;
  applyBalanceDelta({ userId: driverUserId, currency, amount: -amount, entryType: 'commission_debit', bookingId, note: 'Cash ride commission' });
}

// Called from payments/settlement.js's markReversed, only for a payment
// whose commission had already been debited (settled) before a dispute
// resolved against it — a refund must never leave a stale debit sitting
// in the driver's balance for a ride that's since been ruled invalid.
export function creditBackCommission({ driverUserId, currency, amount, bookingId }) {
  if (!driverUserId || !(amount > 0)) return;
  applyBalanceDelta({
    userId: driverUserId,
    currency,
    amount,
    entryType: 'commission_reversal',
    bookingId,
    note: "Commission reversed — dispute resolved in the driver's favour after it was already debited",
  });
}

// Called from journeys/routes.js before accepting a new offer posting.
export function isDriverBlocked(userId) {
  const stored = getSetting('driver_balance_block_threshold');
  const threshold = stored !== null && Number.isFinite(Number(stored)) ? Number(stored) : 0;
  const rows = db.prepare('SELECT currency, balance FROM driver_balances WHERE user_id = ?').all(userId);
  const over = rows.find((r) => Number(r.balance) < threshold);
  if (!over) return { blocked: false, threshold };
  return { blocked: true, threshold, currency: over.currency, balance: Number(over.balance) };
}

export function getBalances(userId) {
  return db.prepare('SELECT currency, balance FROM driver_balances WHERE user_id = ?').all(userId);
}

export function getRecentEntries(userId, limit = 20) {
  return db.prepare('SELECT * FROM driver_balance_entries WHERE user_id = ? ORDER BY created_at DESC LIMIT ?').all(userId, limit);
}

export function createTopup({ userId, method, amount, currency }) {
  const id = newId('balanceTopup');
  db.prepare(`INSERT INTO balance_topups (id, user_id, method, amount, currency, status) VALUES (?, ?, ?, ?, ?, 'PENDING')`).run(
    id,
    userId,
    method,
    amount,
    currency
  );
  return id;
}

export function setTopupStatus(id, status, reference) {
  db.prepare('UPDATE balance_topups SET status = ?, reference = COALESCE(?, reference), updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(
    status,
    reference || null,
    id
  );
}

export function getTopupById(id) {
  return db.prepare('SELECT * FROM balance_topups WHERE id = ?').get(id);
}

export function listTopupsForUser(userId, limit = 20) {
  return db.prepare('SELECT * FROM balance_topups WHERE user_id = ? ORDER BY created_at DESC LIMIT ?').all(userId, limit);
}

// Idempotent: the conditional UPDATE means only the first of a
// callback/poll race actually credits the balance.
export function activateTopup(topup, meta = {}) {
  const result = db.prepare("UPDATE balance_topups SET status = 'CAPTURED', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'PENDING'").run(
    topup.id
  );
  if (!result.changes) return;

  applyBalanceDelta({ userId: topup.user_id, currency: topup.currency, amount: topup.amount, entryType: 'topup', note: `Top-up via ${topup.method}` });

  recordAuditEvent({
    actorId: topup.user_id,
    eventType: 'driver_balance.topup',
    entityType: 'balance_topup',
    entityId: topup.id,
    metadata: { amount: topup.amount, currency: topup.currency, method: topup.method, ...meta },
  });
}

export function listAllBalances() {
  return db
    .prepare(
      `SELECT b.user_id AS userId, b.currency, b.balance, b.updated_at AS updatedAt, u.full_name AS fullName, u.email
       FROM driver_balances b JOIN users u ON u.id = b.user_id
       ORDER BY b.balance ASC`
    )
    .all();
}

// Manual credit/debit — for comping a driver, correcting a mistaken debit,
// or settling a dispute. Never a replace: always an additive entry, same
// ledger discipline as a real top-up or commission debit.
export function adminAdjust({ userId, currency, amount, note }) {
  applyBalanceDelta({ userId, currency, amount, entryType: 'admin_adjustment', note: note || null });
  recordAuditEvent({
    eventType: 'driver_balance.admin_adjustment',
    entityType: 'driver_balance',
    entityId: userId,
    metadata: { amount, currency, note: note || null },
  });
  const row = db.prepare('SELECT balance FROM driver_balances WHERE user_id = ? AND currency = ?').get(userId, currency);
  return Number(row?.balance || 0);
}
