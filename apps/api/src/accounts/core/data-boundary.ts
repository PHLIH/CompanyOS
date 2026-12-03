import { createRoute, z } from '@hono/zod-openapi';
import { json, errors, auth } from '../../openapi';
import type { Context } from 'hono';
import { isProjectSessionPrincipal } from '../../iam/agent-scope';
import { ACCOUNT_ACTIONS } from '../../iam/actions';
import { actingTokenBinding, actorOf, isAgentSessionToken, type Actor } from '../../iam/actor';
import { assertAuthorized, authorize } from '../../iam/authorize';
import { readJsonObject } from '../../shared/http-body';
import { accountIdParam } from '../../shared/route-params';
import { auditIam } from '../iam/http-helpers';
import { dataBoundaryStatus, enableAccountDataBoundary, setAccountDataBoundary, type DataBoundaryStatus } from '../data-boundary';
import { AccountIdParam, accountsRouter } from './app';

const Part = z.object({
  id: z.enum(['hosting', 'workspace_config', 'sandboxes', 'models', 'dictation', 'connectors', 'channels', 'web_search', 'push_notifications']),
  name: z.string(),
  /** in_eu: runs in the EU. blocked: refused while the boundary is on. open: still outside the EU.
   *  depends: allowed while on; where the data goes depends on the customer's setup (AI models). */
  state: z.enum(['in_eu', 'blocked', 'open', 'depends']),
  detail: z.string(),
});

const Blocker = z.object({ id: z.enum(['files_region', 'channel', 'connector', 'sandbox']), message: z.string() });

const DataBoundaryResponse = z.object({
  /** 'eu' while the account keeps its data in the EU; null = no boundary. */
  boundary: z.enum(['eu']).nullable(),
  /** True when the boundary is on and no part is still outside the EU. */
  complete: z.boolean(),
  parts: z.array(Part),
  /** What must go before the boundary can turn on. Empty while it is on, and for a caller who may not change it. */
  blockers: z.array(Blocker),
  /** True when the caller may turn the boundary on or off (account.write). */
  can_change: z.boolean(),
});

// The blockers name every drive and connector of the account: only a caller
// who may change the switch reads them.
function body(status: DataBoundaryStatus, canChange: boolean) {
  return { ...status, blockers: canChange ? status.blockers : [], can_change: canChange };
}

/**
 * Only a person changes the switch: a browser session or the person's own CLI
 * key. Never an agent session, a bot or agent workspace key, a service
 * account's bearer, a sandbox token, or a connected app.
 */
async function isPersonCredential(c: Context, actor: Actor): Promise<boolean> {
  if (c.get('authType') === 'oauth' || isProjectSessionPrincipal(c)) return false;
  const credential = actor.credential;
  if (credential.kind === 'jwt') return true;
  if (credential.kind !== 'pat') return false;
  const { binding } = await actingTokenBinding(actor);
  return !isAgentSessionToken(actor, binding) && !binding?.serviceAccountId;
}

/**
 * EU data boundary (accounts/data-boundary.ts): one switch per account keeps
 * its data in the EU. Any member may read it; changing it takes
 * `account.write` (owners and admins by default) and a person's credential.
 * The blockers go only to a caller who may change it.
 */
export function registerDataBoundaryRoutes(): void {
  accountsRouter.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/data-boundary',
      operationId: 'workspaces.data_boundary.get',
      'x-kortix-action': ACCOUNT_ACTIONS.ACCOUNT_READ,
      'x-kortix-exposure': 'agent',
      tags: ['accounts'],
      summary: "The account's EU data boundary and where each part of its data is",
      ...auth,
      request: { params: AccountIdParam },
      responses: {
        200: json(DataBoundaryResponse, 'Data boundary status'),
        ...errors(401, 403, 404),
      },
    }),
    async (c) => {
      const accountId = accountIdParam(c);
      const actor = await actorOf(c, accountId);
      await assertAuthorized(actor, ACCOUNT_ACTIONS.ACCOUNT_READ);
      const canChange = (await isPersonCredential(c, actor)) && (await authorize(actor, ACCOUNT_ACTIONS.ACCOUNT_WRITE)).allowed;
      return c.json(body(await dataBoundaryStatus(accountId), canChange), 200);
    },
  );

  accountsRouter.openapi(
    createRoute({
      method: 'patch',
      path: '/{workspaceId}/data-boundary',
      operationId: 'workspaces.data_boundary.set',
      'x-kortix-action': ACCOUNT_ACTIONS.ACCOUNT_WRITE,
      'x-kortix-exposure': 'human',
      tags: ['accounts'],
      summary: 'Turn the EU data boundary on or off',
      description:
        "boundary: 'eu' keeps the account's data in the EU: every feature that would send it outside the EU answers 403 " +
        "`data_boundary`. Turning it on answers 409 `data_boundary_blocked` with `blockers` while the account still has " +
        'Files outside the EU, a session sandbox outside the EU, a connected chat channel, or a Composio or Pipedream connection. ' +
        'boundary: null turns it off. Only a person changes it: an agent session, a bot or agent key, a service account and a connected app get 403 `person_only`.',
      ...auth,
      request: {
        params: AccountIdParam,
        body: { content: { 'application/json': { schema: z.object({ boundary: z.enum(['eu']).nullable() }) } } },
      },
      responses: {
        200: json(DataBoundaryResponse, 'Data boundary status after the change'),
        409: json(z.object({ error: z.string(), code: z.literal('data_boundary_blocked'), blockers: z.array(Blocker) }), 'Blocked'),
        ...errors(400, 401, 403, 404),
      },
    }),
    async (c) => {
      const accountId = accountIdParam(c);
      const actor = await actorOf(c, accountId);
      await assertAuthorized(actor, ACCOUNT_ACTIONS.ACCOUNT_WRITE);
      // A prompt-injected agent, a bot key or a connected app must not lift
      // the boundary, nor set it: only a person changes it.
      if (!(await isPersonCredential(c, actor))) {
        return c.json({ error: 'Only a person can change the EU data boundary.', code: 'person_only' }, 403);
      }
      // `boundary` is required: `{}` must never change the switch.
      const raw = await readJsonObject(c);
      if (!('boundary' in raw) || (raw.boundary !== 'eu' && raw.boundary !== null)) {
        return c.json({ error: "boundary ('eu' or null) is required" }, 400);
      }
      const boundary = raw.boundary === 'eu' ? 'eu' : null;
      // On: the blocker read and the write are one locked decision, so a
      // connect racing the switch lands before the read or is refused.
      const turnedOn = boundary ? await enableAccountDataBoundary(accountId) : null;
      if (turnedOn) {
        const { blockers } = turnedOn;
        if (blockers.length) {
          return c.json(
            {
              error:
                blockers.length === 1
                  ? 'The EU data boundary cannot turn on yet: 1 part of this workspace still sends data outside the EU.'
                  : `The EU data boundary cannot turn on yet: ${blockers.length} parts of this workspace still send data outside the EU.`,
              code: 'data_boundary_blocked' as const,
              blockers,
            },
            409,
          );
        }
      }
      const before = turnedOn ? turnedOn.before : await setAccountDataBoundary(accountId, null);
      if (before !== boundary) {
        await auditIam(c, {
          accountId,
          action: boundary ? 'account.data_boundary.enable' : 'account.data_boundary.disable',
          resourceType: 'account',
          resourceId: accountId,
          before: { data_boundary: before },
          after: { data_boundary: boundary },
        });
      }
      return c.json(body(await dataBoundaryStatus(accountId), true), 200);
    },
  );
}
