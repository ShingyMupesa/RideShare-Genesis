import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { buildTestApp } from './helpers/testApp.js';

// Mirrors mpesa.test.js's withMockedFetch helper — no Stripe-specific
// mocking precedent existed anywhere in this suite before this file, even
// though the ride-payment Stripe flow has used the same real API since it
// shipped. This is the first real exercise of that fetch-based client.
function withMockedFetch(handler, fn) {
  const original = global.fetch;
  global.fetch = handler;
  return Promise.resolve(fn()).finally(() => {
    global.fetch = original;
  });
}

// Stateless by design: checkout (POST, creating the intent) and confirm
// (GET, retrieving it) happen in separate requests, often wrapped in
// separate withMockedFetch calls within one test — there is no shared
// "real Stripe" state to simulate across them, just "what should Stripe
// say if asked right now", which is exactly what each call site needs.
let intentCounter = 0;
function mockStripe({ createStatus = 'requires_payment_method', retrieveStatus } = {}) {
  return async (url, opts) => {
    const u = String(url);
    if (opts?.method === 'POST' && u.endsWith('/payment_intents')) {
      intentCounter += 1;
      const id = `pi_test_${intentCounter}`;
      return { ok: true, json: async () => ({ id, status: createStatus, client_secret: `${id}_secret` }) };
    }
    const match = u.match(/\/payment_intents\/(pi_test_\d+)$/);
    if (match) {
      return { ok: true, json: async () => ({ id: match[1], status: retrieveStatus || createStatus }) };
    }
    throw new Error(`Unexpected fetch to ${url}`);
  };
}

