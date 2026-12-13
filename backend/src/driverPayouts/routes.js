import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { asyncHandler, BadRequest, Forbidden, NotFound } from '../utils/errors.js';
import * as Payouts from './repository.js';
import * as DriverVerification from '../driverVerification/repository.js';
import { isPayoutEncryptionConfigured } from '../utils/cryptoBox.js';
import { recordAuditEvent } from '../governance/auditLog.js';

export const router = Router();

const METHODS = ['mpesa', 'bank'];

function assertAdmin(req) {
  if (req.user.role !== 'admin') throw Forbidden('Admin access required');
}

// Never includes destination_encrypted — the whole point of encrypting it
// is that it doesn't come back out through an ordinary API response, not
// even to its own owner. Only the last 4 digits anyone ever sees again.
function serializePayout(p) {
  return {
    id: p.id,
    amount: p.amount,
    currency: p.currency,
    method: p.method,
    destinationLast4: p.destination_last4,
    status: p.status,
    requestedAt: p.requested_at,
    resolvedAt: p.resolved_at,
    resolutionNote: p.resolution_note,
  };
}

function serializePayoutAdmin(p) {
  return { ...serializePayout(p), applicantName: p.applicant_name, applicantEmail: p.applicant_email, userId: p.user_id };
}

router.get(
  '/me',
  requireAuth,
  asyncHandler(async (req, res) => {
    const balances = Payouts.getPayoutBalances(req.user.id);
    const entries = Payouts.getRecentPayoutEntries(req.user.id, 20);
    const payouts = Payouts.listPayoutsForUser(req.user.id, 20);
    const verification = DriverVerification.getStatus(req.user.id);
    res.json({
      balances,
      verified: verification?.status === 'verified',
      payoutsEnabled: isPayoutEncryptionConfigured(),
      entries: entries.map((e) => ({
        id: e.id,
        currency: e.currency,
        amount: Number(e.amount),
        entryType: e.entry_type,
        note: e.note,
        createdAt: e.created_at,
      })),
      payouts: payouts.map(serializePayout),
    });
  })
);

// Withdrawal request — KYC-gated on the same driver-verification status
// used to badge offers as "Verified Driver" (see driverVerification/). A
// driver with no verified identity on file can earn into the payout
// ledger same as anyone else, but can't cash it out until that's cleared —
// closing the "nothing verifies identity documents before money leaves
// the platform" gap without needing a third-party ID-verification vendor
// wired up first.
router.post(
  '/',
  requireAuth,
  asyncHandler(async (req, res) => {
    if (!isPayoutEncryptionConfigured()) throw BadRequest('Payouts are not configured on this server yet');

    const verification = DriverVerification.getStatus(req.user.id);
    if (verification?.status !== 'verified') {
      throw Forbidden('Your driver identity must be verified before you can withdraw earnings. Submit your documents from the driver verification screen.');
    }

    const { amount, currency, method, destination } = req.body || {};
    const amountNum = Number(amount);
    if (!Number.isFinite(amountNum) || amountNum <= 0) throw BadRequest('amount must be a positive number');
    if (!currency || typeof currency !== 'string') throw BadRequest('currency is required');
    if (!METHODS.includes(method)) throw BadRequest(`method must be one of: ${METHODS.join(', ')}`);
    if (!destination || !String(destination).trim()) throw BadRequest('destination is required (mobile money number or bank account number)');

    const payout = Payouts.requestWithdrawal({
      userId: req.user.id,
      amount: amountNum,
      currency: currency.toUpperCase(),
      method,
      destination: String(destination).trim(),
    });
    if (!payout) throw BadRequest('Insufficient withdrawable balance (it may still be inside the hold period, or already reserved by another request)');

    res.status(201).json({ payout: serializePayout(payout) });
  })
);

// ---- Admin queue -----------------------------------------------------
// Mirrors driverBalance/routes.js's adminRouter split — mounted separately
// at /api/admin/driver-payouts so it's obviously the sensitive surface.

export const adminRouter = Router();

adminRouter.get(
  '/',
  requireAuth,
  asyncHandler(async (req, res) => {
    assertAdmin(req);
    res.json({ payouts: Payouts.listPendingPayouts().map(serializePayoutAdmin) });
  })
);

// The real mobile-money/bank number, decrypted — only when an admin is
// actually about to go send the money. Every call is audited by itself
// (not folded into /pay), so a number can be looked up and the payout
// resolved separately, and either action alone still leaves a trace.
adminRouter.get(
  '/:id/reveal',
  requireAuth,
  asyncHandler(async (req, res) => {
    assertAdmin(req);
    const payout = Payouts.getPayoutById(req.params.id);
    if (!payout) throw NotFound('Payout not found');
    const destination = Payouts.revealDestination(req.params.id);
    recordAuditEvent({
      actorId: req.user.id,
      eventType: 'driver_payout.destination_revealed',
      entityType: 'driver_payout',
      entityId: payout.id,
      metadata: { method: payout.method },
    });
    res.json({ destination, method: payout.method });
  })
);

adminRouter.post(
  '/:id/pay',
  requireAuth,
  asyncHandler(async (req, res) => {
    assertAdmin(req);
    const { note } = req.body || {};
    // resolvedBy is the real signed-in admin's own user id — never a
    // free-text name typed into a form — so a payout actually paid out can
    // always be traced back to a specific admin account.
    const payout = Payouts.markPayoutPaid(req.params.id, { resolvedBy: req.user.id, note });
    if (!payout) throw NotFound('Payout not found or already resolved');
    res.json({ payout: serializePayoutAdmin(payout) });
  })
);

adminRouter.post(
  '/:id/reject',
  requireAuth,
  asyncHandler(async (req, res) => {
    assertAdmin(req);
    const { note } = req.body || {};
    if (!note || !String(note).trim()) throw BadRequest('note is required when rejecting a payout');
    const payout = Payouts.rejectPayout(req.params.id, { resolvedBy: req.user.id, note: String(note).trim() });
    if (!payout) throw NotFound('Payout not found or already resolved');
    res.json({ payout: serializePayoutAdmin(payout) });
  })
);
