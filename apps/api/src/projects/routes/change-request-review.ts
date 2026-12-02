/**
 * Review v2 actions on one change request, a person's only:
 *
 * - `POST /v1/workspaces/:workspaceId/change-requests/:crId/reply` (C5): one
 *   prompt to the change's origin session. `ask` needs `project.gitops.read`;
 *   `changes` needs `project.review.act`, as the existing Ask for changes.
 * - `PATCH /v1/workspaces/:workspaceId/change-requests/:crId/risk` (C9): the
 *   person's own risk level for the current head. `project.gitops.merge`.
 *
 * Person-only by the revert route's rule (`isPersonCaller`): a browser
 * session or an unscoped personal key; any other credential gets 403
 * `agent_human_only_action`.
 */
import { createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import type { AppEnv } from '../../types';
import { PROJECT_ACTIONS } from '../../iam';
import { actorOf } from '../../iam/actor';
import { assertAgentScope, isProjectSessionPrincipal } from '../../iam/agent-scope';
import { buildDenialError } from '../../iam/denial-message';
import { auth, errors, json, lenientBody } from '../../openapi';
import { readJsonObject } from '../../shared/http-body';
import { workspaceIdParam } from '../../shared/route-params';
import { CR_REPLY_INVALID, parseReplyInput, sendChangeRequestReply } from '../change-request-reply';
import {
  CR_RISK_OVERRIDE_REFUSED,
  decideRiskOverride,
  parseRiskOverrideInput,
  writeRiskOverride,
} from '../change-request-risk-override';
import { getCrById } from '../change-requests';
import { assertProjectCapability, loadProjectForUser } from '../lib/access';
import { projectsApp } from '../lib/app';
import { projectReadView } from '../lib/project-read-view';
import { changeRequestToReviewItem } from '../review-adapters';
import { displayNameOf } from '../review-policy-view';
import { isPersonCaller } from './review-policy';

type LoadedProject = NonNullable<Awaited<ReturnType<typeof loadProjectForUser>>>;

const AnchorSchema = z.object({
  path: z.string(),
  page: z.number().int().optional(),
  slide: z.number().int().optional(),
  sheet: z.string().optional(),
  cell: z.string().optional(),
  line: z.number().int().optional(),
  note: z.string().max(500),
});

/** The person behind the request, or a 403 thrown. */
async function assertPerson(c: Context<AppEnv>, loaded: LoadedProject, action: string) {
  const actor = await actorOf(c, loaded.row.accountId);
  if (!isPersonCaller(isProjectSessionPrincipal(c), c.get('authType') as string | undefined, actor)) {
    throw buildDenialError(action, 'agent_human_only_action');
  }
  return actor;
}

/** The change when the caller may read it (its session's visibility), else null. */
async function readableChange(c: Context<AppEnv>, loaded: LoadedProject, crId: string) {
  const cr = await getCrById(crId, loaded.row.projectId);
  if (!cr) return null;
  const view = await projectReadView(c, loaded);
  return (await view.allows({ sessionId: cr.originSessionId, createdBy: cr.createdBy })) ? cr : null;
}

function registerReply(): void {
  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/change-requests/{crId}/reply',
      tags: ['change-requests'],
      summary: 'Reply to the agent of a change request',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string(), crId: z.string() }),
        body: {
          content: {
            'application/json': {
              schema: lenientBody({
                mode: z.enum(['ask', 'changes']).openapi({ description: '`ask`: a question. `changes`: Ask for changes (recorded in `requested_changes`).' }),
                text: z.string().min(1).max(4000),
                anchors: z.array(AnchorSchema).max(20).optional().openapi({ description: 'Notes pinned on outputs: a page, slide, sheet cell or line of a file.' }),
                client_message_id: z.string().max(128).optional().openapi({ description: 'Reuse it to retry safely: the same id answers the same prompt.' }),
              }),
            },
          },
        },
      },
      responses: {
        200: json(
          z.object({ sent: z.literal(true), session_id: z.string(), prompt_id: z.string(), deduped: z.boolean() }),
          'The prompt is queued in the origin session. 409 `CR_NO_SESSION` when the change has no session to reply to; 400 `CR_REPLY_INVALID`.',
        ),
        ...errors(400, 402, 403, 404, 409),
      },
    }),
    async (c: Context<AppEnv>) => {
      const projectId = workspaceIdParam(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      const parsed = parseReplyInput(await readJsonObject(c));
      if (!parsed.ok) return c.json({ error: parsed.error, code: CR_REPLY_INVALID }, 400);
      const action = parsed.input.mode === 'changes' ? PROJECT_ACTIONS.PROJECT_REVIEW_ACT : PROJECT_ACTIONS.PROJECT_GITOPS_READ;
      await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, action);
      assertAgentScope(c, action);
      const actor = await assertPerson(c, loaded, action);

      const cr = await readableChange(c, loaded, c.req.param('crId') ?? '');
      if (!cr) return c.json({ error: 'Change request not found' }, 404);
      const outcome = await sendChangeRequestReply({ userId: actor.userId, accountId: loaded.row.accountId, cr, input: parsed.input });
      if (!outcome.ok) return c.json(outcome.body, outcome.status);
      return c.json(outcome.body);
    },
  );
}