describe('Pro Driver billing (subscriptions + commission perk)', () => {
  let app;
  let cleanup;
  let driverToken;
  let driverId;
  let riderToken;
  let journeyId;
  let adminToken;

  before(async () => {
    process.env.PLATFORM_COMMISSION_PCT = '10';
    process.env.STRIPE_SECRET_KEY = 'sk_test_fake';
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_fake';
    delete process.env.MPESA_CONSUMER_KEY; // keep M-Pesa off except where a test explicitly turns it on

    ({ app, cleanup } = await buildTestApp());

    // Not what this suite is about — a new driver's free-rides grace
    // period (see driverBalance/repository.js) would otherwise give the
    // driver registered below 0% commission on their first few rides,
    // which is exactly what the tests just below assert *isn't* the case.
    const { setSetting } = await import('../src/governance/platformSettings.js');
    setSetting('driver_grace_free_rides', '0');
    setSetting('driver_grace_days', '0');

    const driver = await request(app).post('/api/users/register').send({
      email: 'pro-driver@example.com',
      password: 'supersecret1',
      fullName: 'Pro Driver',
      acceptedTerms: true,
    });
    driverToken = driver.body.token;
    driverId = driver.body.user.id;

    const rider = await request(app).post('/api/users/register').send({
      email: 'pro-rider@example.com',
      password: 'supersecret1',
      fullName: 'Pro Rider',
      acceptedTerms: true,
    });
    riderToken = rider.body.token;

    const admin = await request(app).post('/api/users/register').send({
      email: 'pro-admin@example.com',
      password: 'supersecret1',
      fullName: 'Pro Admin',
      acceptedTerms: true,
    });
    const { db } = await import('../src/db/connection.js');
    db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(admin.body.user.id);
    const relog = await request(app).post('/api/users/login').send({ email: 'pro-admin@example.com', password: 'supersecret1' });
    adminToken = relog.body.token;

    const journeyRes = await request(app)
      .post('/api/journeys')
      .set('Authorization', `Bearer ${driverToken}`)
      .send({
        type: 'offer',
        origin: { label: 'Origin', lat: 0, lng: 0 },
        destination: { label: 'Dest', lat: 1, lng: 1 },
        departureTime: new Date(Date.now() + 3600_000).toISOString(),
        seats: 4,
        pricePerSeat: 100,
        currency: 'KES',
      });
    journeyId = journeyRes.body.journey.id;
  });

  after(() => cleanup());

  async function bookAndPay(method = 'wallet') {
    const bookingRes = await request(app).post('/api/bookings').set('Authorization', `Bearer ${riderToken}`).send({ journeyId, seats: 1 });
    const bookingId = bookingRes.body.booking.id;
    const payRes = await request(app).post('/api/payments').set('Authorization', `Bearer ${riderToken}`).send({ bookingId, method });
    return payRes.body.payment;
  }

  describe('plan listing and seeding', () => {
    test('GET /api/pro/plans returns the two launch plans, 5% commission perk, no duplicates', async () => {
      const res = await request(app).get('/api/pro/plans');
      assert.equal(res.status, 200);
      assert.equal(res.body.platformCommissionPct, 10);
      assert.equal(res.body.checkout.stripe, true);
      assert.equal(res.body.plans.length, 2);
      assert.ok(res.body.plans.every((p) => p.commissionRatePct === 5));
      assert.ok(res.body.plans.some((p) => p.billingPeriod === 'monthly' && p.priceAmount === 500));
      assert.ok(res.body.plans.some((p) => p.billingPeriod === 'yearly' && p.priceAmount === 5000));
    });

    test('the seeding SQL itself is idempotent under concurrent racing attempts', async () => {
      // The exact race this codebase already hit in production (see commit
      // "Fix duplicate Pro Driver plans when first requests race"): many
      // Workers isolates, each cold (its own in-memory "have I seeded yet?"
      // flag unset), can all see an empty table at once. That in-memory
      // flag can't be exercised a second time from inside one Node process
      // (buildTestApp() here shares one process-wide better-sqlite3
      // connection, per src/db/connection.js's module-level singleton, so a
      // second buildTestApp() call doesn't get a genuinely fresh DB/flag
      // state — it was tried and silently tested nothing). What actually
      // prevents duplicates across real concurrent cold isolates is the SQL
      // itself: fixed plan IDs + INSERT OR IGNORE. Test that directly by
      // firing the exact seeding statement many times concurrently, with no
      // flag short-circuiting any of them, and confirming only one of each
      // survives. (The full real thing — actual concurrent HTTP requests
      // against a genuinely cold worker + real D1 — was verified manually
      // against `wrangler dev` with a freshly emptied local D1 table: 15
      // concurrent first requests, exactly 2 plans resulted, every time.)
      // Only the monthly row — deleting the yearly plan too would leave it
      // permanently gone for the rest of this file's tests (this process's
      // DB connection, and this module's seedChecked flag, are both shared
      // across every test in the file; nothing re-seeds it afterwards).
      const { db } = await import('../src/db/connection.js');
      db.prepare("DELETE FROM driver_subscription_plans WHERE id = 'plan_pro_monthly'").run();
      const insert = () =>
        db
          .prepare(
            `INSERT OR IGNORE INTO driver_subscription_plans (id, name, description, price_amount, currency, billing_period, perks_json, active, commission_rate_pct)
             VALUES ('plan_pro_monthly', 'Pro Driver — Monthly', 'desc', 500, 'KES', 'monthly', '[]', 1, 5)`
          )
          .run();
      await Promise.all(Array.from({ length: 20 }, () => Promise.resolve().then(insert)));
      const count = db.prepare("SELECT COUNT(*) AS n FROM driver_subscription_plans WHERE id = 'plan_pro_monthly'").get();
      assert.equal(count.n, 1, '20 racing inserts of the same fixed ID must leave exactly one row');
    });
  });

  describe('a ride payment before any subscription — full platform rate', () => {
    test('charges the full 10% platform commission', async () => {
      const payment = await bookAndPay();
      assert.equal(payment.status, 'CAPTURED');
      assert.equal(Number(payment.commission_rate), 0.1);
      assert.equal(Number(payment.commission_amount), 10); // 10% of 100
    });
  });

  describe('Stripe checkout', () => {
    test('rejects an unknown plan', async () => {
      const res = await request(app).post('/api/pro/checkout/stripe').set('Authorization', `Bearer ${driverToken}`).send({ planId: 'nope' });
      assert.equal(res.status, 404);
    });

    test('never activates a subscription on an intent Stripe reports as not actually paid', async () => {
      const planRes = await request(app).get('/api/pro/plans');
      const monthly = planRes.body.plans.find((p) => p.billingPeriod === 'monthly');

      let checkout;
      await withMockedFetch(mockStripe({}), async () => {
        const res = await request(app).post('/api/pro/checkout/stripe').set('Authorization', `Bearer ${driverToken}`).send({ planId: monthly.id });
        assert.equal(res.status, 201);
        checkout = res.body;
      });

      // The server re-asks Stripe directly rather than trusting the client —
      // here Stripe itself says the card attempt needs a new payment method,
      // so this must land as FAILED, not a trusted "it worked".
      await withMockedFetch(mockStripe({ retrieveStatus: 'requires_payment_method' }), async () => {
        const res = await request(app).post(`/api/pro/checkout/stripe/${checkout.paymentId}/confirm`).set('Authorization', `Bearer ${driverToken}`);
        assert.equal(res.body.payment.status, 'FAILED');
      });
      const meAfterFailure = await request(app).get('/api/pro/me').set('Authorization', `Bearer ${driverToken}`);
      assert.equal(meAfterFailure.body.subscription, null);
    });

    test('activates the subscription once Stripe genuinely confirms success', async () => {
      const planRes = await request(app).get('/api/pro/plans');
      const monthly = planRes.body.plans.find((p) => p.billingPeriod === 'monthly');

      let checkout;
      await withMockedFetch(mockStripe({}), async () => {
        const res = await request(app).post('/api/pro/checkout/stripe').set('Authorization', `Bearer ${driverToken}`).send({ planId: monthly.id });
        checkout = res.body;
      });

      await withMockedFetch(mockStripe({ retrieveStatus: 'succeeded' }), async () => {
        const res = await request(app).post(`/api/pro/checkout/stripe/${checkout.paymentId}/confirm`).set('Authorization', `Bearer ${driverToken}`);
        assert.equal(res.body.payment.status, 'CAPTURED');
      });

      const me = await request(app).get('/api/pro/me').set('Authorization', `Bearer ${driverToken}`);
      assert.ok(me.body.subscription);
      assert.equal(me.body.subscription.planId, monthly.id);
      assert.equal(me.body.subscription.commissionRatePct, 5);
    });

    test('a non-owner cannot confirm someone else’s subscription payment', async () => {
      const planRes = await request(app).get('/api/pro/plans');
      const monthly = planRes.body.plans.find((p) => p.billingPeriod === 'monthly');
      let paymentId;
      await withMockedFetch(mockStripe({}), async () => {
        const res = await request(app).post('/api/pro/checkout/stripe').set('Authorization', `Bearer ${driverToken}`).send({ planId: monthly.id });
        paymentId = res.body.paymentId;
      });
      const res = await request(app).post(`/api/pro/checkout/stripe/${paymentId}/confirm`).set('Authorization', `Bearer ${riderToken}`);
      assert.equal(res.status, 403);
    });

    test('double-confirming an already-captured payment does not grant a second billing period', async () => {
      const planRes = await request(app).get('/api/pro/plans');
      const monthly = planRes.body.plans.find((p) => p.billingPeriod === 'monthly');
      let paymentId;
      await withMockedFetch(mockStripe({}), async () => {
        const res = await request(app).post('/api/pro/checkout/stripe').set('Authorization', `Bearer ${driverToken}`).send({ planId: monthly.id });
        paymentId = res.body.paymentId;
      });
      await withMockedFetch(mockStripe({ retrieveStatus: 'succeeded' }), () =>
        request(app).post(`/api/pro/checkout/stripe/${paymentId}/confirm`).set('Authorization', `Bearer ${driverToken}`)
      );
      const meAfterFirst = await request(app).get('/api/pro/me').set('Authorization', `Bearer ${driverToken}`);
      const endsAtFirst = meAfterFirst.body.subscription.endsAt;

      // Same payment confirmed again (e.g. a retried request) — idempotent
      // claim means this must be a no-op, not a second activation.
      await withMockedFetch(mockStripe({ retrieveStatus: 'succeeded' }), () =>
        request(app).post(`/api/pro/checkout/stripe/${paymentId}/confirm`).set('Authorization', `Bearer ${driverToken}`)
      );
      const meAfterSecond = await request(app).get('/api/pro/me').set('Authorization', `Bearer ${driverToken}`);
      assert.equal(meAfterSecond.body.subscription.endsAt, endsAtFirst);
    });
  });

  describe('the paid perk actually changes what the platform charges', () => {
    test("after activation, the driver's rides are charged the plan's 5% rate instead of the platform's 10%", async () => {
      const payment = await bookAndPay();
      assert.equal(Number(payment.commission_rate), 0.05, 'expected the Pro Driver 5% rate, not the 10% platform default');
      assert.equal(Number(payment.commission_amount), 5); // 5% of 100
    });

    test("a plan can never charge MORE than the platform rate, even if misconfigured", async () => {
      // Directly misconfigure a plan's commission above the platform rate
      // and confirm commissionRateForBooking still clamps to the lower of
      // the two, exactly as its own comment promises.
      const { db } = await import('../src/db/connection.js');
      db.prepare("UPDATE driver_subscription_plans SET commission_rate_pct = 50 WHERE id = 'plan_pro_monthly'").run();
      const payment = await bookAndPay();
      assert.ok(Number(payment.commission_rate) <= 0.1, 'commission must never exceed the platform rate');
      db.prepare("UPDATE driver_subscription_plans SET commission_rate_pct = 5 WHERE id = 'plan_pro_monthly'").run();
    });
  });

  describe('renewal stacking', () => {
    test('paying again before expiry extends the existing subscription instead of creating a second one', async () => {
      const meBefore = await request(app).get('/api/pro/me').set('Authorization', `Bearer ${driverToken}`);
      const endsAtBefore = new Date(meBefore.body.subscription.endsAt.replace(' ', 'T') + 'Z');

      const planRes = await request(app).get('/api/pro/plans');
      const monthly = planRes.body.plans.find((p) => p.billingPeriod === 'monthly');
      let paymentId;
      await withMockedFetch(mockStripe({}), async () => {
        const res = await request(app).post('/api/pro/checkout/stripe').set('Authorization', `Bearer ${driverToken}`).send({ planId: monthly.id });
        paymentId = res.body.paymentId;
      });
      await withMockedFetch(mockStripe({ retrieveStatus: 'succeeded' }), () =>
        request(app).post(`/api/pro/checkout/stripe/${paymentId}/confirm`).set('Authorization', `Bearer ${driverToken}`)
      );

      const { db } = await import('../src/db/connection.js');
      const subscriptionCount = db.prepare('SELECT COUNT(*) AS n FROM driver_subscriptions WHERE user_id = ?').get(driverId);
      assert.equal(subscriptionCount.n, 1, 'renewal must extend the one subscription row, not create a second');

      const meAfter = await request(app).get('/api/pro/me').set('Authorization', `Bearer ${driverToken}`);
      const endsAtAfter = new Date(meAfter.body.subscription.endsAt.replace(' ', 'T') + 'Z');
      assert.ok(endsAtAfter > endsAtBefore, 'renewal should push the expiry further out, not reset it');
    });
  });

  describe('admin revenue endpoint', () => {
    test('requires admin', async () => {
      const res = await request(app).get('/api/admin/revenue').set('Authorization', `Bearer ${driverToken}`);
      assert.equal(res.status, 403);
    });

    test('reports subscription revenue and active subscriber count', async () => {
      const res = await request(app).get('/api/admin/revenue').set('Authorization', `Bearer ${adminToken}`);
      assert.equal(res.status, 200);
      assert.ok(res.body.activeSubscribers >= 1);
      assert.ok(Array.isArray(res.body.subscriptions));
      const kes = res.body.subscriptions.find((s) => s.currency === 'KES');
      assert.ok(kes && kes.payments >= 1);
    });
  });
});
