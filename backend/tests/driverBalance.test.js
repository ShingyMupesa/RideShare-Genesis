import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { buildTestApp } from './helpers/testApp.js';

// Mirrors driverBilling.test.js's mockStripe/withMockedFetch pattern
// exactly — checkout (POST, creating the intent) and confirm (GET,
// retrieving it) happen in separate requests, so the mock is stateless by
// design: each call independently returns whatever status it's configured
// with, with no shared "real Stripe" state to simulate across them.
function withMockedFetch(handler, fn) {
  const original = global.fetch;
  global.fetch = handler;
  return Promise.resolve(fn()).finally(() => {
    global.fetch = original;
  });
}

let intentCounter = 0;
function mockStripe({ createStatus = 'requires_payment_method', retrieveStatus } = {}) {
  return async (url, opts) => {
    const u = String(url);
    if (opts?.method === 'POST' && u.endsWith('/payment_intents')) {
      intentCounter += 1;
      const id = `pi_bal_test_${intentCounter}`;
      return { ok: true, json: async () => ({ id, status: createStatus, client_secret: `${id}_secret` }) };
    }
    const match = u.match(/\/payment_intents\/(pi_bal_test_\d+)$/);
    if (match) {
      return { ok: true, json: async () => ({ id: match[1], status: retrieveStatus || createStatus }) };
    }
    throw new Error(`Unexpected fetch to ${url}`);
  };
}

