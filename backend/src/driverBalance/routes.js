import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { asyncHandler, BadRequest, Forbidden, NotFound } from '../utils/errors.js';
import { createPaymentIntent, retrievePaymentIntent } from '../payments/stripe.js';
import { initiateStkPush, queryStkPushStatus, parseCallbackMetadata } from '../payments/mpesa.js';
import { mpesaLimiter } from '../middleware/rateLimit.js';
import * as Balance from './repository.js';

export const router = Router();

// Mirrors worker/src/routes/driverBalance.js — see that file's header
// comment for the product rationale.

function mpesaConfigFromEnv() {
  return {
    consumerKey: process.env.MPESA_CONSUMER_KEY,
    consumerSecret: process.env.MPESA_CONSUMER_SECRET,
    shortcode: process.env.MPESA_SHORTCODE,
    passkey: process.env.MPESA_PASSKEY,
    environment: process.env.MPESA_ENV || 'sandbox',
  };
}
function mpesaEnabled() {
  const c = mpesaConfigFromEnv();
  return !!(c.consumerKey && c.consumerSecret && c.shortcode && c.passkey);
}
function callbackOrigin(req) {
  return process.env.MPESA_CALLBACK_BASE_URL || `${req.protocol}://${req.get('host')}`;
}

function validateTopupAmount(amount) {
  const n = Number(amount);
  if (!Number.isFinite(n) || n <= 0) throw BadRequest('amount must be a positive number');
  return n;
}

function serializeTopup(t) {
  return { id: t.id, method: t.method, amount: t.amount, currency: t.currency, status: t.status, createdAt: t.created_at };
}

function getOwnTopup(id, userId) {
  const topup = Balance.getTopupById(id);
  if (!topup) throw NotFound('Top-up not found');
  if (topup.user_id !== userId) throw Forbidden('You do not have access to this top-up');
  return topup;
}

// ---- Driver: my balance ----------------------------------------------------

router.get(
  '/me',
  requireAuth,
  asyncHandler(async (req, res) => {
    const balances = Balance.getBalances(req.user.id);
    const entries = Balance.getRecentEntries(req.user.id);
    const status = Balance.isDriverBlocked(req.user.id);
    const grace = Balance.getGraceStatus(req.user.id);
    res.json({
      balances: balances.map((b) => ({ currency: b.currency, balance: Number(b.balance) })),
      blocked: status.blocked,
      threshold: status.threshold,
      grace,
      entries: entries.map((e) => ({
        id: e.id,
        currency: e.currency,
        amount: Number(e.amount),
        entryType: e.entry_type,
        note: e.note,
        createdAt: e.created_at,
      })),
      checkout: { stripe: !!process.env.STRIPE_SECRET_KEY, mpesa: mpesaEnabled() },
    });
  })
);

// ---- Stripe top-up -----------------------------------------------------

router.post(
  '/checkout/stripe',
  requireAuth,
  asyncHandler(async (req, res) => {
    const secretKey = process.env.STRIPE_SECRET_KEY;
    if (!secretKey) throw BadRequest('Card payments are not configured on this server');
    const amount = validateTopupAmount(req.body?.amount);
    const currency = (req.body?.currency || 'KES').toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) throw BadRequest('currency must be a 3-letter code');

    const topupId = Balance.createTopup({ userId: req.user.id, method: 'card_stripe', amount, currency });
    let intent;
    try {
      intent = await createPaymentIntent({
        amount,
        currency,
        description: 'Genesis driver balance top-up',
        metadata: { balanceTopupId: topupId, userId: req.user.id },
        secretKey,
      });
    } catch (err) {
      Balance.setTopupStatus(topupId, 'FAILED', null);
      throw BadRequest(err.message || 'Could not start the card payment');
    }
    Balance.setTopupStatus(topupId, 'PENDING', intent.id);
    res.status(201).json({ topupId, clientSecret: intent.client_secret });
  })
);

