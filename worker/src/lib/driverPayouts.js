import { newId } from './ids.js';
import { recordAuditEvent } from './audit.js';
import { ensurePlatformSettingsTable, getSetting } from './platformSettings.js';
import { encryptSecret, decryptSecret } from './cryptoBox.js';

// Driver payout ledger — the money side of a card/wallet-paid ride that
// driverBalance.js's Wallet ledger deliberately never touches. Mirrors
// backend/src/driverPayouts/repository.js. See
// worker/migrations/0022_driver_payouts.sql for the schema rationale.

let tablesEnsured = false;
export async function ensureDriverPayoutTables(db) {
  if (tablesEnsured) return;
  await ensurePlatformSettingsTable(db);
  await db.exec(
    `CREATE TABLE IF NOT EXISTS driver_payout_balances (user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, currency TEXT NOT NULL, available REAL NOT NULL DEFAULT 0, pending REAL NOT NULL DEFAULT 0, reserved REAL NOT NULL DEFAULT 0, updated_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP), PRIMARY KEY (user_id, currency))`
  );
  await db.exec(
    `CREATE TABLE IF NOT EXISTS driver_payouts (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, amount REAL NOT NULL, currency TEXT NOT NULL, method TEXT NOT NULL, destination_encrypted TEXT NOT NULL, destination_last4 TEXT, status TEXT NOT NULL DEFAULT 'REQUESTED', requested_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP), resolved_at TEXT, resolved_by TEXT REFERENCES users(id) ON DELETE SET NULL, resolution_note TEXT)`
  );
  await db.exec('CREATE INDEX IF NOT EXISTS idx_driver_payouts_user ON driver_payouts(user_id, requested_at)');
  await db.exec('CREATE INDEX IF NOT EXISTS idx_driver_payouts_status ON driver_payouts(status, requested_at)');
  await db.exec(
    `CREATE TABLE IF NOT EXISTS driver_payout_entries (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, currency TEXT NOT NULL, amount REAL NOT NULL, entry_type TEXT NOT NULL, payment_id TEXT REFERENCES payments(id) ON DELETE SET NULL, payout_id TEXT REFERENCES driver_payouts(id) ON DELETE SET NULL, available_at TEXT, matured INTEGER NOT NULL DEFAULT 0, note TEXT, created_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP))`
  );
  await db.exec('CREATE INDEX IF NOT EXISTS idx_driver_payout_entries_user ON driver_payout_entries(user_id, currency, created_at)');
  await db.exec('CREATE INDEX IF NOT EXISTS idx_driver_payout_entries_maturity ON driver_payout_entries(entry_type, matured, available_at)');
  tablesEnsured = true;
}

async function holdDays(db, env) {
  const stored = await getSetting(db, 'payout_hold_days');
  return stored !== null && Number.isFinite(Number(stored)) ? Number(stored) : 14;
}

async function ensureBalanceRow(db, userId, currency) {
  await db
    .prepare(`INSERT INTO driver_payout_balances (user_id, currency) VALUES (?, ?) ON CONFLICT(user_id, currency) DO NOTHING`)
    .bind(userId, currency)
    .run();
}

// Called from lib/paymentSettlement.js's finalizePayment when a
// card_stripe or wallet payment settles.
export async function creditEarning(db, env, { driverUserId, currency, amount, paymentId, bookingId }) {
  if (!driverUserId || !(amount > 0)) return;
  await ensureDriverPayoutTables(db);
  const days = await holdDays(db, env);
  await ensureBalanceRow(db, driverUserId, currency);
  const entryId = newId('payoutEntry');
  if (days <= 0) {
    await db
      .prepare(`UPDATE driver_payout_balances SET available = available + ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ? AND currency = ?`)
      .bind(amount, driverUserId, currency)
      .run();
    await db
      .prepare(
        `INSERT INTO driver_payout_entries (id, user_id, currency, amount, entry_type, payment_id, available_at, matured, note)
         VALUES (?, ?, ?, ?, 'earning_credit', ?, CURRENT_TIMESTAMP, 1, 'Ride earning (no hold configured)')`
      )
      .bind(entryId, driverUserId, currency, amount, paymentId || null)
      .run();
    return;
  }
  await db
    .prepare(`UPDATE driver_payout_balances SET pending = pending + ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ? AND currency = ?`)
    .bind(amount, driverUserId, currency)
    .run();
  await db
    .prepare(
      `INSERT INTO driver_payout_entries (id, user_id, currency, amount, entry_type, payment_id, available_at, matured, note)
       VALUES (?, ?, ?, ?, 'earning_credit', ?, datetime('now', '+' || ? || ' days'), 0, 'Ride earning, held ' || ? || ' day(s)')`
    )
    .bind(entryId, driverUserId, currency, amount, paymentId || null, days, days)
    .run();
}

