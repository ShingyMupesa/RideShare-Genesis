-- Confirm-or-auto-settle window on payments, mirroring the escrow/pending-
-- balance pattern marketplaces like Vinted use: a captured payment isn't
-- treated as final the instant it's captured. It sits `pending` until the
-- passenger confirms the ride was fine, a dispute freezes it, or the
-- confirmation window elapses with no action (auto-settled by a sweep —
-- see payments/settlement.js). Default 'confirmed' on this ALTER is
-- deliberate: every payment that already exists is historical and must
-- stay untouched; only a payment captured *after* this migration starts
-- life as 'pending' (set explicitly in code, not by a column default).
ALTER TABLE payments ADD COLUMN settlement_status TEXT NOT NULL DEFAULT 'confirmed';
ALTER TABLE payments ADD COLUMN confirmation_deadline TEXT;
ALTER TABLE payments ADD COLUMN settled_at TEXT;

CREATE INDEX IF NOT EXISTS idx_payments_settlement_sweep ON payments(settlement_status, confirmation_deadline);
