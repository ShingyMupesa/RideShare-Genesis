import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { buildTestApp } from './helpers/testApp.js';

describe('departed journeys are hidden from public lists', () => {
  let app;
  let cleanup;
  let driverToken;

  const offer = (label, departureTime) => ({
    type: 'offer',
    origin: { label, lat: -1.2921, lng: 36.8219 },
    destination: { label: 'JKIA', lat: -1.3192, lng: 36.9278 },
    departureTime,
    seats: 2,
    pricePerSeat: 500,
    currency: 'KES',
  });

  before(async () => {
    ({ app, cleanup } = await buildTestApp());
    const driver = await request(app).post('/api/users/register').send({
      email: 'past-driver@example.com',
      password: 'supersecret1',
      fullName: 'Paul Past',
      acceptedTerms: true,
    });
    driverToken = driver.body.token;

    for (const [label, offsetMs] of [
      ['Departed yesterday', -24 * 3600_000],
      ['Leaving soon', 3600_000],
      ['Left 30 min ago', -30 * 60_000],
    ]) {
      const res = await request(app)
        .post('/api/journeys')
        .set('Authorization', `Bearer ${driverToken}`)
        .send(offer(label, new Date(Date.now() + offsetMs).toISOString()));
      assert.equal(res.status, 201);
    }
  });

  after(() => cleanup());

  test('public active list drops journeys that departed beyond the grace window', async () => {
    const res = await request(app).get('/api/journeys?type=offer&status=active');
    assert.equal(res.status, 200);
    const labels = res.body.journeys.map((j) => j.origin.label);
    assert.ok(labels.includes('Leaving soon'));
    assert.ok(labels.includes('Left 30 min ago'), 'recent departures stay visible within the grace window');
    assert.ok(!labels.includes('Departed yesterday'));
  });

  test("the owner's own list still includes past journeys", async () => {
    const res = await request(app).get('/api/journeys?mine=true').set('Authorization', `Bearer ${driverToken}`);
    assert.equal(res.status, 200);
    const labels = res.body.journeys.map((j) => j.origin.label);
    assert.ok(labels.includes('Departed yesterday'));
  });

  test('isUpcoming handles the grace boundary and unparseable dates', async () => {
    // Imported here, not at module top level: a static top-level import of
    // journeys/repository.js transitively imports db/connection.js before
    // buildTestApp() above ever sets DATABASE_FILE — db/connection.js reads
    // that env var into a module-level const at first import, so the
    // premature import binds it to the real default
    // ./data/rideshare-genesis.sqlite instead of this file's throwaway tmp
    // path. That's silent on an empty repo checkout (register just
    // succeeds against an empty real file) and only surfaces as "past-driver@example.com
    // already exists" once that real file has accumulated a row from an
    // earlier run — this test was never actually isolated.
    const { isUpcoming, PAST_JOURNEY_GRACE_MS } = await import('../src/journeys/repository.js');
    const now = Date.now();
    assert.equal(isUpcoming({ departureTime: new Date(now - PAST_JOURNEY_GRACE_MS - 1000).toISOString() }, now), false);
    assert.equal(isUpcoming({ departureTime: new Date(now - PAST_JOURNEY_GRACE_MS + 1000).toISOString() }, now), true);
    assert.equal(isUpcoming({ departureTime: 'not-a-date' }, now), true);
  });
});