function registerRiskOverride(): void {
  projectsApp.openapi(
    createRoute({
      method: 'patch',
      path: '/{workspaceId}/change-requests/{crId}/risk',
      tags: ['change-requests'],
      summary: 'Set the risk level of a change request',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string(), crId: z.string() }),
        body: {
          content: {
            'application/json': {
              schema: lenientBody({
                level: z.enum(['low', 'medium', 'high']),
                note: z.string().max(500).optional(),
              }),
            },
          },
        },
      },
      responses: {
        200: json(
          z.object({ review_item: z.any() }),
          'The change as a review item, with `risk` = the level set and `detail.risk_override`. Holds until the next push. Raising is always allowed; lowering only for a change to documents, tables and images with no secret, grant, kortix.yaml or incomplete scan, else 409 `CR_RISK_OVERRIDE_REFUSED` with `reason`.',
        ),
        ...errors(400, 403, 404, 409),
      },
    }),
    async (c: Context<AppEnv>) => {
      const projectId = workspaceIdParam(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_GITOPS_MERGE);
      assertAgentScope(c, PROJECT_ACTIONS.PROJECT_GITOPS_MERGE);
      const actor = await assertPerson(c, loaded, PROJECT_ACTIONS.PROJECT_GITOPS_MERGE);
      const input = parseRiskOverrideInput(await readJsonObject(c));
      if (!input.ok) return c.json({ error: input.error, code: 'CR_RISK_OVERRIDE_INVALID' }, 400);

      const cr = await readableChange(c, loaded, c.req.param('crId') ?? '');
      if (!cr) return c.json({ error: 'Change request not found' }, 404);
      if (cr.status !== 'open' || !cr.headCommitSha) {
        return c.json({ error: `Cannot set the risk of a ${cr.status} change request`, code: 'CR_NOT_OPEN', status: cr.status }, 409);
      }
      const decision = decideRiskOverride(cr.metadata, cr.headCommitSha, input.level);
      if (!decision.ok) {
        return c.json({ error: decision.error, code: CR_RISK_OVERRIDE_REFUSED, reason: decision.reason, reasons: decision.codes }, 409);
      }
      const row = await writeRiskOverride(cr.crId, projectId, {
        level: input.level,
        by: actor.userId,
        by_name: await displayNameOf(actor.userId),
        at: new Date().toISOString(),
        note: input.note,
        head_sha: cr.headCommitSha,
      });
      if (!row) {
        return c.json({ error: 'The change moved while you set its risk. Look again and retry.', code: 'CR_HEAD_MOVED' }, 409);
      }
      return c.json({ review_item: changeRequestToReviewItem(row) });
    },
  );
}

export function registerChangeRequestReviewRoutes(): void {
  // POST /v1/workspaces/:workspaceId/change-requests/:crId/reply
  registerReply();
  // PATCH /v1/workspaces/:workspaceId/change-requests/:crId/risk
  registerRiskOverride();
}
