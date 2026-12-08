-- Backs the Pro Driver billing feature (self-serve paid subscriptions with
-- a lower ride commission), mirroring worker/migrations/0018_pro_driver_billing.sql.
-- This is the first real migration for this feature on either side — see
-- backend/src/driverBilling/ for the reference-backend implementation.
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
