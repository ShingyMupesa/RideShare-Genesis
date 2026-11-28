import { Hono } from 'hono';
import { newId } from '../lib/ids.js';
import { NotFound } from '../lib/errors.js';
import { adEventLimiter } from '../lib/rateLimit.js';
import { ensureAdSlotsTable, ensureAdEventsTable } from './adSlots.js';

// Public ad serving — the only reader of ad_slots that isn't the admin
// panel. No auth: ads show on pages logged-out visitors reach too (the
// landing page, journey results before signup). Deliberately returns only
// the fields a rider/driver's browser needs (never advertiser_name/email or
// the billing rate — that's admin-only, in adSlots.js).

export const ads = new Hono();

function publicSlot(row) {
  return { id: row.id, placement: row.placement, name: row.name, creativeUrl: row.creative_url, targetUrl: row.target_url };
}

// starts_at/ends_at are plain "YYYY-MM-DD" dates (an admin picks them from an
// <input type="date">), so comparing them against a full ISO timestamp as
// text is wrong: "2026-11-28" sorts as LESS than "2026-11-28T10:00:00.000Z"
// (a prefix always sorts before the string it's a prefix of), which made an
// ad's end date cut it off at the start of that day instead of the end of
// it. date(...) normalizes both sides to the same YYYY-MM-DD form.
const IN_WINDOW_SQL = "(starts_at IS NULL OR date(starts_at) <= date('now')) AND (ends_at IS NULL OR date(ends_at) >= date('now'))";

ads.get('/active', adEventLimiter, async (c) => {
  const db = c.env.DB;
  await ensureAdSlotsTable(db);
  const placement = c.req.query('placement');
  if (!placement) return c.json({ ad: null });

  const { results } = await db.prepare(`SELECT * FROM ad_slots WHERE placement = ? AND active = 1 AND ${IN_WINDOW_SQL}`).bind(placement).all();
  if (!results.length) return c.json({ ad: null });

  // Several advertisers can share one placement; rotate so no single one
  // monopolizes it just by being inserted first/last.
  const pick = results[Math.floor(Math.random() * results.length)];
  return c.json({ ad: publicSlot(pick) });
});

ads.post('/:id/impression', adEventLimiter, async (c) => {
  const db = c.env.DB;
  await ensureAdSlotsTable(db);
  await ensureAdEventsTable(db);
  const id = c.req.param('id');
  // Same active-and-in-window gate as /active, so a slot that expired (or
  // was deactivated) between a client fetching it and firing this beacon
  // can't still log a billable event.
  const slot = await db.prepare(`SELECT id FROM ad_slots WHERE id = ? AND active = 1 AND ${IN_WINDOW_SQL}`).bind(id).first();
  if (!slot) throw NotFound('Ad slot not found');
  await db.prepare('INSERT INTO ad_events (id, slot_id, event_type) VALUES (?, ?, ?)').bind(newId('adEvent'), id, 'impression').run();
  return c.json({ ok: true });
});

// Returns targetUrl rather than trusting the client to have kept its own
// copy, and logs the click server-side before the browser navigates away.
ads.post('/:id/click', adEventLimiter, async (c) => {
  const db = c.env.DB;
  await ensureAdSlotsTable(db);
  await ensureAdEventsTable(db);
  const id = c.req.param('id');
  const slot = await db.prepare(`SELECT * FROM ad_slots WHERE id = ? AND active = 1 AND ${IN_WINDOW_SQL}`).bind(id).first();
  if (!slot) throw NotFound('Ad slot not found');
  await db.prepare('INSERT INTO ad_events (id, slot_id, event_type) VALUES (?, ?, ?)').bind(newId('adEvent'), id, 'click').run();
  return c.json({ ok: true, targetUrl: slot.target_url });
});
