import { resolveAdminPrincipal, canAccess } from './adminTeam.js';

// Gate for every admin API route. Accepts either a personal admin session
// (issued by POST /api/admin-team/session after password re-entry — see
// lib/adminTeam.js for the full security model) or the legacy break-glass
// ADMIN_TOKEN. Role permissions are enforced here per API area and per
// read/write, so individual routes don't each need their own check.
export async function requireAdmin(c, next) {
  const principal = await resolveAdminPrincipal(c);
  if (!principal) {
    return c.json({ error: { code: 'UNAUTHORIZED', message: 'Admin sign-in required, or your admin session has expired' } }, 401);
  }
  if (!canAccess(principal, c.req.path, c.req.method)) {
    return c.json({ error: { code: 'FORBIDDEN', message: 'Your admin role does not allow this action' } }, 403);
  }
  c.set('admin', principal);
  await next();
}

// Same gate as requireAdmin, but additionally refuses the shared
// break-glass ADMIN_TOKEN. For the handful of actions sensitive enough
// that "whoever is holding the one shared token" isn't an acceptable
// identity to have performed them — approving a driver's identity
// documents, paying out real money — this forces a real per-admin login
// so the action can always be traced back to one specific account instead
// of a free-text name typed into a form. Use requireAdmin for everything
// else; break-glass access stays intentionally available there.
export async function requireRealAdmin(c, next) {
  const principal = await resolveAdminPrincipal(c);
  if (!principal) {
    return c.json({ error: { code: 'UNAUTHORIZED', message: 'Admin sign-in required, or your admin session has expired' } }, 401);
  }
  if (principal.kind === 'break_glass') {
    return c.json(
      {
        error: {
          code: 'REAL_ADMIN_REQUIRED',
          message: 'This action requires a personal admin sign-in — the shared break-glass token is not accepted here.',
        },
      },
      403
    );
  }
  if (!canAccess(principal, c.req.path, c.req.method)) {
    return c.json({ error: { code: 'FORBIDDEN', message: 'Your admin role does not allow this action' } }, 403);
  }
  c.set('admin', principal);
  await next();
}
