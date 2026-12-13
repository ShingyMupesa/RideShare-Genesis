-- Driver payout ledger: separate from driver_balances on purpose.
-- driver_balances (0018) is the spendable Wallet — top-ups and ride
-- payments move through it, and it is never withdrawable to cash. This is
-- the other side: real earnings a driver is owed from a card/wallet-paid
-- ride (the platform actually received that money, unlike cash), held for
-- payout_hold_days before it can be withdrawn, then paid out by hand by an
-- admin (mobile money/bank transfer) through the queue below. Keeping the
-- two ledgers separate means a withdrawal can never accidentally spend the
-- same money a rider's Wallet top-up already covers, or vice versa.
CREATE TABLE IF NOT EXISTS driver_payout_balances (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  currency TEXT NOT NULL,
  available REAL NOT NULL DEFAULT 0, -- past the hold, not yet reserved by a withdrawal request
  pending REAL NOT NULL DEFAULT 0,   -- credited, still inside payout_hold_days
  reserved REAL NOT NULL DEFAULT 0,  -- claimed by a REQUESTED withdrawal awaiting admin action
  updated_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP),
  PRIMARY KEY (user_id, currency)
);

-- A withdrawal request. The mobile-money/bank destination is stored
-- encrypted (see lib/cryptoBox.js) — never in plain text — and only its
-- last 4 digits are kept in the clear for the admin queue's display.
CREATE TABLE IF NOT EXISTS driver_payouts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  amount REAL NOT NULL,
  currency TEXT NOT NULL,
  method TEXT NOT NULL, -- mpesa | bank
  destination_encrypted TEXT NOT NULL,
  destination_last4 TEXT,
  status TEXT NOT NULL DEFAULT 'REQUESTED', -- REQUESTED | PAID | REJECTED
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
  entry_type TEXT NOT NULL, -- earning_credit | earning_clawback | withdrawal_reserved | withdrawal_paid | withdrawal_released
  payment_id TEXT REFERENCES payments(id) ON DELETE SET NULL,
  payout_id TEXT REFERENCES driver_payouts(id) ON DELETE SET NULL,
  available_at TEXT, -- set only on earning_credit rows; when the hold clears
  matured INTEGER NOT NULL DEFAULT 0, -- has the maturity sweep already moved this from pending into available?
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP)
);
CREATE INDEX IF NOT EXISTS idx_driver_payout_entries_user ON driver_payout_entries(user_id, currency, created_at);
CREATE INDEX IF NOT EXISTS idx_driver_payout_entries_maturity ON driver_payout_entries(entry_type, matured, available_at);