// Called from lib/paymentSettlement.js's markReversed. See
// backend/src/driverPayouts/repository.js's clawbackEarning for why this
// can take `available` negative instead of chasing money already paid out.
export async function clawbackEarning(db, { driverUserId, currency, amount, paymentId, bookingId }) {
  if (!driverUserId || !(amount > 0)) return;
  await ensureDriverPayoutTables(db);
  await ensureBalanceRow(db, driverUserId, currency);
  await db
    .prepare(`UPDATE driver_payout_balances SET available = available - ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ? AND currency = ?`)
    .bind(amount, driverUserId, currency)
    .run();
  await db
    .prepare(
      `INSERT INTO driver_payout_entries (id, user_id, currency, amount, entry_type, payment_id, matured, note)
       VALUES (?, ?, ?, ?, 'earning_clawback', ?, 1, 'Earning reversed — dispute resolved against this ride after it was already credited')`
    )
    .bind(newId('payoutEntry'), driverUserId, currency, -amount, paymentId || null)
    .run();
}

// Daily maturity sweep — called from index.js's scheduled export alongside
// sweepDuePayments. Idempotent: the conditional UPDATE on the entry itself
// means only the first sweep to see a given row actually moves money.
const MAX_MATURITY_SWEEP_BATCH = 500;
export async function sweepMaturedEarnings(db, env) {
  await ensureDriverPayoutTables(db);
  const { results: due } = await db
    .prepare(
      `SELECT id, user_id, currency, amount FROM driver_payout_entries
       WHERE entry_type = 'earning_credit' AND matured = 0 AND available_at <= CURRENT_TIMESTAMP
       LIMIT ?`
    )
    .bind(MAX_MATURITY_SWEEP_BATCH)
    .all();
  let matured = 0;
  for (const row of due) {
    const claimed = await db.prepare(`UPDATE driver_payout_entries SET matured = 1 WHERE id = ? AND matured = 0`).bind(row.id).run();
    if (!claimed.meta?.changes) continue;
    await db
      .prepare(
        `UPDATE driver_payout_balances SET pending = pending - ?, available = available + ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ? AND currency = ?`
      )
      .bind(row.amount, row.amount, row.user_id, row.currency)
      .run();
    matured += 1;
  }
  return matured;
}

export async function getPayoutBalances(db, userId) {
  await ensureDriverPayoutTables(db);
  const { results } = await db.prepare('SELECT currency, available, pending, reserved FROM driver_payout_balances WHERE user_id = ?').bind(userId).all();
  return results.map((r) => ({ currency: r.currency, available: Number(r.available), pending: Number(r.pending), reserved: Number(r.reserved) }));
}

export async function getRecentPayoutEntries(db, userId, limit = 20) {
  await ensureDriverPayoutTables(db);
  const { results } = await db.prepare('SELECT * FROM driver_payout_entries WHERE user_id = ? ORDER BY created_at DESC LIMIT ?').bind(userId, limit).all();
  return results;
}

function last4(destination) {
  const digits = String(destination).replace(/\D/g, '');
  return digits.slice(-4) || null;
}

