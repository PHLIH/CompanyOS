import { Context, Next } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { getPlatformRole, isPlatformAdmin } from '../shared/platform-roles';
import { getImpersonationContext } from '../shared/impersonation';

/**
 * The code every platform-admin refusal of a session without a second factor
 * carries. The web app's step-up dialog keys on it (the SDK raises
 * `kortix:mfa-required` for it). CASA ASVS 3.3.1: administrative interfaces use
 * multi-factor authentication.
 */
export const ADMIN_MFA_REQUIRED_CODE = 'admin_mfa_required';

const ADMIN_MFA_REQUIRED_MESSAGE =
  'Platform admin actions need two-factor authentication. Sign in in the browser and enter the code from your authenticator app. Personal access tokens, API keys, service accounts and OAuth tokens cannot carry a second factor.';

/**
 * True when this request is a browser session that passed TOTP in this sign-in
 * (`aal2`). A personal access token, API key, service account or OAuth token
 * never is: none of them records a second factor for the person behind it, so
 * none of them may use a platform-admin power.
 */
export function adminMfaVerified(c: Context): boolean {
  return c.get('authType') === 'supabase' && c.get('mfaAal') === 'aal2';
}

/** The 403 a platform admin gets on an admin action without `aal2`. */
export function adminMfaRequiredError(): HTTPException {
  return new HTTPException(403, {
    message: ADMIN_MFA_REQUIRED_MESSAGE,
    res: new Response(JSON.stringify({ error: ADMIN_MFA_REQUIRED_MESSAGE, code: ADMIN_MFA_REQUIRED_CODE }), {
      status: 403,
      headers: { 'content-type': 'application/json' },
    }),
  });
}

/**
 * The caller's platform-admin standing for a gate OUTSIDE `requireAdmin` (an
 * operator-only write, the shared platform image, a cross-account bypass):
 * `verified` = a platform admin at `aal2`, `mfa_required` = a platform admin
 * without it, `none` = not a platform admin.
 */
export async function platformAdminStanding(c: Context): Promise<'verified' | 'mfa_required' | 'none'> {
  const userId = c.get('userId') as string | undefined;
  if (!userId || !(await isPlatformAdmin(userId))) return 'none';
  return adminMfaVerified(c) ? 'verified' : 'mfa_required';
}

export async function requireAdmin(c: Context, next: Next) {
  const accountId = c.get('userId') as string | undefined;
  if (!accountId) {
    throw new HTTPException(401, { message: 'Authentication required' });
  }

  // No admin surface is reachable while impersonating. requireAdmin reads the
  // REAL operator's user id (impersonation leaves `userId` untouched), so a
  // platform-admin operator would otherwise pass every requireAdmin-gated
  // router — /v1/admin, /v1/platform/github-app, /v1/ops — while the
  // request is attributed to the customer
  // account. Enforce the block here, at the one gate they all share, instead
  // of enumerating their path prefixes in the impersonation deny-list.
  if (getImpersonationContext()) {
    throw new HTTPException(403, {
      message: 'Admin surfaces are not reachable while impersonating an account',
    });
  }

  const role = await getPlatformRole(accountId);
  if (role !== 'admin' && role !== 'super_admin') {
    throw new HTTPException(403, { message: 'Admin access required' });
  }

  // The role check runs first, so a non-admin keeps the plain 403 above and
  // learns nothing new. An admin without a second factor in this session gets
  // the coded 403 the web app answers with a TOTP step-up.
  if (!adminMfaVerified(c)) throw adminMfaRequiredError();

  c.set('platformRole', role);
  await next();
}
