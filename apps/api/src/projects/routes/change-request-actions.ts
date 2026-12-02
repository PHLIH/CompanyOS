/** Change request resolution: merge, close, and reopen. */
import { createRoute, z } from '@hono/zod-openapi';
import { PROJECT_ACTIONS } from '../../iam';
import { assertAgentScope, getAgentGrant, isProjectSessionPrincipal } from '../../iam/agent-scope';
import { actorOf } from '../../iam/actor';
import { auth, errors, json, lenientBody } from '../../openapi';
import { closeChangeRequest, getCrById, reopenChangeRequest, serializeChangeRequest } from '../change-requests';
import { mergeChangeRequestAsActor } from '../change-request-merge';
import { assertProjectCapability, loadProjectForUser } from '../lib/access';
import { projectsApp } from '../lib/app';
import { normalizeString } from '../lib/serializers';
import { readJsonObject } from '../../shared/http-body';
import { workspaceIdParam } from '../../shared/route-params';
import { DISMISS_REASONS, dismissalOf, parseDismissInput, suggestionAfterDismiss } from '../change-request-dismissal';

export function registerChangeRequestActionsRoutes(): void {
  // POST /v1/projects/:projectId/change-requests/:crId/merge
  // Body: { message?: string }

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/change-requests/{crId}/merge',
      tags: ['change-requests'],
      summary: 'Merge a change request',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string(), crId: z.string() }),
        body: { content: { 'application/json': { schema: lenientBody({
            message: z.string().optional().openapi({ description: 'Merge commit message. Optional; the body itself is optional.' }),
            max_risk: z.enum(['low']).optional().openapi({
              description:
                "Merge only if the server rates the change low risk for the exact commits it lands; else 409 `CR_RISK_NOT_LOW` and nothing is merged. Review's Merge all sends it.",
            }),
            allow_secrets: z.boolean().optional().openapi({
              description:
                'Merge although the secret check flags what the change adds (409 `CR_SECRET_DETECTED`). A person only: any other credential gets 403 `CR_SECRET_OVERRIDE_REFUSED`. A change the check could not read in full needs no override from a person; it is recorded in `metadata.secret_scan_skipped`.',
            }),
          }) } } },
      },
      responses: {
        200: json(z.any(), '`{change_request, merge, also_merged}`. `also_merged` lists the other open requests on the same base whose commits the merge carried; each is now merged.'),
        ...errors(403, 404, 409, 422, 502, 503),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const crId = c.req.param('crId');
      const body = await readJsonObject(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);

      // Human-side capability gate: merging lands code on the base branch.
      // Managers hold project.gitops.merge today; a custom role can OMIT it to take
      // Git-Ops merge away from a department without touching the rest of write.
      await assertProjectCapability(
        c,
        loaded.userId,
        loaded.row.accountId,
        projectId,
        PROJECT_ACTIONS.PROJECT_GITOPS_MERGE,
      );

      // Per-agent gate: merging a CR lands code on the base branch — the canonical
      // destructive action. An agent-session token must be granted
      // `project.gitops.merge` (default-deny). `project.cr.merge` was the same
      // capability under a second name and is gone from the catalog (spec §2.4); a
      // manifest still spelling it that way is rewritten on input by
      // `canonicalizeGrantActions`. Non-agent tokens (human dashboard / laptop
      // CLI) pass through.
      assertAgentScope(c, PROJECT_ACTIONS.PROJECT_GITOPS_MERGE);

      const cr = await getCrById(crId, projectId);
      if (!cr) return c.json({ error: 'Change request not found' }, 404);

      // Everything after the HTTP gates is the merge service, which a job
      // calls too (change-request-merge.ts). Refusals come back typed.
      const outcome = await mergeChangeRequestAsActor({
        actor: await actorOf(c, loaded.row.accountId),
        project: loaded.row,
        cr,
        message: normalizeString(body.message),
        allowSecrets: body.allow_secrets === true,
        ...(body.max_risk === 'low' ? { maxRisk: 'low' as const } : {}),
        facts: {
          authType: c.get('authType') as string | undefined,
          isSessionPrincipal: isProjectSessionPrincipal(c),
          actingSessionId: (c.get('sessionId') as string | null | undefined) ?? null,
          agentGrant: getAgentGrant(c),
        },
      });
      if (outcome.ok) return c.json(outcome.body);
      // A permission denial, a branch rule on the host and a host outage are
      // the global typed errors (http-errors.ts): throw them there.
      if (outcome.rethrow) throw outcome.rethrow;
      // Header inline, never `c.header(...)` first: the request deadline may
      // have answered already (KRTX-2737).
      return c.json(outcome.body, outcome.status, outcome.headers);
    },
  );

  // POST /v1/projects/:projectId/change-requests/:crId/close

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/change-requests/{crId}/close',
      tags: ['change-requests'],
      summary: 'Close a change request',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string(), crId: z.string() }),
        body: { content: { 'application/json': { schema: lenientBody({
            reason: z.enum(DISMISS_REASONS).optional().openapi({
              description: 'Why it did not need the person. Stored in `metadata.dismissal` with the close.',
            }),
            note: z.string().max(500).optional(),
          }) } } },
      },
      responses: {
        200: json(
          z.any(),
          'The change request. With `reason: agent_could_merge`, after 3 such dismissals of document-only changes in one folder by the same person, it adds `suggestion: { kind: "auto_merge_path", path_prefix, file_kinds, count }`.',
        ),
        ...errors(400, 404, 409),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const crId = c.req.param('crId');
      const dismiss = parseDismissInput(await readJsonObject(c));
      if (!dismiss.ok) return c.json({ error: dismiss.error, code: 'CR_DISMISS_INVALID' }, 400);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      // Managing a CR's lifecycle is part of the change-request capability,
      // `project.gitops.push`, for humans and agents alike.
      await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_GITOPS_PUSH);
      assertAgentScope(c, PROJECT_ACTIONS.PROJECT_GITOPS_PUSH);

      const cr = await getCrById(crId, projectId);
      if (!cr) return c.json({ error: 'Change request not found' }, 404);
      if (cr.status === 'merged') {
        return c.json({ error: 'Cannot close a merged change request', code: 'CR_NOT_OPEN', status: cr.status }, 409);
      }

      // The reason is stored with the close, in the same statement.
      const dismissal = await dismissalOf(loaded.row, cr, dismiss, loaded.userId);
      // Bind the write to the resolved row's canonical id (see the merge route).
      const closed = await closeChangeRequest(cr.crId, loaded.userId, dismissal ? { dismissal } : undefined);
      if (!closed.applied) {
        // The row moved after the read: a merge that raced the close wins,
        // and a close that raced another close answers with that close.
        const now = await getCrById(cr.crId, projectId);
        if (now?.status === 'closed') return c.json(serializeChangeRequest(now));
        return c.json({ error: 'Cannot close a merged change request', code: 'CR_NOT_OPEN', status: now?.status ?? null }, 409);
      }
      const row = closed.row;
      const suggestion = dismissal ? await suggestionAfterDismiss(projectId, loaded.userId, dismissal) : null;
      return c.json({ ...serializeChangeRequest(row), ...(suggestion ? { suggestion } : {}) });
    },
  );

  // POST /v1/projects/:projectId/change-requests/:crId/reopen

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/change-requests/{crId}/reopen',
      tags: ['change-requests'],
      summary: 'Reopen a change request',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string(), crId: z.string() }),
      },
      responses: {
        200: json(z.any(), 'OK'),
        ...errors(404, 409),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const crId = c.req.param('crId');
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      // Managing a CR's lifecycle is part of the change-request capability,
      // `project.gitops.push`, for humans and agents alike.
      await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_GITOPS_PUSH);
      assertAgentScope(c, PROJECT_ACTIONS.PROJECT_GITOPS_PUSH);

      const cr = await getCrById(crId, projectId);
      if (!cr) return c.json({ error: 'Change request not found' }, 404);
      if (cr.status !== 'closed') {
        return c.json({ error: `Cannot reopen a ${cr.status} change request` }, 409);
      }

      // Bind the write to the resolved row's canonical id (see the merge route).
      const reopened = await reopenChangeRequest(cr.crId);
      if (!reopened.applied) {
        const now = await getCrById(cr.crId, projectId);
        return c.json({ error: `Cannot reopen a ${now?.status ?? cr.status} change request` }, 409);
      }
      const row = reopened.row;
      return c.json(serializeChangeRequest(row));
    },
  );
}
