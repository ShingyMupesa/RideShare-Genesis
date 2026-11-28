import { Hono } from 'hono';
import { requireAdmin } from '../lib/adminAuth.js';
import { newId } from '../lib/ids.js';
import { BadRequest, NotFound } from '../lib/errors.js';
import { recordAuditEvent } from '../lib/audit.js';

// Admin-manageable ad slot records. An active, in-window slot is served
// publicly by routes/ads.js (GET /api/ads/active?placement=...) and rendered
// by frontend/src/components/AdSlot.jsx — see that file for the placements
// actually embedded in the app today. Impressions/clicks are logged to
// ad_events by the same public router and rolled up into an estimated
// revenue figure below, for manual advertiser invoicing (there is no
// self-serve advertiser billing relationship, unlike driver subscriptions).

export const adSlots = new Hono();

const RATE_TYPES = ['flat', 'cpm', 'cpc'];

// db.exec() (unlike .prepare()) splits its input into statements by
// newline, so the CREATE TABLE has to stay on one line — see
// tracking.js/disputes.js for the same pattern. Real migrations
// (worker/migrations/0016_monetization_config.sql, 0019_ad_serving.sql)
// cover fresh environments; this is the safety net for an already-existing
// production DB. ALTER TABLE ADD COLUMN throws "duplicate column name" once
// it has already run, which is the expected/ignorable case here.
//
// Cached per isolate (Workers reuse the same isolate, and this module's
// state, across many requests — see rateLimit.js's own note on this) so
// this doesn't re-run its 2 CREATE + 5 ALTER attempts on *every* request:
// this is now called from the public, unauthenticated, high-traffic ad
// routes (routes/ads.js), not just admin CRUD.
let adSlotsTableEnsured = false;
async function ensureAdSlotsTable(db) {
  if (adSlotsTableEnsured) return;
  await db.exec(
    `CREATE TABLE IF NOT EXISTS ad_slots (id TEXT PRIMARY KEY, placement TEXT NOT NULL, name TEXT NOT NULL, creative_url TEXT, target_url TEXT, active INTEGER NOT NULL DEFAULT 0, starts_at TEXT, ends_at TEXT, created_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP), updated_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP))`
  );
  await db.exec('CREATE INDEX IF NOT EXISTS idx_ad_slots_placement ON ad_slots(placement)');
  for (const stmt of [
    'ALTER TABLE ad_slots ADD COLUMN advertiser_name TEXT',
    'ALTER TABLE ad_slots ADD COLUMN advertiser_email TEXT',
    "ALTER TABLE ad_slots ADD COLUMN rate_type TEXT NOT NULL DEFAULT 'flat'",
    'ALTER TABLE ad_slots ADD COLUMN rate_amount REAL NOT NULL DEFAULT 0',
    "ALTER TABLE ad_slots ADD COLUMN currency TEXT NOT NULL DEFAULT 'KES'",
  ]) {
    try {
      await db.exec(stmt);
    } catch (err) {
      if (!String(err.message || err).includes('duplicate column')) throw err;
    }
  }
  adSlotsTableEnsured = true;
}

let adEventsTableEnsured = false;
async function ensureAdEventsTable(db) {
  if (adEventsTableEnsured) return;
  await db.exec(
    `CREATE TABLE IF NOT EXISTS ad_events (id TEXT PRIMARY KEY, slot_id TEXT NOT NULL REFERENCES ad_slots(id) ON DELETE CASCADE, event_type TEXT NOT NULL CHECK (event_type IN ('impression', 'click')), created_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP))`
  );
  await db.exec('CREATE INDEX IF NOT EXISTS idx_ad_events_slot ON ad_events(slot_id, event_type, created_at)');
  adEventsTableEnsured = true;
}

// Only http(s) links are ever safe to render as an <a href>/<img src> to
// every visitor — a slot's creativeUrl/targetUrl used to be dead data (see
// this file's old header comment: "nothing reads these rows to show an ad
// to anyone"), so nothing validated them. Now that AdSlot.jsx renders them
// for every rider/driver, a javascript:/data: URI here would be a stored
// XSS vector reachable by anyone who can write an ad slot (an admin
// session, or the break-glass ADMIN_TOKEN).
function isSafeUrl(url) {
  if (!url) return true;
  try {
    return ['http:', 'https:'].includes(new URL(url).protocol);
  } catch {
    return false;
  }
}

function parseRateAmount(rateAmount, fallback) {
  if (rateAmount === undefined) return fallback;
  const n = Number(rateAmount);
  if (!Number.isFinite(n) || n < 0) throw BadRequest('rateAmount must be a non-negative number');
  return n;
}

