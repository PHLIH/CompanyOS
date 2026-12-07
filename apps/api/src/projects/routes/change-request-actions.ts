/** Change request resolution: merge, revert, close, and reopen. Each reads the request first, as GET does (`readableCr`). */
import { createRoute, z } from '@hono/zod-openapi';
import { PROJECT_ACTIONS } from '../../iam';
import { getAgentGrant, isProjectSessionPrincipal } from '../../iam/agent-scope';
import { agentListAllows } from '../../iam/kortix-rules';
import { refusesSelfMerge } from '../change-request-policy';
import { mergeChangeRequest } from '../change-request-merge';
import { alreadyRevertedRefusal, revertChangeRequest } from '../change-request-revert';
import { annotateAuditEvent } from '../../shared/audit-scope';
import { actorOf } from '../../iam/actor';
import { callerKortixSessionId } from '../../middleware/caller-session';
import { auth, errors, json, lenientBody } from '../../openapi';
import { closeChangeRequest, getCrById, reopenChangeRequest, serializeChangeRequest } from '../change-requests';
import { assertProjectCapability, loadProjectForUser } from '../lib/access';
import { projectsApp } from '../lib/app';
import { mergeNoticeFilterFor } from '../lib/change-request-prompt';
import { changeRequestReadFilter, readableCr } from '../lib/change-request-read';
import { normalizeString } from '../lib/serializers';
import { readJsonObject } from '../../shared/http-body';
import { workspaceIdParam } from '../../shared/route-params';
import { DISMISS_REASONS, dismissalOf, parseDismissInput } from '../change-request-dismissal';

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
        200: json(z.any(), '`{change_request, merge, also_merged}`. `also_merged` lists the other open requests on the same base whose commits the merge carried and that the caller may read; each is now merged.'),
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

      const cr = await readableCr(c, loaded, crId);
      if (!cr) return c.json({ error: 'Change request not found' }, 404);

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
        ...(body.max_risk === 'low' ? { maxRisk: 'low' as const } : {}),
        mode: 'manual',
        mergedBy: loaded.userId,
        // A session token's merge notice reaches only a session it may message.
        mayNotifySession: mergeNoticeFilterFor(c, loaded),
        // `also_merged` names only what the caller may read, as GET does.
        visibleTo: await changeRequestReadFilter(c, loaded),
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

  // POST /v1/projects/:projectId/change-requests/:crId/revert
  // Body: { allow_secrets?: boolean }

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/change-requests/{crId}/revert',
      operationId: 'change_requests.revert',
      'x-kortix-action': 'project.gitops.merge',
      'x-kortix-exposure': 'agent',
      tags: ['change-requests'],
      summary: 'Revert a merged change request',
      description:
        'Adds one commit to the base branch that takes back exactly what the merge brought in, on top of the branch as it is now: later commits stay. The same permission, checks and retry as a merge. The request stays `merged` and gains `revert`.',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string(), crId: z.string() }),
        body: { content: { 'application/json': { schema: lenientBody({
            allow_secrets: z.boolean().optional().openapi({
              description:
                'Revert although the secret check flags what the revert adds back (409 `CR_SECRET_DETECTED`). A person only, as on a merge: any other credential gets 403 `CR_SECRET_OVERRIDE_REFUSED`.',
            }),
          }) } } },
      },
      responses: {
        200: json(z.any(), '`{change_request, revert: {commit_sha, merge_commit_sha, base_sha_before, base_sha_after}, also_reverted}`. `also_reverted` lists the other requests the same merge carried that the caller may read; the revert undid them too.'),
        ...errors(403, 404, 409, 422, 502, 503),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const crId = c.req.param('crId');
      const body = await readJsonObject(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);

      // A revert lands a commit on the base branch: the merge's permission,
      // for people and agents alike.
      await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_GITOPS_MERGE);

      const cr = await readableCr(c, loaded, crId);
      if (!cr) return c.json({ error: 'Change request not found' }, 404);
      annotateAuditEvent({ metadata: { change_request: { cr_id: cr.crId, number: cr.number } } });
      if (cr.status !== 'merged') {
        return c.json(
          {
            error: `Only a merged change request can be reverted. Change request #${cr.number} is ${cr.status}.`,
            code: 'CR_NOT_MERGED',
          },
          409,
        );
      }
      if (cr.revertCommitSha) {
        const refused = alreadyRevertedRefusal(cr);
        return c.json(refused.body, 409);
      }

      // The self-merge rule, for the revert of the session's own request.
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
              'Reverting it requires an explicit project.gitops.merge grant in kortix.yaml.',
            code: 'CR_SELF_MERGE_REFUSED',
          },
          403,
        );
      }

      const reverted = await revertChangeRequest({
        caller: {
          actor: await actorOf(c, loaded.row.accountId),
          authType: c.get('authType') as string | undefined,
          isSessionPrincipal: isProjectSessionPrincipal(c),
          agentGrant,
          sessionId: callerKortixSessionId(c),
        },
        project: loaded.row,
        cr,
        allowSecrets: body.allow_secrets === true,
        revertedBy: loaded.userId,
        // `also_reverted` and the carrier of a refusal name only what the caller may read.
        visibleTo: await changeRequestReadFilter(c, loaded),
      });
      if (!reverted.ok) {
        if (reverted.rethrow) throw reverted.rethrow;
        // A revert recorded late: the refusal's row names its commit.
        if (reverted.audit) annotateAuditEvent({ metadata: reverted.audit });
        return c.json(reverted.body, reverted.status, reverted.headers);
      }
      annotateAuditEvent({ metadata: reverted.audit });
      return c.json(reverted.body);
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
          'The change request. A `reason` or `note` is stored in `metadata.dismissal`.',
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

      const cr = await readableCr(c, loaded, crId);
      if (!cr) return c.json({ error: 'Change request not found' }, 404);
      if (cr.status === 'merged') {
        return c.json({ error: 'Cannot close a merged change request', code: 'CR_NOT_OPEN', status: cr.status }, 409);
      }

      // The reason is stored with the close, in the same statement.
      const dismissal = dismissalOf(dismiss, loaded.userId);
      // Bind the write to the resolved row's canonical id (see the merge route).
      const closed = await closeChangeRequest(cr.crId, loaded.userId, dismissal ? { metadataPatch: { dismissal } } : {});
      if (!closed.applied) {
        // The row moved after the read: a merge that raced the close wins,
        // and a close that raced another close answers with that close.
        const now = await getCrById(cr.crId, projectId);
        if (now?.status === 'closed') return c.json(serializeChangeRequest(now));
        return c.json({ error: 'Cannot close a merged change request', code: 'CR_NOT_OPEN', status: now?.status ?? null }, 409);
      }
      return c.json(serializeChangeRequest(closed.row));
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

      const cr = await readableCr(c, loaded, crId);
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
