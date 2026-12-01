/** Undo a merged change request, and merge it again (review system C2). */
import { createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import type { AppEnv } from '../../types';
import { PROJECT_ACTIONS } from '../../iam';
import { actorOf } from '../../iam/actor';
import { assertAgentScope, isProjectSessionPrincipal } from '../../iam/agent-scope';
import { buildDenialError } from '../../iam/denial-message';
import { actsAsFullIdentity } from '../../iam/person-credential';
import { auth, errors, json } from '../../openapi';
import { workspaceIdParam } from '../../shared/route-params';
import { revertChangeRequestAsActor } from '../change-request-revert';
import { getCrById, type RevertOperation } from '../change-requests';
import { assertProjectCapability, loadProjectForUser } from '../lib/access';
import { projectsApp } from '../lib/app';

const DESCRIPTIONS: Record<RevertOperation, { summary: string; ok: string }> = {
  revert: {
    summary: 'Undo the merge of a change request',
    ok:
      '`{change_request, revert: {commit_sha}}`. One new commit on the base branch takes back what the merge landed; history is not rewritten. ' +
      'The request stays `merged` and gains `reverted_at`. 409 `CR_NOT_MERGED`, `CR_ALREADY_REVERTED`, `REVERT_NOT_ATTRIBUTABLE` (merged as part of another change), ' +
      '`REVERT_GOVERNED` (the merge changed kortix.yaml), `REVERT_CONFLICT` (+`conflicts`), `REVERT_EMPTY`, `REVERT_IN_PROGRESS`. A person only.',
  },
  reapply: {
    summary: 'Merge an undone change request again',
    ok: '`{change_request, reapply: {commit_sha}}`. One new commit takes back the undo. 409 `CR_NOT_REVERTED` when the merge is not undone. A person only.',
  },
};

function registerOne(op: RevertOperation): void {
  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: `/{workspaceId}/change-requests/{crId}/${op}`,
      tags: ['change-requests'],
      summary: DESCRIPTIONS[op].summary,
      ...auth,
      request: { params: z.object({ workspaceId: z.string(), crId: z.string() }) },
      responses: {
        200: json(z.any(), DESCRIPTIONS[op].ok),
        ...errors(403, 404, 409, 503),
      },
    }),
    async (c: Context<AppEnv>) => {
      const projectId = workspaceIdParam(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_GITOPS_MERGE);
      assertAgentScope(c, PROJECT_ACTIONS.PROJECT_GITOPS_MERGE);
      // A person's decision: an agent session never undoes a merge.
      const actor = await actorOf(c, loaded.row.accountId);
      // The person's full identity only, the rule the secret override uses
      // (iam/person-credential.ts): a browser session or an unscoped personal
      // key. Never a session, a workspace key, a scoped key or an OAuth app.
      if (isProjectSessionPrincipal(c) || !actsAsFullIdentity(c.get('authType') as string | undefined, actor)) {
        throw buildDenialError(PROJECT_ACTIONS.PROJECT_GITOPS_MERGE, 'agent_human_only_action');
      }

      const cr = await getCrById(c.req.param('crId') ?? '', projectId);
      if (!cr) return c.json({ error: 'Change request not found' }, 404);

      const outcome = await revertChangeRequestAsActor({ actor, project: loaded.row, cr, op });
      if (outcome.ok) return c.json(outcome.body);
      if (outcome.rethrow) throw outcome.rethrow;
      return c.json(outcome.body, outcome.status, outcome.headers);
    },
  );
}

export function registerChangeRequestRevertRoutes(): void {
  // POST /v1/workspaces/:workspaceId/change-requests/:crId/revert
  registerOne('revert');
  // POST /v1/workspaces/:workspaceId/change-requests/:crId/reapply
  registerOne('reapply');
}
