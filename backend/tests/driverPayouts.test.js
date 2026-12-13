import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { buildTestApp } from './helpers/testApp.js';

// Driver payout ledger — the withdrawable side of a card/wallet-paid ride
// (see src/driverPayouts/repository.js and src/payments/settlement.js).
// Separate from the Wallet (driver_balances), which is never withdrawable.
describe('Driver payouts (withdrawable earnings ledger)', () => {
  let app;
  let cleanup;
  let riderToken;
  let riderId;
  let adminToken;
  let adminId;
  let Settlement;
  let Payouts;
  let db;
  let driverSeq = 0;

  before(async () => {
    process.env.PLATFORM_COMMISSION_PCT = '10';
    // isLiveMoneyMethod only credits a driver payout for wallet/card_stripe
    // once a real (non-test-mode) processor is actually configured — a
    // live-looking key here is what makes these tests exercise the real
    // creditEarning/clawbackEarning path at all. See the dedicated test
    // below for the test-mode-key case this key prefix is guarding against.
    process.env.STRIPE_SECRET_KEY = 'sk_live_test_fixture_only';
    ({ app, cleanup } = await buildTestApp());

    const { setSetting } = await import('../src/governance/platformSettings.js');
    setSetting('driver_grace_free_rides', '0');
    setSetting('driver_grace_days', '0');
    setSetting('payment_confirmation_window_days', '0'); // settle immediately for these tests
    setSetting('payout_hold_days', '14');

    Settlement = await import('../src/payments/settlement.js');
    Payouts = await import('../src/driverPayouts/repository.js');
    ({ db } = await import('../src/db/connection.js'));

    const rider = await request(app).post('/api/users/register').send({
      email: 'payout-rider@example.com',
      password: 'supersecret1',
      fullName: 'Payout Rider',
      acceptedTerms: true,
    });
    riderToken = rider.body.token;
    riderId = rider.body.user.id;

    const admin = await request(app).post('/api/users/register').send({
      email: 'payout-admin@example.com',
      password: 'supersecret1',
      fullName: 'Payout Admin',
      acceptedTerms: true,
    });
    adminId = admin.body.user.id;
    db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(adminId);
    const relog = await request(app).post('/api/users/login').send({ email: 'payout-admin@example.com', password: 'supersecret1' });
    adminToken = relog.body.token;
  });

  after(() => {
    delete process.env.STRIPE_SECRET_KEY;
    cleanup();
  });

  // Every balance-sensitive test gets its OWN driver + journey, so one
  // test's earnings/withdrawals can never leak into another's assertions
  // about absolute balances.
  async function freshDriver() {
    driverSeq += 1;
    const email = `payout-driver-${driverSeq}@example.com`;
    const driver = await request(app).post('/api/users/register').send({ email, password: 'supersecret1', fullName: `Payout Driver ${driverSeq}`, acceptedTerms: true });
    const driverToken = driver.body.token;
    const driverId = driver.body.user.id;

    const journeyRes = await request(app)
      .post('/api/journeys')
      .set('Authorization', `Bearer ${driverToken}`)
      .send({
        type: 'offer',
        origin: { label: 'A', lat: 0, lng: 0 },
        destination: { label: 'B', lat: 1, lng: 1 },
        departureTime: new Date(Date.now() + 3600_000).toISOString(),
        seats: 20,
        pricePerSeat: 100,
        currency: 'KES',
      });
    return { driverId, driverToken, journeyId: journeyRes.body.journey.id };
  }

  // Funds the rider's Wallet, then pays for a fresh booking on the given
  // journey with it — the settlement window is 0 days (set above) so the
  // payment captures straight into 'pending' with an immediately-due
  // deadline; a test calling Settlement.finalizePayment settles it on
  // demand instead of waiting on real time.
  async function bookAndPayWallet(journeyId) {
    const { adminAdjust } = await import('../src/driverBalance/repository.js');
    adminAdjust({ userId: riderId, currency: 'KES', amount: 100, note: 'test topup' });

    const bookingRes = await request(app).post('/api/bookings').set('Authorization', `Bearer ${riderToken}`).send({ journeyId, seats: 1 });
    const bookingId = bookingRes.body.booking.id;
    const payRes = await request(app).post('/api/payments').set('Authorization', `Bearer ${riderToken}`).send({ bookingId, method: 'wallet' });
    assert.equal(payRes.status, 201);
    return { paymentId: payRes.body.payment.id, bookingId };
  }

  // Settles a wallet payment and immediately matures its earning (forces
  // available_at into the past, then sweeps) — the common setup almost
  // every test below needs before it can assert on `available`.
  async function settleAndMature(journeyId) {
    const { paymentId, bookingId } = await bookAndPayWallet(journeyId);
    Settlement.finalizePayment(paymentId, 'sweep');
    db.prepare(`UPDATE driver_payout_entries SET available_at = datetime('now', '-1 minute') WHERE payment_id = ? AND entry_type = 'earning_credit'`).run(paymentId);
    Payouts.sweepMaturedEarnings();
    return { paymentId, bookingId };
  }

  test('a wallet payment never mints a driver payout while Stripe is only configured in test mode, but does once a real processor is live (closes a real-money-extraction gap)', async () => {
    const liveKey = process.env.STRIPE_SECRET_KEY;
    const { driverId, journeyId } = await freshDriver();

    process.env.STRIPE_SECRET_KEY = 'sk_test_definitely_not_live';
    try {
      const { paymentId } = await bookAndPayWallet(journeyId);
      Settlement.finalizePayment(paymentId, 'sweep');
      const balances = Payouts.getPayoutBalances(driverId);
      assert.equal(balances.length, 0, 'a test-mode-only configuration must never credit a withdrawable driver payout');
    } finally {
      process.env.STRIPE_SECRET_KEY = liveKey;
    }

    // Same driver, same journey, but with a real processor configured —
    // settling a wallet-paid ride now credits the payout balance as
    // pending (held), not available.
    const { paymentId } = await bookAndPayWallet(journeyId);
    Settlement.finalizePayment(paymentId, 'sweep');
    const [balance] = Payouts.getPayoutBalances(driverId);
    assert.equal(balance.pending, 90); // 100 fare - 10% commission
    assert.equal(balance.available, 0);
  });

  test('with payout_hold_days set to 0, the earning lands directly in available (caught a real bug where the balance row was never created on this path)', async () => {
    const { setSetting } = await import('../src/governance/platformSettings.js');
    setSetting('payout_hold_days', '0');
    try {
      const { driverId, journeyId } = await freshDriver();
      const { paymentId } = await bookAndPayWallet(journeyId);
      Settlement.finalizePayment(paymentId, 'sweep');

      const [balance] = Payouts.getPayoutBalances(driverId);
      assert.ok(balance, 'the payout balance row must exist even with no hold configured');
      assert.equal(balance.available, 90);
      assert.equal(balance.pending, 0);
    } finally {
      setSetting('payout_hold_days', '14');
    }
  });

  test('the maturity sweep moves a matured earning from pending into available, and is idempotent', async () => {
    const { driverId, journeyId } = await freshDriver();
    const { paymentId } = await bookAndPayWallet(journeyId);
    Settlement.finalizePayment(paymentId, 'sweep');

    // Force the hold to have already elapsed, same technique the
    // settlement-window tests use for confirmation_deadline.
    db.prepare(`UPDATE driver_payout_entries SET available_at = datetime('now', '-1 minute') WHERE payment_id = ? AND entry_type = 'earning_credit'`).run(paymentId);

    const matured = Payouts.sweepMaturedEarnings();
    assert.ok(matured >= 1);

    const second = Payouts.sweepMaturedEarnings();
    assert.equal(second, 0, 'an already-matured entry must not be swept twice');

    const [balance] = Payouts.getPayoutBalances(driverId);
    assert.equal(balance.available, 90);
    assert.equal(balance.pending, 0);
  });

  test('a dispute resolved as refunded after the earning already matured claws it back', async () => {
    const { driverId, journeyId } = await freshDriver();
    const { bookingId } = await settleAndMature(journeyId);

    const before = Payouts.getPayoutBalances(driverId).find((b) => b.currency === 'KES');
    assert.equal(before.available, 90);

    const disputeRes = await request(app)
      .post('/api/disputes')
      .set('Authorization', `Bearer ${riderToken}`)
      .send({ bookingId, category: 'fare_dispute', description: 'never arrived' });
    const resolveRes = await request(app)
      .post(`/api/disputes/${disputeRes.body.dispute.id}/resolve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ resolution: 'resolved_refunded' });
    assert.equal(resolveRes.status, 200);

    const after = Payouts.getPayoutBalances(driverId).find((b) => b.currency === 'KES');
    assert.equal(after.available, 0, 'the earning must be clawed back, not left as a stale credit');

    // And the rider gets their Wallet money back instantly, no provider call.
    const { getWalletBalance } = await import('../src/driverBalance/repository.js');
    assert.equal(getWalletBalance(riderId, 'KES'), 100);

    // Same driver, a second ride: this time only half the fare is disputed
    // and refunded — the clawback must take back only that same half of
    // the earning, never the whole thing.
    const second = await settleAndMature(journeyId);
    const partialDisputeRes = await request(app)
      .post('/api/disputes')
      .set('Authorization', `Bearer ${riderToken}`)
      .send({ bookingId: second.bookingId, category: 'fare_dispute', description: 'half the ride was wasted', disputedAmount: 50 });
    const partialResolveRes = await request(app)
      .post(`/api/disputes/${partialDisputeRes.body.dispute.id}/resolve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ resolution: 'resolved_refunded' });
    assert.equal(partialResolveRes.status, 200);

    const afterPartial = Payouts.getPayoutBalances(driverId).find((b) => b.currency === 'KES');
    assert.equal(afterPartial.available, 45, 'a half-fare refund must claw back only half the earning, not all of it');
  });

  test('two withdrawal requests for the same funds: only one can clear the available balance', async () => {
    const { driverId, journeyId } = await freshDriver();
    await settleAndMature(journeyId);
    db.prepare(`UPDATE profiles SET driver_verification_status = 'verified' WHERE user_id = ?`).run(driverId);

    const [first, second] = await Promise.all([
      Promise.resolve().then(() => Payouts.requestWithdrawal({ userId: driverId, amount: 90, currency: 'KES', method: 'mpesa', destination: '0712345678' })),
      Promise.resolve().then(() => Payouts.requestWithdrawal({ userId: driverId, amount: 90, currency: 'KES', method: 'mpesa', destination: '0712345678' })),
    ]);
    const outcomes = [first, second];
    const succeeded = outcomes.filter(Boolean);
    const rejected = outcomes.filter((o) => o === null);
    assert.equal(succeeded.length, 1, 'exactly one of the two concurrent requests for the full balance must win');
    assert.equal(rejected.length, 1);

    const balance = Payouts.getPayoutBalances(driverId).find((b) => b.currency === 'KES');
    assert.equal(balance.available, 0);
    assert.equal(balance.reserved, 90);
  });

  test('withdrawal requests are blocked until the driver is KYC-verified', async () => {
    const { driverToken } = await freshDriver(); // unverified by default

    const res = await request(app)
      .post('/api/driver-payouts')
      .set('Authorization', `Bearer ${driverToken}`)
      .send({ amount: 10, currency: 'KES', method: 'mpesa', destination: '0712345678' });
    assert.equal(res.status, 403);
    assert.match(res.body.error.message, /verified/i);
  });

  test('the mobile-money destination is never stored in plain text, and only an admin reveal (audited) can read it back', async () => {
    const { driverId, driverToken, journeyId } = await freshDriver();
    await settleAndMature(journeyId);
    db.prepare(`UPDATE profiles SET driver_verification_status = 'verified' WHERE user_id = ?`).run(driverId);

    const destination = '0798765432';
    const res = await request(app)
      .post('/api/driver-payouts')
      .set('Authorization', `Bearer ${driverToken}`)
      .send({ amount: 90, currency: 'KES', method: 'mpesa', destination });
    assert.equal(res.status, 201);
    assert.equal(res.body.payout.destinationLast4, '5432');
    assert.ok(!JSON.stringify(res.body).includes(destination), 'the raw number must never appear in an API response');

    const row = db.prepare('SELECT destination_encrypted FROM driver_payouts WHERE id = ?').get(res.body.payout.id);
    assert.ok(!row.destination_encrypted.includes(destination), 'the raw number must never be stored in plain text');

    const reveal = await request(app).get(`/api/admin/driver-payouts/${res.body.payout.id}/reveal`).set('Authorization', `Bearer ${adminToken}`);
    assert.equal(reveal.status, 200);
    assert.equal(reveal.body.destination, destination);

    const { listAuditEvents } = await import('../src/governance/auditLog.js');
    const events = listAuditEvents({ entityType: 'driver_payout', entityId: res.body.payout.id });
    assert.ok(events.some((e) => e.event_type === 'driver_payout.destination_revealed'));
  });

  test('admin marking a payout paid clears the reservation; rejecting releases it back to available', async () => {
    // One driver, two separate ride earnings — so this scenario (both a
    // paid and a rejected withdrawal) needs only one freshDriver() call,
    // not two; registerLimiter caps account creation per test run.
    const paid = await freshDriver();
    await settleAndMature(paid.journeyId);
    await settleAndMature(paid.journeyId);
    db.prepare(`UPDATE profiles SET driver_verification_status = 'verified' WHERE user_id = ?`).run(paid.driverId);

    const requestRes = await request(app)
      .post('/api/driver-payouts')
      .set('Authorization', `Bearer ${paid.driverToken}`)
      .send({ amount: 90, currency: 'KES', method: 'mpesa', destination: '0711111111' });
    const payoutId = requestRes.body.payout.id;

    const payRes = await request(app).post(`/api/admin/driver-payouts/${payoutId}/pay`).set('Authorization', `Bearer ${adminToken}`).send({});
    assert.equal(payRes.status, 200);
    assert.equal(payRes.body.payout.status, 'PAID');

    const balanceAfterPay = Payouts.getPayoutBalances(paid.driverId).find((b) => b.currency === 'KES');
    assert.equal(balanceAfterPay.reserved, 0);
    assert.equal(balanceAfterPay.available, 90, 'the second ride\'s earning must be untouched by the first withdrawal');

    const paidRow = db.prepare('SELECT resolved_by FROM driver_payouts WHERE id = ?').get(payoutId);
    assert.equal(paidRow.resolved_by, adminId, "resolvedBy must be the admin's real account id, never a free-text name");

    // The same driver's second withdrawal (from the second ride's earning)
    // gets rejected — the funds must come back to available.
    const reqRes = await request(app)
      .post('/api/driver-payouts')
      .set('Authorization', `Bearer ${paid.driverToken}`)
      .send({ amount: 90, currency: 'KES', method: 'mpesa', destination: '0722222222' });
    const rejectRes = await request(app)
      .post(`/api/admin/driver-payouts/${reqRes.body.payout.id}/reject`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ note: 'wrong number on file' });
    assert.equal(rejectRes.status, 200);
    assert.equal(rejectRes.body.payout.status, 'REJECTED');
    const balanceAfterReject = Payouts.getPayoutBalances(paid.driverId).find((b) => b.currency === 'KES');
    assert.equal(balanceAfterReject.reserved, 0);
    assert.equal(balanceAfterReject.available, 90, 'a rejected withdrawal must release the funds back to available');
  });
});
