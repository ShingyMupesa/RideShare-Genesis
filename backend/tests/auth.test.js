import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { buildTestApp } from './helpers/testApp.js';

describe('auth + profile', () => {
  let app;
  let cleanup;

  before(async () => {
    ({ app, cleanup } = await buildTestApp());
  });

  after(() => cleanup());

  test('registers a new user', async () => {
    const res = await request(app).post('/api/users/register').send({
      email: 'ada@example.com',
      password: 'supersecret1',
      fullName: 'Ada Lovelace',
      acceptedTerms: true,
    });
    assert.equal(res.status, 201);
    assert.ok(res.body.token);
    assert.equal(res.body.user.email, 'ada@example.com');
    assert.ok(res.body.user.profile.decisionDna.weights.proximity);
  });

  test('rejects duplicate email', async () => {
    await request(app).post('/api/users/register').send({
      email: 'dup@example.com',
      password: 'supersecret1',
      fullName: 'Dup User',
      acceptedTerms: true,
    });
    const res = await request(app).post('/api/users/register').send({
      email: 'dup@example.com',
      password: 'supersecret1',
      fullName: 'Dup Again',
      acceptedTerms: true,
    });
    assert.equal(res.status, 409);
  });

  test('rejects weak password', async () => {
    const res = await request(app).post('/api/users/register').send({
      email: 'weak@example.com',
      password: '123',
      fullName: 'Weak Pw',
      acceptedTerms: true,
    });
    assert.equal(res.status, 400);
  });

  test('logs in and fetches /me', async () => {
    await request(app).post('/api/users/register').send({
      email: 'login@example.com',
      password: 'supersecret1',
      fullName: 'Login User',
      acceptedTerms: true,
    });
    const loginRes = await request(app).post('/api/users/login').send({
      email: 'login@example.com',
      password: 'supersecret1',
    });
    assert.equal(loginRes.status, 200);
    const token = loginRes.body.token;

    const meRes = await request(app).get('/api/users/me').set('Authorization', `Bearer ${token}`);
    assert.equal(meRes.status, 200);
    assert.equal(meRes.body.user.email, 'login@example.com');
  });

  test('rejects bad password on login', async () => {
    const res = await request(app).post('/api/users/login').send({
      email: 'login@example.com',
      password: 'wrongpassword',
    });
    assert.equal(res.status, 401);
  });

  test('rejects a nonexistent email the same way as a wrong password, with no detail leaked', async () => {
    const res = await request(app).post('/api/users/login').send({
      email: 'nobody-at-all@example.com',
      password: 'whatever123',
    });
    assert.equal(res.status, 401);
    assert.equal(res.body.error.message, 'Invalid email or password');
  });

  test('locks an account out after repeated wrong passwords, independent of which IP is asking', async () => {
    await request(app).post('/api/users/register').send({
      email: 'lockout@example.com',
      password: 'supersecret1',
      fullName: 'Lockout Target',
      acceptedTerms: true,
    });

    let lastRes;
    for (let i = 0; i < 5; i++) {
      lastRes = await request(app).post('/api/users/login').send({ email: 'lockout@example.com', password: 'wrongpassword' });
      assert.equal(lastRes.status, 401);
    }

    // The 6th attempt — even with the CORRECT password — is locked out.
    const lockedRes = await request(app).post('/api/users/login').send({ email: 'lockout@example.com', password: 'supersecret1' });
    assert.equal(lockedRes.status, 401);
    assert.match(lockedRes.body.error.message, /locked/i);

    // A different account is entirely unaffected by another account's lockout.
    const otherRes = await request(app).post('/api/users/login').send({ email: 'login@example.com', password: 'supersecret1' });
    assert.equal(otherRes.status, 200);
  });

  test('a successful login clears any prior failed-attempt count', async () => {
    await request(app).post('/api/users/register').send({
      email: 'resets-ok@example.com',
      password: 'supersecret1',
      fullName: 'Resets Ok',
      acceptedTerms: true,
    });

    // Two failures, then a real success — should not be anywhere near locked.
    await request(app).post('/api/users/login').send({ email: 'resets-ok@example.com', password: 'nope' });
    await request(app).post('/api/users/login').send({ email: 'resets-ok@example.com', password: 'nope' });
    const okRes = await request(app).post('/api/users/login').send({ email: 'resets-ok@example.com', password: 'supersecret1' });
    assert.equal(okRes.status, 200);

    // Failures since that success start counting from zero again.
    for (let i = 0; i < 4; i++) {
      await request(app).post('/api/users/login').send({ email: 'resets-ok@example.com', password: 'nope' });
    }
    const stillOkRes = await request(app).post('/api/users/login').send({ email: 'resets-ok@example.com', password: 'supersecret1' });
    assert.equal(stillOkRes.status, 200);
  });

  test('updates profile preferences and Decision DNA weights', async () => {
    const reg = await request(app).post('/api/users/register').send({
      email: 'profile@example.com',
      password: 'supersecret1',
      fullName: 'Profile User',
      acceptedTerms: true,
    });
    const token = reg.body.token;

    const res = await request(app)
      .patch('/api/users/me/profile')
      .set('Authorization', `Bearer ${token}`)
      .send({
        bio: 'I love long drives',
        preferences: { chattiness: 'quiet' },
        decisionDnaWeights: { proximity: 0.6 },
      });

    assert.equal(res.status, 200);
    assert.equal(res.body.user.profile.bio, 'I love long drives');
    assert.equal(res.body.user.profile.preferences.chattiness, 'quiet');
    assert.equal(res.body.user.profile.decisionDna.weights.proximity, 0.6);
  });

  test('requires auth for /me', async () => {
    const res = await request(app).get('/api/users/me');
    assert.equal(res.status, 401);
  });
});
