import { getOwnerContact } from './adminTeam.js';
import { sendEmail } from './resend.js';
import { ownerEmailHtml } from './ownerNotify.js';
import { ensureAdSlotsTable, ensureAdEventsTable } from '../routes/adSlots.js';

// Scheduled (see wrangler.toml's [triggers] cron + index.js's `scheduled`
// export) rather than something a session has to remember to run — a daily
// snapshot of the numbers that actually move: new people showing up, and
// money actually captured, not a re-run of yesterday's strategy thinking.

async function one(db, sql, ...args) {
  const row = await db.prepare(sql).bind(...args).first();
  return Number(Object.values(row)[0] || 0);
}

async function moneyByCurrency(db, sql) {
  const { results } = await db.prepare(sql).all();
  return results.map((r) => `${r.currency} ${Number(r.total || 0).toLocaleString()}`).join(', ') || 'none';
}

export async function buildDailyDigest(db) {
  await ensureAdSlotsTable(db);
  await ensureAdEventsTable(db);

  const newUsers = await one(db, "SELECT COUNT(*) FROM users WHERE created_at > datetime('now', '-1 day')");
  const totalUsers = await one(db, 'SELECT COUNT(*) FROM users');
  const newPageViews = await one(
    db,
    "SELECT COUNT(*) FROM page_events WHERE event_type = 'page_view' AND created_at > datetime('now', '-1 day')"
  ).catch(() => 0);
  const completedBookings = await one(
    db,
    "SELECT COUNT(*) FROM bookings WHERE status = 'COMPLETED' AND updated_at > datetime('now', '-1 day')"
  ).catch(() => 0);
  const activeSubscribers = await one(
    db,
    "SELECT COUNT(*) FROM driver_subscriptions WHERE status = 'active' AND (ended_at IS NULL OR ended_at > CURRENT_TIMESTAMP)"
  ).catch(() => 0);
  const commissionToday = await moneyByCurrency(
    db,
    "SELECT currency, SUM(commission_amount) AS total FROM payments WHERE status = 'CAPTURED' AND created_at > datetime('now', '-1 day') GROUP BY currency"
  ).catch(() => 'none');
  const subscriptionsToday = await moneyByCurrency(
    db,
    "SELECT currency, SUM(amount) AS total FROM subscription_payments WHERE status = 'CAPTURED' AND created_at > datetime('now', '-1 day') GROUP BY currency"
  ).catch(() => 'none');
  const adEventsToday = await db
    .prepare("SELECT event_type, COUNT(*) AS n FROM ad_events WHERE created_at > datetime('now', '-1 day') GROUP BY event_type")
    .all()
    .then(({ results }) => Object.fromEntries(results.map((r) => [r.event_type, Number(r.n)])))
    .catch(() => ({}));

  return {
    newUsers,
    totalUsers,
    newPageViews,
    completedBookings,
    activeSubscribers,
    commissionToday,
    subscriptionsToday,
    adImpressionsToday: adEventsToday.impression || 0,
    adClicksToday: adEventsToday.click || 0,
  };
}

export async function sendDailyDigest(env) {
  const db = env.DB;
  const owner = await getOwnerContact(db, env);
  if (!owner?.email || !env.RESEND_API_KEY) return;

  const d = await buildDailyDigest(db);
  const html = ownerEmailHtml({
    heading: "Yesterday's update",
    intro: `New activity on RideShare Genesis in the last 24 hours (${d.totalUsers} users total, ${d.activeSubscribers} on Pro Driver).`,
    rows: [
      ['New users', d.newUsers],
      ['New page views', d.newPageViews],
      ['Rides completed', d.completedBookings],
      ['Ride commission captured', d.commissionToday],
      ['Pro Driver revenue captured', d.subscriptionsToday],
      ['Ad impressions / clicks', `${d.adImpressionsToday} / ${d.adClicksToday}`],
    ],
    ctaUrl: `${env.APP_URL || 'https://ridesharegenesis.app'}/admin`,
    ctaLabel: 'Open the admin dashboard',
  });

  await sendEmail({
    to: owner.email,
    subject: 'RideShare Genesis — daily update',
    html,
    apiKey: env.RESEND_API_KEY,
    from: env.EMAIL_FROM || 'RideShare Genesis <onboarding@resend.dev>',
  });
}
