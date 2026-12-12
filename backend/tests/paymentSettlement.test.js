import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { buildTestApp } from './helpers/testApp.js';

// Confirm-or-auto-settle window on a captured payment (see
// src/payments/settlement.js) — the escrow/pending-balance pattern
// marketplaces like Vinted use, applied to the one thing Genesis actually
// holds back: the driver's commission debit, not the fare itself.
describe('Payment settlement (confirm-or-auto-settle window)', () => {
  let app;
  let cleanup;
  let driverToken;
  let riderToken;
  let strangerToken;
  let adminToken;
  let journeyId;
  let Settlement;
  let db;

  before(async () => {
    process.env.PLATFORM_COMMISSION_PCT = '10';
    ({ app, cleanup } = await buildTestApp());

    const { setSetting } = await import('../src/governance/platformSettings.js');
    setSetting('driver_grace_free_rides', '0');
    setSetting('driver_grace_days', '0');
    setSetting('payment_confirmation_window_days', '2');

    Settlement = await import('../src/payments/settlement.js');
    ({ db } = await import('../src/db/connection.js'));

    const driver = await request(app).post('/api/users/register').send({
      email: 'settle-driver@example.com',
      password: 'supersecret1',
      fullName: 'Settle Driver',
      acceptedTerms: true,
    });
    driverToken = driver.body.token;

    const rider = await request(app).post('/api/users/register').send({
      email: 'settle-rider@example.com',
      password: 'supersecret1',
      fullName: 'Settle Rider',
      acceptedTerms: true,
    });
    riderToken = rider.body.token;

    const stranger = await request(app).post('/api/users/register').send({
      email: 'settle-stranger@example.com',
      password: 'supersecret1',
      fullName: 'Settle Stranger',
      acceptedTerms: true,
    });
    strangerToken = stranger.body.token;

    const admin = await request(app).post('/api/users/register').send({
      email: 'settle-admin@example.com',
      password: 'supersecret1',
      fullName: 'Settle Admin',
      acceptedTerms: true,
    });
    db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(admin.body.user.id);
    const relog = await request(app).post('/api/users/login').send({ email: 'settle-admin@example.com', password: 'supersecret1' });
    adminToken = relog.body.token;

    const journeyRes = await request(app)
      .post('/api/journeys')
      .set('Authorization', `Bearer ${driverToken}`)
      .send({
        type: 'offer',
        origin: { label: 'A', lat: 0, lng: 0 },
        destination: { label: 'B', lat: 1, lng: 1 },
        departureTime: new Date(Date.now() + 3600_000).toISOString(),
        seats: 10,
        pricePerSeat: 100,
        currency: 'KES',
      });
    journeyId = journeyRes.body.journey.id;
  });

  after(() => cleanup());

  // Books, pays cash, and returns both the raw payment id (for direct
  // settlement-module assertions) and the bookingId — does NOT drive the
  // booking to COMPLETED, since several tests below need it left earlier
  // in its lifecycle on purpose.
  async function bookAndPayCash() {
    const bookingRes = await request(app).post('/api/bookings').set('Authorization', `Bearer ${riderToken}`).send({ journeyId, seats: 1 });
    const bookingId = bookingRes.body.booking.id;
    const payRes = await request(app).post('/api/payments').set('Authorization', `Bearer ${riderToken}`).send({ bookingId, method: 'cash' });
    return { bookingId, payment: payRes.body.payment };
  }

  async function driveToCompleted(bookingId) {
    await request(app).post(`/api/bookings/${bookingId}/request`).set('Authorization', `Bearer ${riderToken}`);
    await request(app).post(`/api/bookings/${bookingId}/confirm`).set('Authorization', `Bearer ${driverToken}`);
    await request(app).post(`/api/bookings/${bookingId}/start`).set('Authorization', `Bearer ${riderToken}`);
    await request(app).post(`/api/bookings/${bookingId}/complete`).set('Authorization', `Bearer ${riderToken}`);
  }

  function balanceOf(response) {
    const kes = response.body.balances.find((b) => b.currency === 'KES');
    return kes ? kes.balance : 0;
  }

  test('a captured cash payment starts pending — no commission debit yet', async () => {
    const { payment } = await bookAndPayCash();
    assert.equal(payment.status, 'CAPTURED');
    assert.equal(payment.settlementStatus, 'pending');
    assert.ok(payment.confirmationDeadline);
    assert.equal(payment.settledAt, null);

    const me = await request(app).get('/api/driver-balance/me').set('Authorization', `Bearer ${driverToken}`);
    assert.equal(balanceOf(me), 0, 'no debit until settlement');
  });

  test('confirm-completion is refused before the ride is actually COMPLETED', async () => {
    const { bookingId } = await bookAndPayCash();
    const res = await request(app).post(`/api/bookings/${bookingId}/confirm-completion`).set('Authorization', `Bearer ${riderToken}`);
    assert.equal(res.status, 400);
  });

  test('only the passenger can confirm completion', async () => {
    const { bookingId } = await bookAndPayCash();
    await driveToCompleted(bookingId);
    const res = await request(app).post(`/api/bookings/${bookingId}/confirm-completion`).set('Authorization', `Bearer ${driverToken}`);
    assert.equal(res.status, 403);
  });

  test('the passenger confirming settles the payment and debits the commission', async () => {
    const before = await request(app).get('/api/driver-balance/me').set('Authorization', `Bearer ${driverToken}`);
    const startBalance = balanceOf(before);

    const { bookingId } = await bookAndPayCash();
    await driveToCompleted(bookingId);
    const res = await request(app).post(`/api/bookings/${bookingId}/confirm-completion`).set('Authorization', `Bearer ${riderToken}`);
    assert.equal(res.status, 200);
    assert.equal(res.body.paymentsSettled, 1);

    const after = await request(app).get('/api/driver-balance/me').set('Authorization', `Bearer ${driverToken}`);
    assert.equal(balanceOf(after), startBalance - 10);
  });

  test('confirming twice only debits once', async () => {
    const before = await request(app).get('/api/driver-balance/me').set('Authorization', `Bearer ${driverToken}`);
    const startBalance = balanceOf(before);

    const { bookingId } = await bookAndPayCash();
    await driveToCompleted(bookingId);
    await request(app).post(`/api/bookings/${bookingId}/confirm-completion`).set('Authorization', `Bearer ${riderToken}`);
    const second = await request(app).post(`/api/bookings/${bookingId}/confirm-completion`).set('Authorization', `Bearer ${riderToken}`);
    assert.equal(second.body.paymentsSettled, 0, 'already settled — nothing left to settle');

    const after = await request(app).get('/api/driver-balance/me').set('Authorization', `Bearer ${driverToken}`);
    assert.equal(balanceOf(after), startBalance - 10, 'debited exactly once, not twice');
  });

  test('a filed dispute freezes settlement — the sweep will not auto-settle it', async () => {
    const before = await request(app).get('/api/driver-balance/me').set('Authorization', `Bearer ${driverToken}`);
    const startBalance = balanceOf(before);

    const { bookingId, payment } = await bookAndPayCash();
    await request(app)
      .post('/api/disputes')
      .set('Authorization', `Bearer ${riderToken}`)
      .send({ bookingId, category: 'no_show', description: 'Driver never showed up' });

    // Force the window to already be in the past, so the only thing
    // standing between this payment and the sweep settling it is the
    // open dispute.
    db.prepare("UPDATE payments SET confirmation_deadline = datetime('now', '-1 day') WHERE id = ?").run(payment.id);
    const settledCount = Settlement.sweepDuePayments();

    const stillPending = db.prepare('SELECT settlement_status FROM payments WHERE id = ?').get(payment.id);
    assert.equal(stillPending.settlement_status, 'disputed');
    assert.equal(settledCount, 0, "the sweep shouldn't have touched a disputed payment");

    const after = await request(app).get('/api/driver-balance/me').set('Authorization', `Bearer ${driverToken}`);
    assert.equal(balanceOf(after), startBalance, 'no debit while the dispute is open');
  });

  test('resolving a dispute as resolved_denied settles the payment right away', async () => {
    const before = await request(app).get('/api/driver-balance/me').set('Authorization', `Bearer ${driverToken}`);
    const startBalance = balanceOf(before);

    const { bookingId, payment } = await bookAndPayCash();
    const disputeRes = await request(app)
      .post('/api/disputes')
      .set('Authorization', `Bearer ${riderToken}`)
      .send({ bookingId, category: 'no_show', description: 'Never showed up' });

    const resolveRes = await request(app)
      .post(`/api/disputes/${disputeRes.body.dispute.id}/resolve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ resolution: 'resolved_denied', resolutionNote: 'Driver proved they showed up' });
    assert.equal(resolveRes.status, 200);

    const row = db.prepare('SELECT settlement_status FROM payments WHERE id = ?').get(payment.id);
    assert.equal(row.settlement_status, 'confirmed');

    const after = await request(app).get('/api/driver-balance/me').set('Authorization', `Bearer ${driverToken}`);
    assert.equal(balanceOf(after), startBalance - 10, 'the dispute failed, so the held-back commission is now debited');
  });

  test('resolving a dispute as resolved_refunded reverses the payment — the commission debit never happens', async () => {
    const before = await request(app).get('/api/driver-balance/me').set('Authorization', `Bearer ${driverToken}`);
    const startBalance = balanceOf(before);

    const { bookingId, payment } = await bookAndPayCash();
    const disputeRes = await request(app)
      .post('/api/disputes')
      .set('Authorization', `Bearer ${riderToken}`)
      .send({ bookingId, category: 'no_show', description: 'Never showed up' });

    await request(app)
      .post(`/api/disputes/${disputeRes.body.dispute.id}/resolve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ resolution: 'resolved_refunded', resolutionNote: 'Confirmed no-show' });

    const row = db.prepare('SELECT settlement_status FROM payments WHERE id = ?').get(payment.id);
    assert.equal(row.settlement_status, 'reversed');

    // Even if the sweep later runs over this row, a reversed payment is
    // neither 'pending' nor 'disputed' so finalizePayment's conditional
    // UPDATE can never pick it up again.
    Settlement.sweepDuePayments();
    const after = await request(app).get('/api/driver-balance/me').set('Authorization', `Bearer ${driverToken}`);
    assert.equal(balanceOf(after), startBalance, 'no commission was ever taken for a ride that did not happen');
  });

  test('the daily sweep auto-settles a payment whose window has elapsed with no action', async () => {
    const before = await request(app).get('/api/driver-balance/me').set('Authorization', `Bearer ${driverToken}`);
    const startBalance = balanceOf(before);

    const { payment } = await bookAndPayCash();
    db.prepare("UPDATE payments SET confirmation_deadline = datetime('now', '-1 minute') WHERE id = ?").run(payment.id);

    const settledCount = Settlement.sweepDuePayments();
    assert.ok(settledCount >= 1);

    const row = db.prepare('SELECT settlement_status, settled_at FROM payments WHERE id = ?').get(payment.id);
    assert.equal(row.settlement_status, 'confirmed');
    assert.ok(row.settled_at);

    const after = await request(app).get('/api/driver-balance/me').set('Authorization', `Bearer ${driverToken}`);
    assert.equal(balanceOf(after), startBalance - 10);
  });

  test('the sweep leaves a payment alone while its window has not elapsed yet', async () => {
    const before = await request(app).get('/api/driver-balance/me').set('Authorization', `Bearer ${driverToken}`);
    const startBalance = balanceOf(before);

    const { payment } = await bookAndPayCash(); // deadline is ~2 days out by default
    Settlement.sweepDuePayments();

    const row = db.prepare('SELECT settlement_status FROM payments WHERE id = ?').get(payment.id);
    assert.equal(row.settlement_status, 'pending');

    const after = await request(app).get('/api/driver-balance/me').set('Authorization', `Bearer ${driverToken}`);
    assert.equal(balanceOf(after), startBalance);
  });

  test('the confirmation deadline is stored in the same text format as CURRENT_TIMESTAMP, so same-day comparisons never read backwards', async () => {
    // confirmation_deadline must be directly, lexicographically comparable
    // to CURRENT_TIMESTAMP (used in the sweep's WHERE clause) — if it were
    // ISO-with-"T"-and-"Z" instead, a deadline landing later the same
    // calendar day as a sweep run would compare as "not due yet" no matter
    // how overdue it actually was, since "T" (0x54) always sorts after a
    // plain space (0x20) at that position in the string.
    const { payment } = await bookAndPayCash();
    const row = db.prepare('SELECT confirmation_deadline FROM payments WHERE id = ?').get(payment.id);
    const nowRow = db.prepare('SELECT CURRENT_TIMESTAMP as now').get();
    const SQLITE_DATETIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
    assert.match(row.confirmation_deadline, SQLITE_DATETIME);
    assert.match(nowRow.now, SQLITE_DATETIME);
  });

  test('resolving a dispute as resolved_refunded after the payment already auto-settled credits the commission back', async () => {
    const before = await request(app).get('/api/driver-balance/me').set('Authorization', `Bearer ${driverToken}`);
    const startBalance = balanceOf(before);

    const { bookingId, payment } = await bookAndPayCash();
    // Force it overdue and let the sweep settle (debit) it — before any
    // dispute exists, exactly like a ride nobody ever disputed in time.
    db.prepare("UPDATE payments SET confirmation_deadline = datetime('now', '-1 minute') WHERE id = ?").run(payment.id);
    Settlement.sweepDuePayments();

    const afterSweep = await request(app).get('/api/driver-balance/me').set('Authorization', `Bearer ${driverToken}`);
    assert.equal(balanceOf(afterSweep), startBalance - 10, 'sanity check: the sweep really did debit it first');

    // Only now, after it's already settled, does the rider file a dispute.
    const disputeRes = await request(app)
      .post('/api/disputes')
      .set('Authorization', `Bearer ${riderToken}`)
      .send({ bookingId, category: 'no_show', description: 'Filed late, but the driver really never showed up' });

    await request(app)
      .post(`/api/disputes/${disputeRes.body.dispute.id}/resolve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ resolution: 'resolved_refunded', resolutionNote: 'Confirmed after the fact' });

    const row = db.prepare('SELECT settlement_status FROM payments WHERE id = ?').get(payment.id);
    assert.equal(row.settlement_status, 'reversed');

    const after = await request(app).get('/api/driver-balance/me').set('Authorization', `Bearer ${driverToken}`);
    assert.equal(balanceOf(after), startBalance, 'the earlier debit was credited back, not left stale');
    assert.ok(after.body.entries.some((e) => e.entryType === 'commission_reversal' && e.amount === 10));
  });

  test('a stranger with no access to the booking cannot confirm its completion', async () => {
    const { bookingId } = await bookAndPayCash();
    await driveToCompleted(bookingId);
    const res = await request(app).post(`/api/bookings/${bookingId}/confirm-completion`).set('Authorization', `Bearer ${strangerToken}`);
    assert.equal(res.status, 403);
  });
});