describe('Driver prepaid balance (cash commission collection)', () => {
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
    delete process.env.MPESA_CONSUMER_KEY;

    ({ app, cleanup } = await buildTestApp());

    // This suite is about what happens once commission applies — the
    // grace period itself (a new driver's first rides being free) is a
    // separate concern with its own describe block below, using the real
    // defaults. Disabling it here keeps these tests' original intent:
    // "once a ride is actually charged, does debit/blocking/admin-adjust
    // work correctly".
    const { setSetting } = await import('../src/governance/platformSettings.js');
    setSetting('driver_grace_free_rides', '0');
    setSetting('driver_grace_days', '0');

    const driver = await request(app).post('/api/users/register').send({
      email: 'balance-driver@example.com',
      password: 'supersecret1',
      fullName: 'Balance Driver',
      acceptedTerms: true,
    });
    driverToken = driver.body.token;
    driverId = driver.body.user.id;

    const rider = await request(app).post('/api/users/register').send({
      email: 'balance-rider@example.com',
      password: 'supersecret1',
      fullName: 'Balance Rider',
      acceptedTerms: true,
    });
    riderToken = rider.body.token;

    const admin = await request(app).post('/api/users/register').send({
      email: 'balance-admin@example.com',
      password: 'supersecret1',
      fullName: 'Balance Admin',
      acceptedTerms: true,
    });
    const { db } = await import('../src/db/connection.js');
    db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(admin.body.user.id);
    const relog = await request(app).post('/api/users/login').send({ email: 'balance-admin@example.com', password: 'supersecret1' });
    adminToken = relog.body.token;

    journeyId = await postOfferJourney();
  });

  after(() => cleanup());

  async function postOfferJourney() {
    const res = await request(app)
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
    return res.body.journey?.id;
  }

  // The commission debit is deferred to settlement (see
  // payments/settlement.js) rather than happening the instant a cash
  // payment is captured — this helper fast-forwards past that confirmation
  // window the same way the daily sweep eventually would, so tests whose
  // actual subject is "does the debit land correctly" aren't also tests of
  // the settlement timing itself (that's covered in its own file).
  async function bookAndPayCash() {
    const bookingRes = await request(app).post('/api/bookings').set('Authorization', `Bearer ${riderToken}`).send({ journeyId, seats: 1 });
    const bookingId = bookingRes.body.booking.id;
    const payRes = await request(app).post('/api/payments').set('Authorization', `Bearer ${riderToken}`).send({ bookingId, method: 'cash' });
    const { finalizePayment } = await import('../src/payments/settlement.js');
    finalizePayment(payRes.body.payment.id);
    return payRes.body.payment;
  }

  describe('cash commission debit', () => {
    test('a cash ride payment debits the driving driver\'s balance by the commission owed', async () => {
      const payment = await bookAndPayCash();
      assert.equal(payment.status, 'CAPTURED');
      assert.equal(Number(payment.commission_amount), 10); // 10% of 100

      const me = await request(app).get('/api/driver-balance/me').set('Authorization', `Bearer ${driverToken}`);
      const kes = me.body.balances.find((b) => b.currency === 'KES');
      assert.equal(kes.balance, -10);
      assert.ok(me.body.entries.some((e) => e.entryType === 'commission_debit' && e.amount === -10));
    });

    test('a second cash ride stacks another debit onto the same balance', async () => {
      await bookAndPayCash();
      const me = await request(app).get('/api/driver-balance/me').set('Authorization', `Bearer ${driverToken}`);
      const kes = me.body.balances.find((b) => b.currency === 'KES');
      assert.equal(kes.balance, -20); // two cash rides at -10 each
    });
  });

  describe('posting gate', () => {
    test('a driver whose balance is below the threshold cannot post a new offer journey', async () => {
      const me = await request(app).get('/api/driver-balance/me').set('Authorization', `Bearer ${driverToken}`);
      assert.equal(me.body.blocked, true); // -20 < default threshold of 0

      const res = await request(app)
        .post('/api/journeys')
        .set('Authorization', `Bearer ${driverToken}`)
        .send({
          type: 'offer',
          origin: { label: 'Origin', lat: 0, lng: 0 },
          destination: { label: 'Dest', lat: 1, lng: 1 },
          departureTime: new Date(Date.now() + 3600_000).toISOString(),
          seats: 1,
          pricePerSeat: 50,
          currency: 'KES',
        });
      assert.equal(res.status, 402);
      assert.equal(res.body.error.code, 'DRIVER_BALANCE_NEGATIVE');
    });

    test('the same blocked driver can still post a ride *request* (the gate only ever applies to offers)', async () => {
      const res = await request(app)
        .post('/api/journeys')
        .set('Authorization', `Bearer ${driverToken}`)
        .send({
          type: 'request',
          origin: { label: 'Origin', lat: 0, lng: 0 },
          destination: { label: 'Dest', lat: 1, lng: 1 },
          departureTime: new Date(Date.now() + 3600_000).toISOString(),
          seats: 1,
          pricePerSeat: 50,
          currency: 'KES',
        });
      assert.equal(res.status, 201);
    });
  });

  describe('Stripe top-up', () => {
    test('topping up raises the balance and unblocks posting', async () => {
      let checkout;
      await withMockedFetch(mockStripe({}), async () => {
        const res = await request(app).post('/api/driver-balance/checkout/stripe').set('Authorization', `Bearer ${driverToken}`).send({ amount: 50, currency: 'KES' });
        assert.equal(res.status, 201);
        checkout = res.body;
      });

      await withMockedFetch(mockStripe({ retrieveStatus: 'succeeded' }), async () => {
        const res = await request(app).post(`/api/driver-balance/checkout/stripe/${checkout.topupId}/confirm`).set('Authorization', `Bearer ${driverToken}`);
        assert.equal(res.body.topup.status, 'CAPTURED');
      });

      const me = await request(app).get('/api/driver-balance/me').set('Authorization', `Bearer ${driverToken}`);
      const kes = me.body.balances.find((b) => b.currency === 'KES');
      assert.equal(kes.balance, 30); // -20 + 50
      assert.equal(me.body.blocked, false);

      const postRes = await request(app)
        .post('/api/journeys')
        .set('Authorization', `Bearer ${driverToken}`)
        .send({
          type: 'offer',
          origin: { label: 'Origin', lat: 0, lng: 0 },
          destination: { label: 'Dest', lat: 1, lng: 1 },
          departureTime: new Date(Date.now() + 3600_000).toISOString(),
          seats: 1,
          pricePerSeat: 50,
          currency: 'KES',
        });
      assert.equal(postRes.status, 201);
    });

    test('never activates a top-up on an intent Stripe reports as not actually paid', async () => {
      let checkout;
      await withMockedFetch(mockStripe({}), async () => {
        const res = await request(app).post('/api/driver-balance/checkout/stripe').set('Authorization', `Bearer ${driverToken}`).send({ amount: 20, currency: 'KES' });
        checkout = res.body;
      });
      const before = await request(app).get('/api/driver-balance/me').set('Authorization', `Bearer ${driverToken}`);
      const beforeBalance = before.body.balances.find((b) => b.currency === 'KES').balance;

      await withMockedFetch(mockStripe({ retrieveStatus: 'requires_payment_method' }), async () => {
        const res = await request(app).post(`/api/driver-balance/checkout/stripe/${checkout.topupId}/confirm`).set('Authorization', `Bearer ${driverToken}`);
        assert.equal(res.body.topup.status, 'FAILED');
      });

      const after = await request(app).get('/api/driver-balance/me').set('Authorization', `Bearer ${driverToken}`);
      assert.equal(after.body.balances.find((b) => b.currency === 'KES').balance, beforeBalance);
    });

    test('double-confirming an already-captured top-up does not double-credit', async () => {
      let checkout;
      await withMockedFetch(mockStripe({}), async () => {
        const res = await request(app).post('/api/driver-balance/checkout/stripe').set('Authorization', `Bearer ${driverToken}`).send({ amount: 15, currency: 'KES' });
        checkout = res.body;
      });
      await withMockedFetch(mockStripe({ retrieveStatus: 'succeeded' }), () =>
        request(app).post(`/api/driver-balance/checkout/stripe/${checkout.topupId}/confirm`).set('Authorization', `Bearer ${driverToken}`)
      );
      const afterFirst = await request(app).get('/api/driver-balance/me').set('Authorization', `Bearer ${driverToken}`);
      const balanceAfterFirst = afterFirst.body.balances.find((b) => b.currency === 'KES').balance;

      await withMockedFetch(mockStripe({ retrieveStatus: 'succeeded' }), () =>
        request(app).post(`/api/driver-balance/checkout/stripe/${checkout.topupId}/confirm`).set('Authorization', `Bearer ${driverToken}`)
      );
      const afterSecond = await request(app).get('/api/driver-balance/me').set('Authorization', `Bearer ${driverToken}`);
      assert.equal(afterSecond.body.balances.find((b) => b.currency === 'KES').balance, balanceAfterFirst);
    });

    test('a non-owner cannot confirm someone else’s top-up', async () => {
      let checkout;
      await withMockedFetch(mockStripe({}), async () => {
        const res = await request(app).post('/api/driver-balance/checkout/stripe').set('Authorization', `Bearer ${driverToken}`).send({ amount: 5, currency: 'KES' });
        checkout = res.body;
      });
      const res = await request(app).post(`/api/driver-balance/checkout/stripe/${checkout.topupId}/confirm`).set('Authorization', `Bearer ${riderToken}`);
      assert.equal(res.status, 403);
    });
  });

  describe('admin: visibility + manual adjustment', () => {
    test('requires admin', async () => {
      const res = await request(app).get('/api/admin/driver-balances').set('Authorization', `Bearer ${riderToken}`);
      assert.equal(res.status, 403);
    });

    test('lists every driver balance on file', async () => {
      const res = await request(app).get('/api/admin/driver-balances').set('Authorization', `Bearer ${adminToken}`);
      assert.equal(res.status, 200);
      assert.ok(res.body.balances.some((b) => b.userId === driverId && b.currency === 'KES'));
    });

    test('an admin can manually credit a driver (e.g. a comp or dispute settlement)', async () => {
      const before = await request(app).get('/api/driver-balance/me').set('Authorization', `Bearer ${driverToken}`);
      const beforeBalance = before.body.balances.find((b) => b.currency === 'KES').balance;

      const res = await request(app)
        .post(`/api/admin/driver-balances/${driverId}/adjust`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ amount: 100, currency: 'KES', note: 'Goodwill credit' });
      assert.equal(res.status, 200);
      assert.equal(res.body.balance, beforeBalance + 100);

      const after = await request(app).get('/api/driver-balance/me').set('Authorization', `Bearer ${driverToken}`);
      assert.ok(after.body.entries.some((e) => e.entryType === 'admin_adjustment' && e.note === 'Goodwill credit'));
    });
  });
});

