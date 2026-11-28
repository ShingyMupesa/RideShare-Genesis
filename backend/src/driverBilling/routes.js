import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { asyncHandler, BadRequest, Forbidden, NotFound } from '../utils/errors.js';
import { createPaymentIntent, retrievePaymentIntent } from '../payments/stripe.js';
import { initiateStkPush, queryStkPushStatus, parseCallbackMetadata } from '../payments/mpesa.js';
import { mpesaLimiter } from '../middleware/rateLimit.js';
import { db } from '../db/connection.js';
import * as Billing from './repository.js';

export const router = Router();

// Mirrors worker/src/routes/driverBilling.js — see that file's header
// comment for the product rationale (self-serve, paid, provider-verified
// subscriptions; nothing auto-renews).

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

function requireActivePlan(planId) {
  if (!planId) throw BadRequest('planId is required');
  const plan = Billing.getActivePlan(planId);
  if (!plan) throw NotFound('Plan not found or no longer offered');
  if (!(plan.price_amount > 0)) throw BadRequest('This plan has no price to pay');
  return plan;
}

function serializePayment(p) {
  return { id: p.id, planId: p.plan_id, method: p.method, amount: p.amount, currency: p.currency, status: p.status, createdAt: p.created_at };
}

function getOwnPayment(id, userId) {
  const payment = Billing.getSubscriptionPaymentById(id);
  if (!payment) throw NotFound('Subscription payment not found');
  if (payment.user_id !== userId) throw Forbidden('You do not have access to this payment');
  return payment;
}

// ---- Public: plans + which checkout methods are live -----------------------

router.get(
  '/plans',
  asyncHandler(async (req, res) => {
    const plans = Billing.listActivePaidPlans();
    res.json({
      platformCommissionPct: Number(process.env.PLATFORM_COMMISSION_PCT ?? 0),
      checkout: { stripe: !!process.env.STRIPE_SECRET_KEY, mpesa: mpesaEnabled() },
      plans: plans.map((r) => ({
        id: r.id,
        name: r.name,
        description: r.description,
        priceAmount: r.price_amount,
        currency: r.currency,
        billingPeriod: r.billing_period,
        commissionRatePct: r.commission_rate_pct,
        perks: (() => {
          try {
            return JSON.parse(r.perks_json || '[]');
          } catch {
            return [];
          }
        })(),
      })),
    });
  })
);

// ---- Driver: my subscription ------------------------------------------------

router.get(
  '/me',
  requireAuth,
  asyncHandler(async (req, res) => {
    const sub = Billing.getCurrentSubscription(req.user.id);
    const payments = Billing.listSubscriptionPaymentsForUser(req.user.id);
    res.json({
      subscription: sub
        ? { id: sub.id, planId: sub.plan_id, planName: sub.plan_name, commissionRatePct: sub.commission_rate_pct, startedAt: sub.started_at, endsAt: sub.ended_at }
        : null,
      payments: payments.map(serializePayment),
    });
  })
);

// ---- Stripe checkout ---------------------------------------------------------

router.post(
  '/checkout/stripe',
  requireAuth,
  asyncHandler(async (req, res) => {
    const secretKey = process.env.STRIPE_SECRET_KEY;
    if (!secretKey) throw BadRequest('Card payments are not configured on this server');
    const plan = requireActivePlan(req.body?.planId);

    const paymentId = Billing.createSubscriptionPayment({ userId: req.user.id, plan, method: 'card_stripe' });
    let intent;
    try {
      intent = await createPaymentIntent({
        amount: plan.price_amount,
        currency: plan.currency,
        description: `Genesis ${plan.name}`,
        metadata: { subscriptionPaymentId: paymentId, planId: plan.id, userId: req.user.id },
        secretKey,
      });
    } catch (err) {
      Billing.setPaymentStatus(paymentId, 'FAILED', null);
      throw BadRequest(err.message || 'Could not start the card payment');
    }
    Billing.setPaymentStatus(paymentId, 'PENDING', intent.id);
    res.status(201).json({ paymentId, clientSecret: intent.client_secret });
  })
);

