// Per-account brute-force guard for POST /api/users/login. The IP-based
// rate limiter in middleware/rateLimit.js can be bypassed by a distributed
// or patient attacker (or just rotating IPs); this is the backstop keyed
// on the account itself. Mirrors worker/src/lib/loginGuard.js.
import { db } from '../db/connection.js';

export const MAX_FAILED_LOGINS = 5;
export const LOCKOUT_MINUTES = 15;

let ensured = false;
export function ensureLoginGuardTable() {
  if (ensured) return;
  db.exec(
    `CREATE TABLE IF NOT EXISTS user_login_guard (user_id TEXT PRIMARY KEY, failed_logins INTEGER NOT NULL DEFAULT 0, locked_until TEXT, updated_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP))`
  );
  ensured = true;
}

export function isLoginLocked(userId) {
  const row = db
    .prepare("SELECT locked_until FROM user_login_guard WHERE user_id = ? AND locked_until > datetime('now')")
    .get(userId);
  return !!row;
}

export function recordLoginFailure(userId) {
  db.prepare(
    `INSERT INTO user_login_guard (user_id, failed_logins, updated_at) VALUES (?, 1, CURRENT_TIMESTAMP)
     ON CONFLICT(user_id) DO UPDATE SET failed_logins = failed_logins + 1, updated_at = CURRENT_TIMESTAMP`
  ).run(userId);
  db.prepare(
    `UPDATE user_login_guard SET locked_until = datetime('now', ?), failed_logins = 0
     WHERE user_id = ? AND failed_logins >= ?`
  ).run(`+${LOCKOUT_MINUTES} minutes`, userId, MAX_FAILED_LOGINS);
}

export function clearLoginFailures(userId) {
  db.prepare('UPDATE user_login_guard SET failed_logins = 0, locked_until = NULL WHERE user_id = ?').run(userId);
}
