/**
 * Self-serve DPA signing over HTTP (`dpa.ts` holds the logic).
 *
 * Account routes, on the accounts router (canonical `/v1/workspaces/:id/dpa`,
 * legacy `/v1/accounts/:id/dpa`):
 * - `GET  /{workspaceId}/dpa` — any member: the state (`account.read`).
 * - `POST /{workspaceId}/dpa/sign` — owner or admin (`account.write`): a
 *   signing link for the caller.
 * - `GET  /{workspaceId}/dpa/{agreementId}/document` — owner or admin: the
 *   executed PDF. It carries the signer's name, email and signature.
 *
 * Webhook: `POST /v1/webhooks/documenso`, authenticated by the
 * `X-Documenso-Secret` header (the webhook's secret, sent as is).
 */
import { createRoute, z } from '@hono/zod-openapi';
import { timingSafeEqual } from 'node:crypto';
import { lookupEmailsByUserIds } from '../accounts/core/owner-emails';
import { AccountIdParam, accountsRouter, getMembership } from '../accounts/core/app';
import { config } from '../config';
import { ACCOUNT_ACTIONS } from '../iam/actions';
import { actorOf } from '../iam/actor';
import { authorize } from '../iam/authorize';
import { auth, errors, json, makeOpenApiApp } from '../openapi';
import { bindIntegrationPrincipal } from '../shared/audit-scope';
import { accountIdParam } from '../shared/route-params';
import { DPA_TEXT_MAX, getDpaState, handleDocumensoWebhook, signedDpaDocument, startDpaSigning } from './dpa';

const AgreementSchema = z.object({
  agreement_id: z.string().uuid(),
  status: z.enum(['pending', 'signed', 'declined', 'cancelled']),
  company_name: z.string(),
  signer_name: z.string(),
  started_by_me: z.boolean(),
  customer_signed_at: z.string().nullable(),
  completed_at: z.string().nullable(),
  created_at: z.string(),
  current_version: z.boolean(),
});

const DpaStateSchema = z.object({
  available: z.boolean(),
  signed: AgreementSchema.nullable(),
  pending: AgreementSchema.nullable(),
});

const SignBodySchema = z.object({
  company_name: z.string().trim().min(1).max(DPA_TEXT_MAX),
  signer_name: z.string().trim().min(1).max(DPA_TEXT_MAX),
});

/**
 * A connected app (a delegated OAuth token) never signs or downloads the DPA:
 * signing binds the customer, and the person signs it themselves.
 */
const CONNECTED_APP_DENIED = {
  error: 'Connected apps cannot sign or download the DPA. Sign it in Workspace settings › Legal.',
  code: 'forbidden',
} as const;

const START_STATUS = {
  dpa_unavailable: 503,
  dpa_already_signed: 409,
  dpa_awaiting_countersignature: 409,
  dpa_in_progress: 409,
  dpa_start_limit: 429,
  documenso_error: 502,
} as const;