router.post(
  '/checkout/stripe/:id/confirm',
  requireAuth,
  asyncHandler(async (req, res) => {
    const secretKey = process.env.STRIPE_SECRET_KEY;
    if (!secretKey) throw BadRequest('Card payments are not configured on this server');
    const payment = getOwnPayment(req.params.id, req.user.id);
    if (!payment.reference) throw BadRequest('This payment was never started with Stripe');

    const intent = await retrievePaymentIntent(payment.reference, { secretKey });
    if (intent.status === 'succeeded' && payment.status === 'PENDING') {
      Billing.activateFromPayment(payment, { provider: 'stripe' });
    } else if (['canceled', 'requires_payment_method'].includes(intent.status) && payment.status === 'PENDING') {
      Billing.setPaymentStatus(payment.id, 'FAILED', null);
    }
    const updated = Billing.getSubscriptionPaymentById(payment.id);
    res.json({ payment: serializePayment(updated), stripeStatus: intent.status });
  })
);

// ---- M-Pesa checkout ---------------------------------------------------------

router.post(
  '/checkout/mpesa',
  requireAuth,
  mpesaLimiter,
  asyncHandler(async (req, res) => {
    if (!mpesaEnabled()) throw BadRequest('M-Pesa is not configured on this server');
    const { phone } = req.body || {};
    if (!phone) throw BadRequest('phone is required');
    const plan = requireActivePlan(req.body?.planId);
    if (plan.currency !== 'KES') throw BadRequest('M-Pesa only supports plans priced in KES');

    const paymentId = Billing.createSubscriptionPayment({ userId: req.user.id, plan, method: 'mpesa' });
    let stk;
    try {
      stk = await initiateStkPush({
        phone,
        amount: plan.price_amount,
        accountReference: 'GenesisPro',
        transactionDesc: 'Genesis Pro',
        callbackUrl: `${callbackOrigin(req)}/api/pro/mpesa/callback?paymentId=${paymentId}`,
        config: mpesaConfigFromEnv(),
      });
    } catch (err) {
      Billing.setPaymentStatus(paymentId, 'FAILED', null);
      throw BadRequest(err.message || 'Could not start the M-Pesa payment');
    }
    Billing.setPaymentStatus(paymentId, 'PENDING', stk.checkoutRequestId);
    res.status(201).json({ paymentId, customerMessage: stk.customerMessage });
  })
);

// Public — Safaricom calls this with no auth.
router.post(
  '/mpesa/callback',
  asyncHandler(async (req, res) => {
    const ack = () => res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
    const paymentId = req.query.paymentId;
    const cb = req.body?.Body?.stkCallback;
    if (!paymentId || !cb) return ack();
    const payment = Billing.getSubscriptionPaymentById(paymentId);
    if (!payment || payment.reference !== cb.CheckoutRequestID || payment.status !== 'PENDING') return ack();
    if (cb.ResultCode === 0) {
      Billing.activateFromPayment(payment, { provider: 'mpesa', ...parseCallbackMetadata(cb.CallbackMetadata?.Item) });
    } else {
      Billing.setPaymentStatus(payment.id, 'FAILED', null);
    }
    return ack();
  })
);

router.get(
  '/checkout/mpesa/:id/status',
  requireAuth,
  asyncHandler(async (req, res) => {
    let payment = getOwnPayment(req.params.id, req.user.id);
    if (payment.status === 'PENDING' && payment.reference && mpesaEnabled()) {
      const result = await queryStkPushStatus({ checkoutRequestId: payment.reference, config: mpesaConfigFromEnv() });
      if (!result.pending) {
        if (result.success) Billing.activateFromPayment(payment, { provider: 'mpesa' });
        else Billing.setPaymentStatus(payment.id, 'FAILED', null);
        payment = Billing.getSubscriptionPaymentById(payment.id);
      }
    }
    res.json({ payment: serializePayment(payment) });
  })
);

// ---- Admin: revenue summary --------------------------------------------------

export const revenueRouter = Router();
revenueRouter.get(
  '/',
  requireAuth,
  asyncHandler(async (req, res) => {
    if (req.user.role !== 'admin') throw Forbidden('Admin access required');
    const subscriptions = Billing.subscriptionRevenue();
    let commission = [];
    try {
      commission = db
        .prepare(
          `SELECT currency, COUNT(*) AS payments, SUM(amount) AS gross, SUM(commission_amount) AS total,
                  SUM(CASE WHEN created_at > datetime('now', '-30 days') THEN commission_amount ELSE 0 END) AS last30
           FROM payments WHERE status = 'CAPTURED' GROUP BY currency`
        )
        .all();
    } catch {
      commission = [];
    }
    res.json({ subscriptions, commission, activeSubscribers: Billing.activeSubscriberCount() });
  })
);
