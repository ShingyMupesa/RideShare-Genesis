-- Was previously only self-provisioned inline by worker/src/routes/driverBilling.js
-- (ALTER TABLE / CREATE TABLE IF NOT EXISTS) with no real migration backing it —
-- this file is the belt-and-suspenders companion the rest of this project's
-- tables all have. The self-provisioning stays in place as the safety net for
-- the already-live production database.
ALTER TABLE driver_subscription_plans ADD COLUMN commission_rate_pct REAL;

CREATE TABLE IF NOT EXISTS subscription_payments (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan_id TEXT NOT NULL REFERENCES driver_subscription_plans(id) ON DELETE RESTRICT,
  method TEXT NOT NULL,
  amount REAL NOT NULL,
  currency TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING',
  reference TEXT,
  subscription_id TEXT,
  created_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP),
  updated_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP)
);
CREATE INDEX IF NOT EXISTS idx_subscription_payments_user ON subscription_payments(user_id);
