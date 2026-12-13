import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { verifyJwt } from './lib/jwt.js';
import { ApiError } from './lib/errors.js';
import { sendDailyDigest } from './lib/dailyDigest.js';
import { sweepDuePayments } from './lib/paymentSettlement.js';
import { sweepMaturedEarnings } from './lib/driverPayouts.js';

import { users } from './routes/users.js';
import { journeys } from './routes/journeys.js';
import { matching } from './routes/matching.js';
import { bookings } from './routes/bookings.js';
import { payments } from './routes/payments.js';
import { messaging, assertBookingAccess } from './routes/messaging.js';
import { safety } from './routes/safety.js';
import { governance } from './routes/governance.js';
import { ai } from './routes/ai.js';
import { tracking } from './routes/tracking.js';
import { admin } from './routes/admin/index.js';
import { feedback } from './routes/feedback.js';
import { push } from './routes/push.js';
import { driverVerification } from './routes/driverVerification.js';
import { platformSettings } from './routes/platformSettings.js';
import { disputes } from './routes/disputes.js';
import { liveLocations } from './routes/liveLocations.js';
import { monetizationPublic, subscriptionPlans, subscriptions } from './routes/monetization.js';
import { driverBilling, revenueAdmin } from './routes/driverBilling.js';
import { driverBalance, driverBalanceAdmin } from './routes/driverBalance.js';
import { driverPayouts, driverPayoutsAdmin } from './routes/driverPayouts.js';
import { adminTeam } from './routes/adminTeam.js';
import { referrals, growthAdmin } from './routes/referrals.js';
import { landingMeta } from './routes/landingMeta.js';
import { adSlots } from './routes/adSlots.js';
import { ads } from './routes/ads.js';
import { insurancePartners } from './routes/insurancePartners.js';
import { adminUsers } from './routes/adminUsers.js';
import { adminRides } from './routes/adminRides.js';
import { adminUserLocations } from './routes/adminUserLocations.js';
import { adminPayments } from './routes/adminPayments.js';
import { funnelStats } from './routes/funnelStats.js';

export { BookingRoom } from './durable-objects/BookingRoom.js';

const app = new Hono();

const CANONICAL_HOST = 'ridesharegenesis.app';

// www.ridesharegenesis.app served the exact same pages as the bare domain,
// which Search Console reported as "Duplicate without user-selected
// canonical". Send page loads on www to the one real address. Only GET/HEAD
// are redirected: a 301 would turn a POST into a GET and drop its body.
app.use('*', async (c, next) => {
  const method = c.req.method;
  if (method === 'GET' || method === 'HEAD') {
    const url = new URL(c.req.url);
    if (url.hostname === `www.${CANONICAL_HOST}`) {
      url.hostname = CANONICAL_HOST;
      url.protocol = 'https:';
      return c.redirect(url.toString(), 301);
    }
  }
  return next();
});

app.use('*', async (c, next) => {
  const corsMiddleware = cors({ origin: c.env.CLIENT_ORIGIN || '*' });
  return corsMiddleware(c, next);
});