function deserialize(row) {
  if (!row) return null;
  return {
    id: row.id,
    placement: row.placement,
    name: row.name,
    creativeUrl: row.creative_url,
    targetUrl: row.target_url,
    active: !!row.active,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    advertiserName: row.advertiser_name,
    advertiserEmail: row.advertiser_email,
    rateType: row.rate_type || 'flat',
    rateAmount: row.rate_amount != null ? Number(row.rate_amount) : 0,
    currency: row.currency || 'KES',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const EMPTY_STATS = { impressions: 0, impressionsLast30: 0, clicks: 0, clicksLast30: 0 };

// One query for every slot's impression/click counts, rather than one query
// per slot — this is called from both the admin ad-slots list and the
// revenue summary (itself nested inside the admin revenue dashboard), so an
// N+1 here means admin pages slow down linearly with the number of ad slots.
async function allSlotStats(db) {
  const { results } = await db
    .prepare(
      `SELECT slot_id, event_type,
              COUNT(*) AS n,
              SUM(CASE WHEN created_at > datetime('now', '-30 days') THEN 1 ELSE 0 END) AS n30
       FROM ad_events GROUP BY slot_id, event_type`
    )
    .all();
  const bySlot = new Map();
  for (const row of results) {
    const entry = bySlot.get(row.slot_id) || { ...EMPTY_STATS };
    if (row.event_type === 'impression') {
      entry.impressions = Number(row.n);
      entry.impressionsLast30 = Number(row.n30);
    } else {
      entry.clicks = Number(row.n);
      entry.clicksLast30 = Number(row.n30);
    }
    bySlot.set(row.slot_id, entry);
  }
  return bySlot;
}

// A flat sponsorship is charged once regardless of volume, so it isn't
// prorated by impressions/clicks like cpm/cpc are — but it should still
// show up in "last30" while it's actually live, rather than reporting $0
// forever just because flat fees aren't volume-based.
function estimateRevenue(slot, stats, isLive) {
  const rate = Number(slot.rate_amount || 0);
  if (slot.rate_type === 'cpm') return { total: (stats.impressions / 1000) * rate, last30: (stats.impressionsLast30 / 1000) * rate };
  if (slot.rate_type === 'cpc') return { total: stats.clicks * rate, last30: stats.clicksLast30 * rate };
  return { total: rate, last30: isLive ? rate : 0 };
}

function isSlotLive(slot) {
  if (!slot.active) return false;
  const today = new Date().toISOString().slice(0, 10);
  if (slot.starts_at && slot.starts_at.slice(0, 10) > today) return false;
  if (slot.ends_at && slot.ends_at.slice(0, 10) < today) return false;
  return true;
}

// Grouped by currency, for the admin revenue summary alongside subscription
// and commission revenue (see routes/driverBilling.js's revenueAdmin).
export async function adsRevenueSummary(db) {
  await ensureAdSlotsTable(db);
  await ensureAdEventsTable(db);
  const { results: slots } = await db.prepare('SELECT * FROM ad_slots').all();
  const statsBySlot = await allSlotStats(db);
  const byCurrency = new Map();
  for (const slot of slots) {
    const stats = statsBySlot.get(slot.id) || EMPTY_STATS;
    const revenue = estimateRevenue(slot, stats, isSlotLive(slot));
    const currency = slot.currency || 'KES';
    const agg = byCurrency.get(currency) || { currency, slots: 0, impressions: 0, clicks: 0, total: 0, last30: 0 };
    agg.slots += 1;
    agg.impressions += stats.impressions;
    agg.clicks += stats.clicks;
    agg.total += revenue.total;
    agg.last30 += revenue.last30;
    byCurrency.set(currency, agg);
  }
  return Array.from(byCurrency.values());
}

adSlots.get('/', requireAdmin, async (c) => {
  const db = c.env.DB;
  await ensureAdSlotsTable(db);
  await ensureAdEventsTable(db);
  const { results } = await db.prepare('SELECT * FROM ad_slots ORDER BY created_at DESC').all();
  const statsBySlot = await allSlotStats(db);
  const adSlotsOut = results.map((row) => {
    const stats = statsBySlot.get(row.id) || EMPTY_STATS;
    const revenue = estimateRevenue(row, stats, isSlotLive(row));
    return {
      ...deserialize(row),
      impressions: stats.impressions,
      clicks: stats.clicks,
      estimatedRevenue: revenue.total,
      estimatedRevenueLast30: revenue.last30,
    };
  });
  return c.json({ adSlots: adSlotsOut });
});

function parseRateType(rateType) {
  if (rateType === undefined) return undefined;
  if (!RATE_TYPES.includes(rateType)) throw BadRequest(`rateType must be one of: ${RATE_TYPES.join(', ')}`);
  return rateType;
}

adSlots.post('/', requireAdmin, async (c) => {
  const db = c.env.DB;
  await ensureAdSlotsTable(db);

  const body = await c.req.json().catch(() => ({}));
  const { placement, name, creativeUrl, targetUrl, active, startsAt, endsAt, advertiserName, advertiserEmail, rateAmount, currency } = body;
  if (!placement || !String(placement).trim()) throw BadRequest('placement is required');
  if (!name || !String(name).trim()) throw BadRequest('name is required');
  if (!isSafeUrl(creativeUrl)) throw BadRequest('creativeUrl must be an http(s) link');
  if (!isSafeUrl(targetUrl)) throw BadRequest('targetUrl must be an http(s) link');
  const rateType = parseRateType(body.rateType) || 'flat';
  const rateAmountValue = parseRateAmount(rateAmount, 0);

  const id = newId('adSlot');
  await db
    .prepare(
      `INSERT INTO ad_slots (id, placement, name, creative_url, target_url, active, starts_at, ends_at, advertiser_name, advertiser_email, rate_type, rate_amount, currency)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      id,
      String(placement).trim(),
      String(name).trim(),
      creativeUrl || null,
      targetUrl || null,
      active ? 1 : 0,
      startsAt || null,
      endsAt || null,
      advertiserName || null,
      advertiserEmail || null,
      rateType,
      rateAmountValue,
      currency || 'KES'
    )
    .run();

  const adSlot = deserialize(await db.prepare('SELECT * FROM ad_slots WHERE id = ?').bind(id).first());

  await recordAuditEvent(db, {
    eventType: 'ad_slot.created',
    entityType: 'ad_slot',
    entityId: id,
    metadata: { placement: adSlot.placement, name: adSlot.name },
  });

  return c.json({ adSlot }, 201);
});

adSlots.put('/:id', requireAdmin, async (c) => {
  const db = c.env.DB;
  await ensureAdSlotsTable(db);

  const id = c.req.param('id');
  const existing = await db.prepare('SELECT * FROM ad_slots WHERE id = ?').bind(id).first();
  if (!existing) throw NotFound('Ad slot not found');

  const body = await c.req.json().catch(() => ({}));
  const { placement, name, creativeUrl, targetUrl, active, startsAt, endsAt, advertiserName, advertiserEmail, rateAmount, currency } = body;
  if (!isSafeUrl(creativeUrl)) throw BadRequest('creativeUrl must be an http(s) link');
  if (!isSafeUrl(targetUrl)) throw BadRequest('targetUrl must be an http(s) link');
  const rateType = parseRateType(body.rateType);
  const rateAmountValue = parseRateAmount(rateAmount, existing.rate_amount);

  const next = {
    placement: placement !== undefined ? String(placement).trim() : existing.placement,
    name: name !== undefined ? String(name).trim() : existing.name,
    creative_url: creativeUrl !== undefined ? creativeUrl : existing.creative_url,
    target_url: targetUrl !== undefined ? targetUrl : existing.target_url,
    active: active !== undefined ? (active ? 1 : 0) : existing.active,
    starts_at: startsAt !== undefined ? startsAt : existing.starts_at,
    ends_at: endsAt !== undefined ? endsAt : existing.ends_at,
    advertiser_name: advertiserName !== undefined ? advertiserName : existing.advertiser_name,
    advertiser_email: advertiserEmail !== undefined ? advertiserEmail : existing.advertiser_email,
    rate_type: rateType !== undefined ? rateType : existing.rate_type || 'flat',
    rate_amount: rateAmountValue,
    currency: currency !== undefined ? currency : existing.currency || 'KES',
  };
  if (!next.placement) throw BadRequest('placement is required');
  if (!next.name) throw BadRequest('name is required');

  await db
    .prepare(
      `UPDATE ad_slots
       SET placement = ?, name = ?, creative_url = ?, target_url = ?, active = ?, starts_at = ?, ends_at = ?,
           advertiser_name = ?, advertiser_email = ?, rate_type = ?, rate_amount = ?, currency = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`
    )
    .bind(
      next.placement,
      next.name,
      next.creative_url,
      next.target_url,
      next.active,
      next.starts_at,
      next.ends_at,
      next.advertiser_name,
      next.advertiser_email,
      next.rate_type,
      next.rate_amount,
      next.currency,
      id
    )
    .run();

  const adSlot = deserialize(await db.prepare('SELECT * FROM ad_slots WHERE id = ?').bind(id).first());

  await recordAuditEvent(db, {
    eventType: 'ad_slot.updated',
    entityType: 'ad_slot',
    entityId: id,
    metadata: { placement: adSlot.placement, name: adSlot.name },
  });

  return c.json({ adSlot });
});

adSlots.delete('/:id', requireAdmin, async (c) => {
  const db = c.env.DB;
  await ensureAdSlotsTable(db);

  const id = c.req.param('id');
  const existing = await db.prepare('SELECT * FROM ad_slots WHERE id = ?').bind(id).first();
  if (!existing) throw NotFound('Ad slot not found');

  // Soft-delete only, consistent with every other monetization entity.
  await db.prepare('UPDATE ad_slots SET active = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?').bind(id).run();

  const adSlot = deserialize(await db.prepare('SELECT * FROM ad_slots WHERE id = ?').bind(id).first());

  await recordAuditEvent(db, {
    eventType: 'ad_slot.deactivated',
    entityType: 'ad_slot',
    entityId: id,
    metadata: { placement: existing.placement, name: existing.name },
  });

  return c.json({ adSlot });
});

export { ensureAdSlotsTable, ensureAdEventsTable };