export function registerDpaRoutes(): void {
  accountsRouter.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/dpa',
      operationId: 'legal.dpa.get',
      'x-kortix-action': ACCOUNT_ACTIONS.ACCOUNT_READ,
      'x-kortix-exposure': 'agent',
      tags: ['accounts'],
      summary: 'Read the Data Processing Addendum state',
      description:
        'Whether this deployment offers DPA signing, the newest signed DPA, and the open document. ' +
        'An open document is read back from Documenso first. Any member (account.read).',
      ...auth,
      request: { params: AccountIdParam },
      responses: { 200: json(DpaStateSchema, 'The DPA state'), ...errors(401, 403) },
    }),
    async (c) => {
      const accountId = accountIdParam(c);
      const userId = c.get('userId');
      if (!(await getMembership(userId, accountId))) return c.json({ error: 'Forbidden' }, 403);
      if (!(await authorize(await actorOf(c, accountId), ACCOUNT_ACTIONS.ACCOUNT_READ)).allowed) {
        return c.json({ error: 'Forbidden' }, 403);
      }
      return c.json(await getDpaState(accountId, userId), 200);
    },
  );

  accountsRouter.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/dpa/sign',
      operationId: 'legal.dpa.sign',
      'x-kortix-action': ACCOUNT_ACTIONS.ACCOUNT_WRITE,
      'x-kortix-exposure': 'human',
      tags: ['accounts'],
      summary: 'Start signing the Data Processing Addendum',
      description:
        'Returns a Documenso signing link for the caller, who signs as the customer with their own email. ' +
        'The same caller with the same names gets the open document back; any other start replaces it. ' +
        `Owner or admin (account.write). 409 when the current DPA is signed or waits for Kortix's signature, ` +
        `429 after 10 starts in 24 hours, 503 when this deployment does not offer DPA signing.`,
      ...auth,
      request: {
        params: AccountIdParam,
        body: { content: { 'application/json': { schema: SignBodySchema } }, required: true },
      },
      responses: {
        200: json(z.object({ agreement_id: z.string().uuid(), signing_url: z.string().url() }), 'The signing link'),
        ...errors(400, 401, 403, 409, 429, 502, 503),
      },
    }),
    async (c) => {
      if (c.get('authType') === 'oauth') return c.json(CONNECTED_APP_DENIED, 403);
      const accountId = accountIdParam(c);
      const userId = c.get('userId');
      if (!(await getMembership(userId, accountId))) return c.json({ error: 'Forbidden' }, 403);
      if (!(await authorize(await actorOf(c, accountId), ACCOUNT_ACTIONS.ACCOUNT_WRITE)).allowed) {
        return c.json({ error: 'Only an owner or admin can sign the DPA for this workspace.', code: 'forbidden' }, 403);
      }
      const body = c.req.valid('json');
      const email = c.get('userEmail') || (await lookupEmailsByUserIds([userId])).get(userId) || '';
      if (!email) {
        return c.json({ error: 'Your account has no email address to sign with.', code: 'email_required' }, 400);
      }
      const result = await startDpaSigning({
        accountId,
        userId,
        email,
        signerName: body.signer_name,
        companyName: body.company_name,
      });
      if (!result.ok) return c.json({ error: result.message, code: result.code }, START_STATUS[result.code]);
      return c.json({ agreement_id: result.agreement_id, signing_url: result.signing_url }, 200);
    },
  );

  accountsRouter.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/dpa/{agreementId}/document',
      operationId: 'legal.dpa.document.get',
      'x-kortix-action': ACCOUNT_ACTIONS.ACCOUNT_WRITE,
      'x-kortix-exposure': 'human',
      tags: ['accounts'],
      summary: 'Download a signed Data Processing Addendum',
      description: 'The executed PDF with every signature and the Documenso audit trail. Owner or admin (account.write).',
      ...auth,
      request: { params: AccountIdParam.extend({ agreementId: z.string().uuid() }) },
      responses: {
        200: {
          description: 'The signed PDF',
          content: { 'application/pdf': { schema: z.string().openapi({ format: 'binary' }) } },
        },
        ...errors(401, 403, 404),
      },
    }),
    async (c) => {
      if (c.get('authType') === 'oauth') return c.json(CONNECTED_APP_DENIED, 403);
      const accountId = accountIdParam(c);
      const userId = c.get('userId');
      if (!(await getMembership(userId, accountId))) return c.json({ error: 'Forbidden' }, 403);
      if (!(await authorize(await actorOf(c, accountId), ACCOUNT_ACTIONS.ACCOUNT_WRITE)).allowed) {
        return c.json({ error: 'Forbidden' }, 403);
      }
      const doc = await signedDpaDocument(accountId, c.req.param('agreementId'));
      if (!doc) return c.json({ error: 'No signed DPA with this id.', code: 'not_found' }, 404);
      return new Response(doc.body, {
        status: 200,
        headers: {
          'Content-Type': 'application/pdf',
          'Content-Disposition': `attachment; filename="${doc.filename.replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(doc.filename)}`,
          'Cache-Control': 'private, no-store',
        },
      }) as never;
    },
  );
}

// ─── Webhook ────────────────────────────────────────────────────────────────

export const documensoWebhookApp = makeOpenApiApp();

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

export function registerDocumensoWebhookRoutes(): void {
  documensoWebhookApp.openapi(
    createRoute({
      method: 'post',
      path: '/',
      operationId: 'webhooks.documenso.receive',
      'x-kortix-action': 'none',
      'x-kortix-exposure': 'internal',
      tags: ['legal'],
      summary: 'Documenso webhook (shared-secret verified, public)',
      description:
        'Documenso sends every document event of the Kortix team here. A DPA document of this deployment is ' +
        'read back from the Documenso API and its state stored; any other event answers 200 `{handled:false}`. ' +
        '404 when this deployment has no webhook secret, 401 when `X-Documenso-Secret` does not match.',
      responses: {
        200: json(z.object({ handled: z.boolean() }), 'Processed or ignored'),
        ...errors(400, 401, 404),
      },
    }),
    async (c) => {
      const secret = config.DOCUMENSO_WEBHOOK_SECRET;
      if (!secret) return c.json({ error: 'Not found' }, 404);
      const sent = c.req.header('x-documenso-secret') ?? '';
      if (!safeEqual(sent, secret)) return c.json({ error: 'Unauthorized' }, 401);
      bindIntegrationPrincipal('documenso');
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: 'Body must be JSON' }, 400);
      }
      return c.json(await handleDocumensoWebhook(body), 200);
    },
  );
}
