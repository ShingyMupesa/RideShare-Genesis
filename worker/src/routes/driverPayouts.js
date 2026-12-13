import { Hono } from 'hono';
import { requireAuth } from '../lib/auth.js';
import { requireAdmin, requireRealAdmin } from '../lib/adminAuth.js';
import { BadRequest, Forbidden, NotFound } from '../lib/errors.js';
import { recordAuditEvent } from '../lib/audit.js';
import { isPayoutEncryptionConfigured } from '../lib/cryptoBox.js';
import * as DriverVerification from '../lib/driverVerification.js';
import * as Payouts from '../lib/driverPayouts.js';

export const driverPayouts = new Hono();
export const driverPayoutsAdmin = new Hono();

const METHODS = ['mpesa', 'bank'];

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

driverPayouts.get('/me', requireAuth, async (c) => {
  const db = c.env.DB;
  const user = c.get('user');
  const balances = await Payouts.getPayoutBalances(db, user.id);
  const entries = await Payouts.getRecentPayoutEntries(db, user.id, 20);
  const payouts = await Payouts.listPayoutsForUser(db, user.id, 20);
  await DriverVerification.ensureDriverVerificationSchema(db);
  const verification = await DriverVerification.getStatus(db, user.id);
  return c.json({
    balances,
    verified: verification?.status === 'verified',
    payoutsEnabled: isPayoutEncryptionConfigured(c.env),
    entries: entries.map((e) => ({ id: e.id, currency: e.currency, amount: Number(e.amount), entryType: e.entry_type, note: e.note, createdAt: e.created_at })),
    payouts: payouts.map(serializePayout),
  });
});

// Withdrawal request — KYC-gated on the same driver-verification status
// used to badge offers as "Verified Driver". See driverVerification.js's
// header comment and CLAUDE.md for why this closes "nothing verifies
// identity documents before money leaves the platform" without needing a
// third-party ID-verification vendor wired up first.
driverPayouts.post('/', requireAuth, async (c) => {
  const db = c.env.DB;
  const user = c.get('user');
  if (!isPayoutEncryptionConfigured(c.env)) throw BadRequest('Payouts are not configured on this server yet');

  await DriverVerification.ensureDriverVerificationSchema(db);
  const verification = await DriverVerification.getStatus(db, user.id);
  if (verification?.status !== 'verified') {
    throw Forbidden('Your driver identity must be verified before you can withdraw earnings. Submit your documents from the driver verification screen.');
  }

  const body = await c.req.json().catch(() => ({}));
  const amount = Number(body.amount);
  if (!Number.isFinite(amount) || amount <= 0) throw BadRequest('amount must be a positive number');
  if (!body.currency || typeof body.currency !== 'string') throw BadRequest('currency is required');
  if (!METHODS.includes(body.method)) throw BadRequest(`method must be one of: ${METHODS.join(', ')}`);
  if (!body.destination || !String(body.destination).trim()) throw BadRequest('destination is required (mobile money number or bank account number)');

  const payout = await Payouts.requestWithdrawal(db, c.env, {
    userId: user.id,
    amount,
    currency: body.currency.toUpperCase(),
    method: body.method,
    destination: String(body.destination).trim(),
  });
  if (!payout) throw BadRequest('Insufficient withdrawable balance (it may still be inside the hold period, or already reserved by another request)');

  return c.json({ payout: serializePayout(payout) }, 201);
});

// ---- Admin queue ---------------------------------------------------------
// Money actually leaving the platform — gated the same as the rest of the
// Admin Team finance area (see adminTeam.js's AREA_PREFIXES).

driverPayoutsAdmin.get('/', requireAdmin, async (c) => {
  const db = c.env.DB;
  return c.json({ payouts: (await Payouts.listPendingPayouts(db)).map(serializePayoutAdmin) });
});

// The real mobile-money/bank number, decrypted — only when an admin is
// actually about to go send the money. Audited on its own so a number
// lookup and a payout resolution each leave a trace even if done
// separately.
driverPayoutsAdmin.get('/:id/reveal', requireRealAdmin, async (c) => {
  const db = c.env.DB;
  const payout = await Payouts.getPayoutById(db, c.req.param('id'));
  if (!payout) throw NotFound('Payout not found');
  const destination = await Payouts.revealDestination(db, c.env, c.req.param('id'));
  await recordAuditEvent(db, {
    actorId: c.get('admin').userId,
    eventType: 'driver_payout.destination_revealed',
    entityType: 'driver_payout',
    entityId: payout.id,
    metadata: { method: payout.method },
  });
  return c.json({ destination, method: payout.method });
});

driverPayoutsAdmin.post('/:id/pay', requireRealAdmin, async (c) => {
  const db = c.env.DB;
  const body = await c.req.json().catch(() => ({}));
  // resolvedBy is the real signed-in admin's own user id — never a
  // free-text name — so a payout actually paid out can always be traced
  // back to a specific admin account.
  const payout = await Payouts.markPayoutPaid(db, c.req.param('id'), { resolvedBy: c.get('admin').userId, note: body.note });
  if (!payout) throw NotFound('Payout not found or already resolved');
  return c.json({ payout: serializePayoutAdmin(payout) });
});

driverPayoutsAdmin.post('/:id/reject', requireRealAdmin, async (c) => {
  const db = c.env.DB;
  const body = await c.req.json().catch(() => ({}));
  if (!body.note?.trim()) throw BadRequest('note is required when rejecting a payout');
  const payout = await Payouts.rejectPayout(db, c.req.param('id'), { resolvedBy: c.get('admin').userId, note: body.note.trim() });
  if (!payout) throw NotFound('Payout not found or already resolved');
  return c.json({ payout: serializePayoutAdmin(payout) });
});