describe('Commission-free grace period for new drivers', () => {
  let app;
  let cleanup;
  let driverToken;
  let driverId;
  let riderToken;
  let journeyId;

  before(async () => {
    process.env.PLATFORM_COMMISSION_PCT = '10';
    ({ app, cleanup } = await buildTestApp());
    // Explicit, not relying on "nothing stored = default": the db module's
    // singleton (see db/connection.js) binds to its file at first import in
    // this process, so a second buildTestApp() call in the same file isn't
    // guaranteed a genuinely isolated settings table the way a fresh
    // process would be — the earlier describe block above may have left
    // grace explicitly disabled in whatever table this ends up sharing.
    const { setSetting } = await import('../src/governance/platformSettings.js');
    setSetting('driver_grace_free_rides', '5');
    setSetting('driver_grace_days', '7');

    const driver = await request(app).post('/api/users/register').send({
      email: 'grace-driver@example.com',
      password: 'supersecret1',
      fullName: 'Grace Driver',
      acceptedTerms: true,
    });
    driverToken = driver.body.token;
    driverId = driver.body.user.id;

    const rider = await request(app).post('/api/users/register').send({
      email: 'grace-rider@example.com',
      password: 'supersecret1',
      fullName: 'Grace Rider',
      acceptedTerms: true,
    });
    riderToken = rider.body.token;

    const journeyRes = await request(app)
      .post('/api/journeys')
      .set('Authorization', `Bearer ${driverToken}`)
      .send({
        type: 'offer',
        origin: { label: 'Origin', lat: 0, lng: 0 },
        destination: { label: 'Dest', lat: 1, lng: 1 },
        departureTime: new Date(Date.now() + 3600_000).toISOString(),
        seats: 10,
        pricePerSeat: 100,
        currency: 'KES',
      });
    journeyId = journeyRes.body.journey.id;
  });

  after(() => cleanup());

  // See the other describe block's identical helper for why this
  // fast-forwards settlement rather than relying on an immediate debit.
  async function bookAndPayCash() {
    const bookingRes = await request(app).post('/api/bookings').set('Authorization', `Bearer ${riderToken}`).send({ journeyId, seats: 1 });
    const bookingId = bookingRes.body.booking.id;
    const payRes = await request(app).post('/api/payments').set('Authorization', `Bearer ${riderToken}`).send({ bookingId, method: 'cash' });
    const { finalizePayment } = await import('../src/payments/settlement.js');
    finalizePayment(payRes.body.payment.id);
    return payRes.body.payment;
  }

  test('the first 5 cash rides are commission-free, with no debit to the balance', async () => {
    for (let i = 0; i < 5; i += 1) {
      const payment = await bookAndPayCash();
      assert.equal(Number(payment.commission_rate), 0, `ride ${i + 1} should be commission-free`);
      assert.equal(Number(payment.commission_amount), 0);
    }
    const me = await request(app).get('/api/driver-balance/me').set('Authorization', `Bearer ${driverToken}`);
    assert.equal(me.body.balances.length, 0, 'no debit ever happened, so no balance row exists yet');
    assert.deepEqual(
      me.body.entries.filter((e) => e.entryType === 'commission_debit'),
      []
    );
  });

  test('the 6th ride resumes normal commission once the free-ride count is used up', async () => {
    const payment = await bookAndPayCash();
    assert.equal(Number(payment.commission_rate), 0.1);
    assert.equal(Number(payment.commission_amount), 10); // 10% of 100

    const me = await request(app).get('/api/driver-balance/me').set('Authorization', `Bearer ${driverToken}`);
    assert.equal(me.body.balances.find((b) => b.currency === 'KES').balance, -10);
    assert.equal(me.body.grace.active, false);
    assert.equal(me.body.grace.ridesRemaining, 0);
  });

  test('"whichever comes first": the days limit can end the grace period even with free rides still unused', async () => {
    // A second driver who has only used 1 of their 5 free rides, but whose
    // first (and only) ride happened "8 days ago" — past the 7-day limit.
    const driver2 = await request(app).post('/api/users/register').send({
      email: 'grace-driver-2@example.com',
      password: 'supersecret1',
      fullName: 'Grace Driver 2',
      acceptedTerms: true,
    });
    const driver2Token = driver2.body.token;
    const journey2Res = await request(app)
      .post('/api/journeys')
      .set('Authorization', `Bearer ${driver2Token}`)
      .send({
        type: 'offer',
        origin: { label: 'Origin', lat: 0, lng: 0 },
        destination: { label: 'Dest', lat: 1, lng: 1 },
        departureTime: new Date(Date.now() + 3600_000).toISOString(),
        seats: 1,
        pricePerSeat: 100,
        currency: 'KES',
      });
    const journey2Id = journey2Res.body.journey.id;

    const bookingRes = await request(app).post('/api/bookings').set('Authorization', `Bearer ${riderToken}`).send({ journeyId: journey2Id, seats: 1 });
    const bookingId = bookingRes.body.booking.id;
    const firstPay = await request(app).post('/api/payments').set('Authorization', `Bearer ${riderToken}`).send({ bookingId, method: 'cash' });
    assert.equal(Number(firstPay.body.payment.commission_rate), 0, 'ride 1 of 5 is still within the free-ride count');

    const { db } = await import('../src/db/connection.js');
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 3600_000).toISOString();
    db.prepare("UPDATE payments SET created_at = ? WHERE id = ?").run(eightDaysAgo, firstPay.body.payment.id);

    const me = await request(app).get('/api/driver-balance/me').set('Authorization', `Bearer ${driver2Token}`);
    assert.equal(me.body.grace.active, false, 'grace should be over on days alone, even with 4 free rides technically still unused');

    const secondBookingRes = await request(app).post('/api/bookings').set('Authorization', `Bearer ${riderToken}`).send({ journeyId: journey2Id, seats: 1 });
    const secondPay = await request(app)
      .post('/api/payments')
      .set('Authorization', `Bearer ${riderToken}`)
      .send({ bookingId: secondBookingRes.body.booking.id, method: 'cash' });
    assert.equal(Number(secondPay.body.payment.commission_rate), 0.1, 'commission applies again now that the days limit has passed');
  });
});
