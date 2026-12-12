-- Confirm-or-auto-settle window on payments — see lib/paymentSettlement.js.
-- Mirrors database/migrations/0019_payment_settlement.sql. Also
-- self-provisioned by ensureSettlementColumns() for the already-existing
-- production database, same as payments.js's own commission columns.
ALTER TABLE payments ADD COLUMN settlement_status TEXT NOT NULL DEFAULT 'confirmed';
ALTER TABLE payments ADD COLUMN confirmation_deadline TEXT;
ALTER TABLE payments ADD COLUMN settled_at TEXT;

CREATE INDEX IF NOT EXISTS idx_payments_settlement_sweep ON payments(settlement_status, confirmation_deadline);
