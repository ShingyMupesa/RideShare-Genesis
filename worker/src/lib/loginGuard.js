// Per-account brute-force guard for POST /api/users/login, mirroring the
// Admin Team's own lockout (see adminTeam.js) so the admin login endpoint
// isn't the only one an attacker can't just grind through by rotating IPs
// — the rate limiter in rateLimit.js is per-IP and per-isolate, so a
// distributed or patient attacker can bypass it entirely; this is the
// backstop keyed on the account itself, backed by D1 so it holds across
// isolates. Reuses the Admin Team's own thresholds rather than inventing a
// second set of magic numbers.
import { MAX_FAILED_LOGINS, LOCKOUT_MINUTES } from './adminTeam.js';

export { MAX_FAILED_LOGINS, LOCKOUT_MINUTES };

let ensured = false;
export async function ensureLoginGuardTable(db) {
  if (ensured) return;
  await db.exec(
    `CREATE TABLE IF NOT EXISTS user_login_guard (user_id TEXT PRIMARY KEY, failed_logins INTEGER NOT NULL DEFAULT 0, locked_until TEXT, updated_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP))`
  );
  ensured = true;
}

export async function isLoginLocked(db, userId) {
  const row = await db
    .prepare('SELECT locked_until FROM user_login_guard WHERE user_id = ? AND locked_until > CURRENT_TIMESTAMP')
    .bind(userId)
    .first();
  return !!row;
}

export async function recordLoginFailure(db, userId) {
  await db
    .prepare(
      `INSERT INTO user_login_guard (user_id, failed_logins, updated_at) VALUES (?, 1, CURRENT_TIMESTAMP)
       ON CONFLICT(user_id) DO UPDATE SET failed_logins = failed_logins + 1, updated_at = CURRENT_TIMESTAMP`
    )
    .bind(userId)
    .run();
  await db
    .prepare(
      `UPDATE user_login_guard SET locked_until = datetime('now', ?), failed_logins = 0
       WHERE user_id = ? AND failed_logins >= ?`
    )
    .bind(`+${LOCKOUT_MINUTES} minutes`, userId, MAX_FAILED_LOGINS)
    .run();
}

export async function clearLoginFailures(db, userId) {
  await db.prepare('UPDATE user_login_guard SET failed_logins = 0, locked_until = NULL WHERE user_id = ?').bind(userId).run();
}
