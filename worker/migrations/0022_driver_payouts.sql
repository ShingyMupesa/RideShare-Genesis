-- Driver payout ledger — see database/migrations/0020_driver_payouts.sql
-- for the full rationale (kept separate from driver_balances/the Wallet on
-- purpose). This file is for documentation/fresh-environment provisioning
-- only — in production the tables are self-provisioned by
-- lib/driverPayouts.js's ensureDriverPayoutTables, same convention as
-- every other worker/ table.
CREATE TABLE IF NOT EXISTS driver_payout_balances (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  currency TEXT NOT NULL,
  available REAL NOT NULL DEFAULT 0,
  pending REAL NOT NULL DEFAULT 0,
  reserved REAL NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP),
  PRIMARY KEY (user_id, currency)
);

CREATE TABLE IF NOT EXISTS driver_payouts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  amount REAL NOT NULL,
  currency TEXT NOT NULL,
  method TEXT NOT NULL,
  destination_encrypted TEXT NOT NULL,
  destination_last4 TEXT,
  status TEXT NOT NULL DEFAULT 'REQUESTED',
  requested_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP),
  resolved_at TEXT,
  resolved_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  resolution_note TEXT
);
CREATE INDEX IF NOT EXISTS idx_driver_payouts_user ON driver_payouts(user_id, requested_at);
CREATE INDEX IF NOT EXISTS idx_driver_payouts_status ON driver_payouts(status, requested_at);

CREATE TABLE IF NOT EXISTS driver_payout_entries (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  currency TEXT NOT NULL,
  amount REAL NOT NULL,
  entry_type TEXT NOT NULL,
  payment_id TEXT REFERENCES payments(id) ON DELETE SET NULL,
  payout_id TEXT REFERENCES driver_payouts(id) ON DELETE SET NULL,
  available_at TEXT,
  matured INTEGER NOT NULL DEFAULT 0,
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP)
);
CREATE INDEX IF NOT EXISTS idx_driver_payout_entries_user ON driver_payout_entries(user_id, currency, created_at);
CREATE INDEX IF NOT EXISTS idx_driver_payout_entries_maturity ON driver_payout_entries(entry_type, matured, available_at);