router.post(
  '/checkout/stripe/:id/confirm',
  requireAuth,
  asyncHandler(async (req, res) => {
    const secretKey = process.env.STRIPE_SECRET_KEY;
    if (!secretKey) throw BadRequest('Card payments are not configured on this server');
    const topup = getOwnTopup(req.params.id, req.user.id);
    if (!topup.reference) throw BadRequest('This top-up was never started with Stripe');

    const intent = await retrievePaymentIntent(topup.reference, { secretKey });
    if (intent.status === 'succeeded' && topup.status === 'PENDING') {
      Balance.activateTopup(topup, { provider: 'stripe' });
    } else if (['canceled', 'requires_payment_method'].includes(intent.status) && topup.status === 'PENDING') {
      Balance.setTopupStatus(topup.id, 'FAILED', null);
    }
    const updated = Balance.getTopupById(topup.id);
    res.json({ topup: serializeTopup(updated), stripeStatus: intent.status });
  })
);

// ---- M-Pesa top-up -------------------------------------------------------

router.post(
  '/checkout/mpesa',
  requireAuth,
  mpesaLimiter,
  asyncHandler(async (req, res) => {
    if (!mpesaEnabled()) throw BadRequest('M-Pesa is not configured on this server');
    const { phone } = req.body || {};
    if (!phone) throw BadRequest('phone is required');
    const amount = validateTopupAmount(req.body?.amount);

    const topupId = Balance.createTopup({ userId: req.user.id, method: 'mpesa', amount, currency: 'KES' });
    let stk;
    try {
      stk = await initiateStkPush({
        phone,
        amount,
        accountReference: 'GenesisBalance',
        transactionDesc: 'Genesis driver balance top-up',
        callbackUrl: `${callbackOrigin(req)}/api/driver-balance/mpesa/callback?topupId=${topupId}`,
        config: mpesaConfigFromEnv(),
      });
    } catch (err) {
      Balance.setTopupStatus(topupId, 'FAILED', null);
      throw BadRequest(err.message || 'Could not start the M-Pesa payment');
    }
    Balance.setTopupStatus(topupId, 'PENDING', stk.checkoutRequestId);
    res.status(201).json({ topupId, customerMessage: stk.customerMessage });
  })
);

// Public — Safaricom calls this with no auth.
router.post(
  '/mpesa/callback',
  asyncHandler(async (req, res) => {
    const ack = () => res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
    const topupId = req.query.topupId;
    const cb = req.body?.Body?.stkCallback;
    if (!topupId || !cb) return ack();
    const topup = Balance.getTopupById(topupId);
    if (!topup || topup.reference !== cb.CheckoutRequestID || topup.status !== 'PENDING') return ack();
    if (cb.ResultCode === 0) {
      Balance.activateTopup(topup, { provider: 'mpesa', ...parseCallbackMetadata(cb.CallbackMetadata?.Item) });
    } else {
      Balance.setTopupStatus(topup.id, 'FAILED', null);
    }
    return ack();
  })
);

router.get(
  '/checkout/mpesa/:id/status',
  requireAuth,
  asyncHandler(async (req, res) => {
    let topup = getOwnTopup(req.params.id, req.user.id);
    if (topup.status === 'PENDING' && topup.reference && mpesaEnabled()) {
      const result = await queryStkPushStatus({ checkoutRequestId: topup.reference, config: mpesaConfigFromEnv() });
      if (!result.pending) {
        if (result.success) Balance.activateTopup(topup, { provider: 'mpesa' });
        else Balance.setTopupStatus(topup.id, 'FAILED', null);
        topup = Balance.getTopupById(topup.id);
      }
    }
    res.json({ topup: serializeTopup(topup) });
  })
);

// ---- Admin: visibility + manual adjustment --------------------------------

export const adminRouter = Router();

function assertAdmin(req) {
  if (req.user.role !== 'admin') throw Forbidden('Admin access required');
}

adminRouter.get(
  '/',
  requireAuth,
  asyncHandler(async (req, res) => {
    assertAdmin(req);
    const balances = Balance.listAllBalances().map((r) => ({ ...r, balance: Number(r.balance) }));
    res.json({ balances });
  })
);

adminRouter.post(
  '/:userId/adjust',
  requireAuth,
  asyncHandler(async (req, res) => {
    assertAdmin(req);
    const { userId } = req.params;
    const amount = Number(req.body?.amount);
    if (!Number.isFinite(amount) || amount === 0) throw BadRequest('amount must be a non-zero number');
    const currency = (req.body?.currency || 'KES').toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) throw BadRequest('currency must be a 3-letter code');
    const balance = Balance.adminAdjust({ userId, currency, amount, note: req.body?.note });
    res.json({ userId, currency, balance });
  })
);
