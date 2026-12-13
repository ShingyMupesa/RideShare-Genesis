import { Hono } from 'hono';
import { requireAuth, optionalAuth } from '../lib/auth.js';
import { requireAdmin, requireRealAdmin } from '../lib/adminAuth.js';
import { BadRequest, Conflict, Forbidden, NotFound } from '../lib/errors.js';
import { recordAuditEvent } from '../lib/audit.js';
import { resolveAdminPrincipal, canAccess } from '../lib/adminTeam.js';
import { grantReferralReward } from '../lib/referrals.js';
import { notifyOwner, ownerEmailHtml, appOrigin } from '../lib/ownerNotify.js';
import { notifyUser } from '../lib/notify.js';
import { storePhoto, readPhoto } from '../lib/driverDocs.js';
import * as DriverVerification from '../lib/driverVerification.js';

export const driverVerification = new Hono();

const PHOTO_FIELDS = {
  license: ['license_photo_key', 'license_photo_mime'],
  vehicleReg: ['vehicle_reg_photo_key', 'vehicle_reg_photo_mime'],
  insurance: ['insurance_photo_key', 'insurance_photo_mime'],
};

// Public: the frontend needs to know whether enforcement is on before it
// decides whether to block an unverified driver from posting an offer.
driverVerification.get('/settings', async (c) => {
  const db = c.env.DB;
  await DriverVerification.ensureDriverVerificationSchema(db);
  return c.json({ enforced: await DriverVerification.isEnforced(db) });
});

// /settings is a low-stakes toggle (enforcement on/off), so it stays on
// the ordinary requireAdmin gate — break-glass access is fine here.
driverVerification.post('/settings', requireAdmin, async (c) => {
  const db = c.env.DB;
  await DriverVerification.ensureDriverVerificationSchema(db);

  const body = await c.req.json().catch(() => ({}));
  if (typeof body.enforced !== 'boolean') throw BadRequest('enforced must be a boolean');
  await DriverVerification.setEnforced(db, body.enforced);
  await recordAuditEvent(db, {
    eventType: 'driver_verification.enforcement_toggled',
    entityType: 'platform_settings',
    entityId: 'driver_verification_enforced',
    metadata: { enforced: body.enforced },
  });
  return c.json({ enforced: body.enforced });
});

driverVerification.get('/me', requireAuth, async (c) => {
  const db = c.env.DB;
  const authUser = c.get('user');
  await DriverVerification.ensureDriverVerificationSchema(db);
  const status = await DriverVerification.getStatus(db, authUser.id);
  const submission = await DriverVerification.getLatestSubmission(db, authUser.id);
  return c.json({ status: status?.status || 'unverified', updatedAt: status?.updatedAt || null, submission: submission || null });
});

driverVerification.post('/', requireAuth, async (c) => {
  const db = c.env.DB;
  const authUser = c.get('user');
  await DriverVerification.ensureDriverVerificationSchema(db);

  const current = await DriverVerification.getStatus(db, authUser.id);
  if (current?.status === 'verified') throw Conflict('You are already a verified driver');
  if (current?.status === 'pending') throw Conflict('Your driver verification is already under review');

  const body = await c.req.json().catch(() => ({}));
  const {
    fullLegalName,
    licenseNumber,
    licenseExpiry,
    vehicleMakeModel,
    vehiclePlate,
    licensePhoto,
    vehicleRegPhoto,
    insurancePolicyNumber,
    insuranceExpiry,
    insurancePhoto,
  } = body;
  if (!fullLegalName?.trim()) throw BadRequest('fullLegalName is required');
  if (!licenseNumber?.trim()) throw BadRequest('licenseNumber is required');
  if (!vehiclePlate?.trim()) throw BadRequest('vehiclePlate is required');
  if (!licensePhoto) throw BadRequest("A photo of your driver's license is required");
  if (!insurancePhoto) throw BadRequest('A photo of your vehicle insurance is required');

  let storedLicensePhoto;
  let storedVehicleRegPhoto;
  let storedInsurancePhoto;
  try {
    storedLicensePhoto = await storePhoto(c.env, licensePhoto, 'License photo');
    if (vehicleRegPhoto) storedVehicleRegPhoto = await storePhoto(c.env, vehicleRegPhoto, 'Vehicle registration photo');
    storedInsurancePhoto = await storePhoto(c.env, insurancePhoto, 'Insurance photo');
  } catch (err) {
    throw BadRequest(err.message);
  }

  const submission = await DriverVerification.submitVerification(db, authUser.id, {
    fullLegalName: fullLegalName.trim(),
    licenseNumber: licenseNumber.trim(),
    licenseExpiry: licenseExpiry || null,
    vehicleMakeModel: vehicleMakeModel?.trim() || null,
    vehiclePlate: vehiclePlate.trim(),
    licensePhoto: storedLicensePhoto,
    vehicleRegPhoto: storedVehicleRegPhoto,
    insurancePolicyNumber: insurancePolicyNumber?.trim() || null,
    insuranceExpiry: insuranceExpiry || null,
    insurancePhoto: storedInsurancePhoto,
  });

  await recordAuditEvent(db, { actorId: authUser.id, eventType: 'driver_verification.submitted', entityType: 'driver_verification', entityId: submission.id });

  const applicant = await db.prepare('SELECT email, full_name FROM users WHERE id = ?').bind(authUser.id).first();
  notifyOwner(c, {
    subject: `Driver verification to review: ${fullLegalName.trim()}`,
    html: ownerEmailHtml({
      heading: 'Driver verification request',
      intro: 'A driver has submitted documents for verification and is waiting for your approval.',
      rows: [
        ['Legal name', fullLegalName.trim()],
        ['Account', `${applicant?.full_name || ''} <${applicant?.email || authUser.email}>`],
        ['Vehicle', [vehicleMakeModel?.trim(), vehiclePlate.trim()].filter(Boolean).join(' · ')],
        ['Licence no.', licenseNumber.trim()],
        ['Insurance', insurancePolicyNumber?.trim() ? `${insurancePolicyNumber.trim()} (expires ${insuranceExpiry || 'n/a'})` : 'Photo provided'],
      ],
      ctaUrl: `${appOrigin(c)}/admin#driverVerification`,
      ctaLabel: 'Review and approve',
    }),
  });
  return c.json({ submission }, 201);
});

