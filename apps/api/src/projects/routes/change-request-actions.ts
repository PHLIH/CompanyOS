/** Change request resolution: merge, close, and reopen. */
import type { Context } from 'hono';
import { createRoute, z } from '@hono/zod-openapi';
import { PROJECT_ACTIONS } from '../../iam';
import { agentListAllows, getAgentGrant, isProjectSessionPrincipal } from '../../iam/agent-scope';
import { refusesSelfMerge } from '../change-request-policy';
import { mergeChangeRequest } from '../change-request-merge';
import { actorOf } from '../../iam/actor';
import { callerKortixSessionId } from '../../middleware/caller-session';
import { auth, errors, json, lenientBody } from '../../openapi';
import { closeChangeRequest, getCrById, reopenChangeRequest, serializeChangeRequest } from '../change-requests';
import { assertProjectCapability, loadProjectForUser, projectCapabilityAllowed } from '../lib/access';
import { projectsApp } from '../lib/app';
import { normalizeString } from '../lib/serializers';
import { readJsonObject } from '../../shared/http-body';
import { workspaceIdParam } from '../../shared/route-params';

export function registerChangeRequestActionsRoutes(): void {
  // POST /v1/projects/:projectId/change-requests/:crId/merge
  // Body: { message?: string }

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/change-requests/{crId}/merge',
      operationId: 'change_requests.merge',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_GITOPS_MERGE,
      'x-kortix-exposure': 'agent',
      tags: ['change-requests'],
      summary: 'Merge a change request',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string(), crId: z.string() }),
        body: { content: { 'application/json': { schema: lenientBody({
            message: z.string().optional().openapi({ description: 'Merge commit message. Optional; the body itself is optional.' }),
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

      // Who may merge: whoever holds project.gitops.merge (managers), or a
      // person who edits some resource of the workspace: the checks below then
      // ask, per changed path, for the resource it belongs to (an editor of
      // agent Sales merges a change to Sales alone). A custom role can OMIT
      // project.gitops.merge to take merging away from a department.
      if (!(await mergesAsEditor(c, loaded.userId, loaded.row.accountId, projectId))) {
        await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_GITOPS_MERGE);
      }

      // Per-agent gate: merging a CR lands code on the base branch — the canonical
      // destructive action. An agent-session token must be granted
      // `project.gitops.merge` (default-deny). `project.cr.merge` was the same
      // capability under a second name and is gone from the catalog (spec §2.4); a
      // manifest still spelling it that way is rewritten on input by
      // `canonicalizeGrantActions`. Non-agent tokens (human dashboard / laptop
      // CLI) pass through.

      const cr = await getCrById(crId, projectId);
      if (!cr) return c.json({ error: 'Change request not found' }, 404);
      if (cr.status !== 'open') {
        return c.json({ error: `Change request is ${cr.status}` }, 409);
      }

      // An explicit agent grant permits self merge. A session with no list
      // (ungoverned) keeps the protection.
      const agentGrant = getAgentGrant(c);
      if (
        refusesSelfMerge({
          actingSessionId: (c.get('sessionId') as string | null | undefined) ?? null,
          originSessionId: cr.originSessionId ?? null,
          hasExplicitMergeGrant: agentGrant !== null
            && agentListAllows(agentGrant, PROJECT_ACTIONS.PROJECT_GITOPS_MERGE),
        })
      ) {
        return c.json(
          {
            error:
              `Change request #${cr.number} was opened by this session. ` +
              'Self merge requires an explicit project.gitops.merge grant in kortix.yaml.',
            code: 'CR_SELF_MERGE_REFUSED',
          },
          403,
        );
      }

      const merged = await mergeChangeRequest({
        caller: {
          actor: await actorOf(c, loaded.row.accountId),
          authType: c.get('authType') as string | undefined,
          isSessionPrincipal: isProjectSessionPrincipal(c),
          agentGrant,
          sessionId: callerKortixSessionId(c),
        },
        project: loaded.row,
        cr,
        message: normalizeString(body.message),
        allowSecrets: body.allow_secrets === true,
        mode: 'manual',
        mergedBy: loaded.userId,
      });
      if (!merged.ok) {
        if (merged.rethrow) throw merged.rethrow;
        // Header inline, never `c.header(...)` first — same race as the
        // journal 429 (KRTX-2737): the deadline may have answered already.
        return c.json(merged.body, merged.status, merged.headers);
      }
      return c.json(merged.body);
    },
  );

  // POST /v1/projects/:projectId/change-requests/:crId/close

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/change-requests/{crId}/close',
      operationId: 'change_requests.close',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_GITOPS_PUSH,
      'x-kortix-exposure': 'agent',
      tags: ['change-requests'],
      summary: 'Close a change request',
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

      const cr = await getCrById(crId, projectId);
      if (!cr) return c.json({ error: 'Change request not found' }, 404);
      if (cr.status === 'merged') {
        return c.json({ error: 'Cannot close a merged change request' }, 409);
      }

      // Bind the write to the resolved row's canonical id (see the merge route).
      const closed = await closeChangeRequest(cr.crId, loaded.userId);
      if (!closed.applied) {
        // The row moved after the read: a merge that raced the close wins,
        // and a close that raced another close answers with that close.
        const now = await getCrById(cr.crId, projectId);
        if (now?.status === 'closed') return c.json(serializeChangeRequest(now));
        return c.json({ error: 'Cannot close a merged change request' }, 409);
      }
      const row = closed.row;
      return c.json(serializeChangeRequest(row));
    },
  );

  // POST /v1/projects/:projectId/change-requests/:crId/reopen

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/change-requests/{crId}/reopen',
      operationId: 'change_requests.reopen',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_GITOPS_PUSH,
      'x-kortix-exposure': 'agent',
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

/**
 * May this caller start a merge without project.gitops.merge? Only a person
 * (not an agent or a key acting as one) who holds an owner or editor relation
 * in the workspace: `mergeChecks` then decides per changed resource.
 */
async function mergesAsEditor(c: Context, userId: string, accountId: string, projectId: string): Promise<boolean> {
  if (await projectCapabilityAllowed(c, userId, accountId, projectId, PROJECT_ACTIONS.PROJECT_GITOPS_MERGE)) return false;
  if (isProjectSessionPrincipal(c) || c.get('authType') === 'service_account') return false;
  const { holdsEditRelation } = await import('../../access/resource-step');
  const { groupIdsOfUser } = await import('../../iam/group-read');
  return holdsEditRelation(projectId, userId, (await groupIdsOfUser(userId)).map((g) => g.groupId));
}