// The core fix for "two withdrawals at once can get past the hold": this
// conditional UPDATE re-checks `available >= ?` atomically against
// whatever the row actually holds at the moment the statement runs. D1
// queries are real network round-trips, so two concurrent requests can
// genuinely interleave at the JS level here — this is exactly the
// TOCTOU shape that would otherwise let both win. Because the whole
// check-and-mutate is one SQL statement, there's no gap for either
// request's JS to observe a stale read and act on it.
export async function requestWithdrawal(db, env, { userId, amount, currency, method, destination }) {
  if (!(amount > 0)) throw new Error('amount must be a positive number');
  await ensureDriverPayoutTables(db);
  const result = await db
    .prepare(
      `UPDATE driver_payout_balances SET available = available - ?, reserved = reserved + ?, updated_at = CURRENT_TIMESTAMP
       WHERE user_id = ? AND currency = ? AND available >= ?`
    )
    .bind(amount, amount, userId, currency, amount)
    .run();
  if (!result.meta?.changes) return null;

  const payoutId = newId('payout');
  await db
    .prepare(`INSERT INTO driver_payouts (id, user_id, amount, currency, method, destination_encrypted, destination_last4) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .bind(payoutId, userId, amount, currency, method, await encryptSecret(env, destination), last4(destination))
    .run();
  await db
    .prepare(
      `INSERT INTO driver_payout_entries (id, user_id, currency, amount, entry_type, payout_id, matured, note) VALUES (?, ?, ?, ?, 'withdrawal_reserved', ?, 1, 'Withdrawal requested')`
    )
    .bind(newId('payoutEntry'), userId, currency, -amount, payoutId)
    .run();

  await recordAuditEvent(db, { actorId: userId, eventType: 'driver_payout.requested', entityType: 'driver_payout', entityId: payoutId, metadata: { amount, currency, method } });
  return getPayoutById(db, payoutId);
}

export async function getPayoutById(db, id) {
  return db.prepare('SELECT * FROM driver_payouts WHERE id = ?').bind(id).first();
}

// The one place the real destination ever comes back out of storage.
export async function revealDestination(db, env, id) {
  const payout = await getPayoutById(db, id);
  if (!payout) return null;
  return decryptSecret(env, payout.destination_encrypted);
}

export async function listPayoutsForUser(db, userId, limit = 20) {
  const { results } = await db.prepare('SELECT * FROM driver_payouts WHERE user_id = ? ORDER BY requested_at DESC LIMIT ?').bind(userId, limit).all();
  return results;
}

export async function listPendingPayouts(db) {
  const { results } = await db
    .prepare(
      `SELECT p.*, u.full_name AS applicant_name, u.email AS applicant_email FROM driver_payouts p JOIN users u ON u.id = p.user_id WHERE p.status = 'REQUESTED' ORDER BY p.requested_at ASC`
    )
    .all();
  return results;
}

export async function markPayoutPaid(db, id, { resolvedBy, note }) {
  const payout = await getPayoutById(db, id);
  if (!payout || payout.status !== 'REQUESTED') return null;
  await db
    .prepare(`UPDATE driver_payout_balances SET reserved = reserved - ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ? AND currency = ?`)
    .bind(payout.amount, payout.user_id, payout.currency)
    .run();
  await db.prepare(`UPDATE driver_payouts SET status = 'PAID', resolved_at = CURRENT_TIMESTAMP, resolved_by = ?, resolution_note = ? WHERE id = ?`).bind(resolvedBy, note || null, id).run();
  await db
    .prepare(`INSERT INTO driver_payout_entries (id, user_id, currency, amount, entry_type, payout_id, matured, note) VALUES (?, ?, ?, 0, 'withdrawal_paid', ?, 1, 'Withdrawal paid out')`)
    .bind(newId('payoutEntry'), payout.user_id, payout.currency, id)
    .run();
  await recordAuditEvent(db, { actorId: resolvedBy, eventType: 'driver_payout.paid', entityType: 'driver_payout', entityId: id, metadata: { amount: payout.amount, currency: payout.currency, method: payout.method } });
  return getPayoutById(db, id);
}

export async function rejectPayout(db, id, { resolvedBy, note }) {
  const payout = await getPayoutById(db, id);
  if (!payout || payout.status !== 'REQUESTED') return null;
  await db
    .prepare(`UPDATE driver_payout_balances SET reserved = reserved - ?, available = available + ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ? AND currency = ?`)
    .bind(payout.amount, payout.amount, payout.user_id, payout.currency)
    .run();
  await db.prepare(`UPDATE driver_payouts SET status = 'REJECTED', resolved_at = CURRENT_TIMESTAMP, resolved_by = ?, resolution_note = ? WHERE id = ?`).bind(resolvedBy, note || null, id).run();
  await db
    .prepare(`INSERT INTO driver_payout_entries (id, user_id, currency, amount, entry_type, payout_id, matured, note) VALUES (?, ?, ?, ?, 'withdrawal_released', ?, 1, 'Withdrawal rejected, funds released')`)
    .bind(newId('payoutEntry'), payout.user_id, payout.currency, payout.amount, id)
    .run();
  await recordAuditEvent(db, { actorId: resolvedBy, eventType: 'driver_payout.rejected', entityType: 'driver_payout', entityId: id, metadata: { amount: payout.amount, currency: payout.currency, note: note || null } });
  return getPayoutById(db, id);
}