// Baseline security headers on every response, app-wide (the admin screens
// already set their own frame/CSP headers on top of these — see
// routes/admin/index.js). No Content-Security-Policy here deliberately:
// Stripe Elements needs js.stripe.com script/frame access and a wrong CSP
// fails closed (breaks real payments) rather than open, so that needs its
// own dedicated pass against every resource the SPA actually loads.
app.use('*', async (c, next) => {
  await next();
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('X-Frame-Options', 'DENY');
  c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
  c.header('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  c.header('Permissions-Policy', 'geolocation=(self), camera=(), microphone=(), payment=(self)');
});

app.get('/api/health', (c) => c.json({ status: 'ok', service: 'rideshare-genesis-worker', time: new Date().toISOString() }));

app.route('/api/users', users);
app.route('/api/journeys', journeys);
app.route('/api/matching', matching);
app.route('/api/bookings', bookings);
app.route('/api/payments', payments);
app.route('/api/messages', messaging);
app.route('/api/safety', safety);
app.route('/api/governance', governance);
app.route('/api/ai', ai);
app.route('/api/tracking', tracking);
app.route('/api/feedback', feedback);
app.route('/api/push', push);
app.route('/api/driver-verification', driverVerification);
app.route('/api/admin/platform-settings', platformSettings);
app.route('/api/disputes', disputes);
app.route('/api/admin/live-map', liveLocations);
app.route('/api/monetization', monetizationPublic);
app.route('/api/pro', driverBilling);
app.route('/api/driver-balance', driverBalance);
app.route('/api/admin/driver-balances', driverBalanceAdmin);
app.route('/api/driver-payouts', driverPayouts);
app.route('/api/admin/driver-payouts', driverPayoutsAdmin);
app.route('/api/admin-team', adminTeam);
app.route('/api/referrals', referrals);
app.route('/api/admin/growth', growthAdmin);
app.route('/api/admin/revenue', revenueAdmin);
app.route('/api/admin/subscription-plans', subscriptionPlans);
app.route('/api/admin/subscriptions', subscriptions);
app.route('/api/admin/ad-slots', adSlots);
app.route('/api/ads', ads);
app.route('/api/admin/insurance-partners', insurancePartners);
app.route('/api/admin/users', adminUsers);
app.route('/api/admin/user-locations', adminUserLocations);
app.route('/api/admin/rides', adminRides);
app.route('/api/admin/payments', adminPayments);
app.route('/api/admin/funnel-stats', funnelStats);
app.route('/admin', admin);
app.route('/', landingMeta);

// Real-time messaging: browsers can't set custom headers on a WebSocket
// handshake, so the token travels as a query param here instead of an
// Authorization header. It's verified before the connection is ever
// forwarded to the booking's Durable Object.
app.get('/ws/booking/:id', async (c) => {
  const token = c.req.query('token');
  if (!token) return c.text('Missing token', 401);
  if (!c.env.JWT_SECRET) return c.text('Server misconfigured: JWT_SECRET not set', 500);

  let payload;
  try {
    payload = await verifyJwt(token, c.env.JWT_SECRET);
  } catch {
    return c.text('Invalid or expired token', 401);
  }

  const bookingId = c.req.param('id');
  try {
    await assertBookingAccess(c.env.DB, bookingId, payload.sub);
  } catch (err) {
    return c.text(err.message || 'Forbidden', err.status || 403);
  }

  const stub = c.env.BOOKING_ROOMS.get(c.env.BOOKING_ROOMS.idFromName(bookingId));
  const url = new URL(c.req.url);
  url.searchParams.set('userId', payload.sub);
  url.searchParams.set('bookingId', bookingId);
  return stub.fetch(url.toString(), c.req.raw);
});

// The Worker now runs first for every page (so the www redirect above can
// see every request — see run_worker_first in wrangler.toml). Anything it
// doesn't handle itself is a page or file of the app: hand it to the static
// assets, which still fall back to index.html for client-side routes.
const isApiPath = (p) => p === '/api' || p.startsWith('/api/') || p.startsWith('/ws/') || p.startsWith('/admin');

app.notFound(async (c) => {
  const method = c.req.method;
  if (!isApiPath(c.req.path) && (method === 'GET' || method === 'HEAD') && c.env.ASSETS) {
    // Re-wrap so the headers are mutable for middleware (e.g. CORS) that runs after.
    const res = await c.env.ASSETS.fetch(c.req.raw);
    return new Response(res.body, res);
  }
  return c.json({ error: { code: 'NOT_FOUND', message: `No route for ${method} ${c.req.path}` } }, 404);
});

app.onError((err, c) => {
  if (err instanceof ApiError) {
    return c.json({ error: { code: err.code, message: err.message, details: err.details } }, err.status);
  }
  console.error(err);
  return c.json({ error: { code: 'INTERNAL_ERROR', message: 'Something went wrong' } }, 500);
});

export default {
  fetch: app.fetch,
  // Fires on the cron schedule in wrangler.toml's [triggers] — a daily
  // email to the Owner with real numbers (new users, page views, revenue
  // captured), not anything an admin has to remember to go check.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(sendDailyDigest(env).catch((err) => console.error('[daily-digest] failed:', err.message)));
    // Auto-settles any payment whose confirmation window (see
    // lib/paymentSettlement.js) elapsed with no passenger confirmation and
    // no open dispute — the driver's held-back commission is debited then.
    ctx.waitUntil(
      sweepDuePayments(env.DB, env)
        .then((n) => n && console.log(`[payment-settlement] auto-settled ${n} payment(s)`))
        .catch((err) => console.error('[payment-settlement] sweep failed:', err.message))
    );
    // Moves any driver payout earning whose payout_hold_days has elapsed
    // from "pending" into "available" (see lib/driverPayouts.js).
    ctx.waitUntil(
      sweepMaturedEarnings(env.DB, env)
        .then((n) => n && console.log(`[driver-payouts] matured ${n} earning(s)`))
        .catch((err) => console.error('[driver-payouts] maturity sweep failed:', err.message))
    );
  },
};