driverVerification.get('/:id/photo/:which', optionalAuth, async (c) => {
  const db = c.env.DB;
  await DriverVerification.ensureDriverVerificationSchema(db);
  const submission = await DriverVerification.getSubmissionById(db, c.req.param('id'));
  if (!submission) throw NotFound('Submission not found');

  const authUser = c.get('user');
  const principal = await resolveAdminPrincipal(c);
  const isAdmin = canAccess(principal, '/api/driver-verification', 'GET');
  const isOwner = authUser?.id === submission.user_id;
  if (!isAdmin && !isOwner) throw Forbidden('You do not have access to this document');

  const fields = PHOTO_FIELDS[c.req.param('which')];
  if (!fields) throw BadRequest('which must be "license", "vehicleReg", or "insurance"');
  const key = submission[fields[0]];
  if (!key) throw NotFound('No photo on file for this field');

  const bytes = await readPhoto(c.env, key);
  if (!bytes) throw NotFound('Photo not found');
  return new Response(bytes, {
    headers: { 'Content-Type': submission[fields[1]] || 'application/octet-stream', 'Cache-Control': 'private, no-store' },
  });
});

driverVerification.get('/queue', requireAdmin, async (c) => {
  const db = c.env.DB;
  await DriverVerification.ensureDriverVerificationSchema(db);
  const status = c.req.query('status') || 'pending';
  return c.json({ submissions: await DriverVerification.listQueue(db, { status }) });
});

// Approving/rejecting a driver's identity documents is sensitive enough
// that the shared break-glass ADMIN_TOKEN is refused here — requireRealAdmin
// forces a personal admin sign-in, and reviewedBy is that admin's own real
// name, never a free-text field the caller can type anything into. This
// closes the gap documented in CLAUDE.md: before this, anyone holding the
// one shared token could approve any driver's documents with no real
// per-admin audit trail.
async function reviewerIdentity(c) {
  const admin = c.get('admin');
  const row = await c.env.DB.prepare('SELECT full_name, email FROM users WHERE id = ?').bind(admin.userId).first();
  return row ? `${row.full_name} <${row.email}>` : admin.userId;
}

driverVerification.post('/:id/approve', requireRealAdmin, async (c) => {
  const db = c.env.DB;
  await DriverVerification.ensureDriverVerificationSchema(db);

  const submission = await DriverVerification.getSubmissionById(db, c.req.param('id'));
  if (!submission) throw NotFound('Submission not found');
  const body = await c.req.json().catch(() => ({}));
  const reviewedBy = await reviewerIdentity(c);
  const updated = await DriverVerification.reviewSubmission(db, c.req.param('id'), {
    status: 'verified',
    reviewedBy,
    reviewNote: body.reviewNote,
  });
  await recordAuditEvent(db, {
    actorId: c.get('admin').userId,
    eventType: 'driver_verification.approved',
    entityType: 'driver_verification',
    entityId: submission.id,
    metadata: { userId: submission.user_id, reviewedBy },
  });
  await notifyUser(db, c.env, submission.user_id);

  // Referral reward: whoever invited this driver gets a free Pro month.
  try {
    const reward = await grantReferralReward(db, submission.user_id);
    if (reward) await notifyUser(db, c.env, reward.referrerId);
  } catch (err) {
    console.error('[driver-verification] referral reward failed:', err.message);
  }
  return c.json({ submission: updated });
});

driverVerification.post('/:id/reject', requireRealAdmin, async (c) => {
  const db = c.env.DB;
  await DriverVerification.ensureDriverVerificationSchema(db);

  const submission = await DriverVerification.getSubmissionById(db, c.req.param('id'));
  if (!submission) throw NotFound('Submission not found');
  const body = await c.req.json().catch(() => ({}));
  if (!body.reviewNote?.trim()) throw BadRequest('reviewNote is required when rejecting a submission');
  const reviewedBy = await reviewerIdentity(c);
  const updated = await DriverVerification.reviewSubmission(db, c.req.param('id'), {
    status: 'rejected',
    reviewedBy,
    reviewNote: body.reviewNote.trim(),
  });
  await recordAuditEvent(db, {
    actorId: c.get('admin').userId,
    eventType: 'driver_verification.rejected',
    entityType: 'driver_verification',
    entityId: submission.id,
    metadata: { userId: submission.user_id, reviewedBy },
  });
  await notifyUser(db, c.env, submission.user_id);
  return c.json({ submission: updated });
});
