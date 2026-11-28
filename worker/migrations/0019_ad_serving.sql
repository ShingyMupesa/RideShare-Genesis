ALTER TABLE ad_slots ADD COLUMN advertiser_name TEXT;
ALTER TABLE ad_slots ADD COLUMN advertiser_email TEXT;
ALTER TABLE ad_slots ADD COLUMN rate_type TEXT NOT NULL DEFAULT 'flat';
ALTER TABLE ad_slots ADD COLUMN rate_amount REAL NOT NULL DEFAULT 0;
ALTER TABLE ad_slots ADD COLUMN currency TEXT NOT NULL DEFAULT 'KES';
CREATE TABLE IF NOT EXISTS ad_events (
  id TEXT PRIMARY KEY,
  slot_id TEXT NOT NULL REFERENCES ad_slots(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL CHECK (event_type IN ('impression', 'click')),
  created_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP)
);
CREATE INDEX IF NOT EXISTS idx_ad_events_slot ON ad_events(slot_id, event_type, created_at);
