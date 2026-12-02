/**
 * The workspace review policy (review system C4): reminders, dismissal of
 * changes that waited too long, and the low-risk auto-merge rule.
 *
 * - `GET  /v1/workspaces/:workspaceId/review-policy` — `project.gitops.read`.
 * - `PATCH /v1/workspaces/:workspaceId/review-policy` — `project.gitops.merge`,
 *   a person only (`actsAsFullIdentity`, as the revert route): any other
 *   credential gets 403 `agent_human_only_action`. Turning `auto_merge` on records
 *   the caller as the person who set the rule (`enabled_by`, `enabled_at`).
 *   400 `REVIEW_POLICY_INVALID` names the key it refused.
 *
 * Both answer `{ review_policy }` (`ReviewPolicyView`).
 */
import { createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import type { AppEnv } from '../../types';
import { PROJECT_ACTIONS } from '../../iam';
import { actorOf, type Actor } from '../../iam/actor';
import { assertAgentScope, isProjectSessionPrincipal } from '../../iam/agent-scope';
import { buildDenialError } from '../../iam/denial-message';
import { actsAsFullIdentity } from '../../iam/person-credential';
import { auth, errors, json, lenientBody } from '../../openapi';
import { readJsonObject } from '../../shared/http-body';
import { workspaceIdParam } from '../../shared/route-params';
import { assertProjectCapability, loadProjectForUser } from '../lib/access';
import { projectsApp } from '../lib/app';
import { parseReviewPolicyPatch, type ReviewPolicyPatch } from '../review-policy';
import { readReviewPolicyView, writeReviewPolicyAsPerson } from '../review-policy-view';
import {
  PERSONAL_RULE_ID,
  PERSONAL_RULES_MAX,
  deletePersonalRule,
  parsePersonalRuleInput,
  readPersonalRules,
  upsertPersonalRule,
} from '../review-personal-rules';

export const REVIEW_POLICY_INVALID = 'REVIEW_POLICY_INVALID';

/** A body the route accepts, or the 400 it answers. Pure. */
export function reviewPolicyBodyResult(
  body: unknown,
): { ok: true; patch: ReviewPolicyPatch } | { ok: false; status: 400; body: { error: string; code: typeof REVIEW_POLICY_INVALID } } {
  const parsed = parseReviewPolicyPatch(body);
  if (parsed.ok) {
    if (Object.keys(parsed.patch).length === 0) {
      return { ok: false, status: 400, body: { error: 'Name at least one review policy setting to change.', code: REVIEW_POLICY_INVALID } };
    }
    return parsed;
  }
  return { ok: false, status: 400, body: { error: parsed.error, code: REVIEW_POLICY_INVALID } };
}

/**
 * The person's full identity, by the revert route's rule (`actsAsFullIdentity`):
 * a browser session or an unscoped personal access token, and not a project
 * session token. An agent session, a service account, a project-bound PAT, a
 * workspace key and a third-party OAuth token are refused. Pure.
 */
export function isPersonCaller(sessionPrincipal: boolean, authType: string | undefined, actor: Actor): boolean {
  return !sessionPrincipal && actsAsFullIdentity(authType, actor);
}

const policySchema = z.object({
  reminders: z.boolean(),
  stale_dismiss_days: z.number().int().nullable(),
  auto_merge: z.enum(['off', 'low_risk']),
  auto_merge_grace_minutes: z.number().int(),
  enabled_by: z.string().nullable(),
  enabled_by_name: z.string().nullable(),
  enabled_at: z.string().nullable(),
  auto_merge_stopped: z.object({ reason: z.string(), at: z.string() }).nullable(),
});

const RESPONSE = json(z.object({ review_policy: policySchema }), '`{ review_policy }`: the effective policy, who set the auto-merge rule and why Kortix stopped it, if it did.');

export function registerReviewPolicyRoutes(): void {
  // GET /v1/workspaces/:workspaceId/review-policy
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/review-policy',
      tags: ['change-requests'],
      summary: 'Read the review policy',
      ...auth,
      request: { params: z.object({ workspaceId: z.string() }) },
      responses: { 200: RESPONSE, ...errors(403, 404) },
    }),
    async (c: Context<AppEnv>) => {
      const projectId = workspaceIdParam(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_GITOPS_READ);
      assertAgentScope(c, PROJECT_ACTIONS.PROJECT_GITOPS_READ);
      const view = await readReviewPolicyView(projectId);
      if (!view) return c.json({ error: 'Not found' }, 404);
      return c.json({ review_policy: view });
    },
  );

  // PATCH /v1/workspaces/:workspaceId/review-policy
  projectsApp.openapi(
    createRoute({
      method: 'patch',
      path: '/{workspaceId}/review-policy',
      tags: ['change-requests'],
      summary: 'Change the review policy',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
        body: {
          content: {
            'application/json': {
              schema: lenientBody({
                reminders: z.boolean().optional(),
                stale_dismiss_days: z.number().int().nullable().optional().openapi({ description: 'Null never dismisses; else 1 to 365.' }),
                auto_merge: z.enum(['off', 'low_risk']).optional().openapi({
                  description:
                    '`low_risk`: a change Kortix rates low risk merges by itself after the grace period, as the caller (needs the `review_automation` flag). `off` stops it from the next tick.',
                }),
                auto_merge_grace_minutes: z.number().int().optional().openapi({ description: '0 to 10080. Default 60.' }),
              }),
            },
          },
        },
      },
      responses: { 200: RESPONSE, ...errors(400, 403, 404) },
    }),
    async (c: Context<AppEnv>) => {
      const projectId = workspaceIdParam(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_GITOPS_MERGE);
      assertAgentScope(c, PROJECT_ACTIONS.PROJECT_GITOPS_MERGE);
      // A person's decision: an agent never sets what Kortix merges by itself.
      const actor = await actorOf(c, loaded.row.accountId);
      if (!isPersonCaller(isProjectSessionPrincipal(c), c.get('authType') as string | undefined, actor)) {
        throw buildDenialError(PROJECT_ACTIONS.PROJECT_GITOPS_MERGE, 'agent_human_only_action');
      }

      const result = reviewPolicyBodyResult(await readJsonObject(c));
      if (!result.ok) return c.json(result.body, result.status);
      const view = await writeReviewPolicyAsPerson(projectId, result.patch, actor.userId);
      if (!view) return c.json({ error: 'Not found' }, 404);
      return c.json({ review_policy: view });
    },
  );

  registerPersonalRuleRoutes();
}

const ruleSchema = z.object({
  id: z.string(),
  kind: z.literal('auto_merge_path'),
  path_prefix: z.string(),
  file_kinds: z.array(z.string()),
  enabled: z.boolean(),
  source: z.enum(['you', 'learned', 'suggested']),
  created_at: z.string(),
});
const RULES_RESPONSE = json(
  z.object({ rules: z.array(ruleSchema) }),
  '`{ rules }`: the caller\'s own review rules, oldest first. A rule lets changes to documents, tables and images in one folder merge automatically for changes the caller started; the auto-merge rule of the workspace still applies.',
);

/** The caller as a person, or a 403 thrown. Rules are a person's own. */
async function personFor(c: Context<AppEnv>, accountId: string, action: string) {
  const actor = await actorOf(c, accountId);
  if (!isPersonCaller(isProjectSessionPrincipal(c), c.get('authType') as string | undefined, actor)) {
    throw buildDenialError(action, 'agent_human_only_action');
  }
  return actor;
}

/**
 * The caller's own review rules (review v2 C8). `project.gitops.read`, a
 * person only. Each person reads and writes only their own list.
 */
function registerPersonalRuleRoutes(): void {
  // GET /v1/workspaces/:workspaceId/review-policy/me
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/review-policy/me',
      tags: ['change-requests'],
      summary: 'Read your review rules',
      ...auth,
      request: { params: z.object({ workspaceId: z.string() }) },
      responses: { 200: RULES_RESPONSE, ...errors(403, 404) },
    }),
    async (c: Context<AppEnv>) => {
      const projectId = workspaceIdParam(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_GITOPS_READ);
      assertAgentScope(c, PROJECT_ACTIONS.PROJECT_GITOPS_READ);
      const actor = await personFor(c, loaded.row.accountId, PROJECT_ACTIONS.PROJECT_GITOPS_READ);
      const rules = await readPersonalRules(projectId, actor.userId);
      if (!rules) return c.json({ error: 'Not found' }, 404);
      return c.json({ rules });
    },
  );

  // PUT /v1/workspaces/:workspaceId/review-policy/me/rules/:ruleId
  projectsApp.openapi(
    createRoute({
      method: 'put',
      path: '/{workspaceId}/review-policy/me/rules/{ruleId}',
      tags: ['change-requests'],
      summary: 'Create or replace one of your review rules',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string(), ruleId: z.string() }),
        body: {
          content: {
            'application/json': {
              schema: lenientBody({
                kind: z.literal('auto_merge_path').optional(),
                path_prefix: z.string().openapi({ description: 'A folder, e.g. `docs/`. Never a folder that runs, configures or steers an agent.' }),
                file_kinds: z.array(z.string()).openapi({ description: 'Document, table and image kinds, e.g. `["md","csv"]`.' }),
                enabled: z.boolean().optional(),
                source: z.enum(['you', 'learned', 'suggested']).optional(),
              }),
            },
          },
        },
      },
      responses: { 200: RULES_RESPONSE, ...errors(400, 403, 404, 409) },
    }),
    async (c: Context<AppEnv>) => {
      const projectId = workspaceIdParam(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_GITOPS_READ);
      assertAgentScope(c, PROJECT_ACTIONS.PROJECT_GITOPS_READ);
      const actor = await personFor(c, loaded.row.accountId, PROJECT_ACTIONS.PROJECT_GITOPS_READ);
      const ruleId = c.req.param('ruleId') ?? '';
      if (!PERSONAL_RULE_ID.test(ruleId)) return c.json({ error: 'A rule id is 1 to 64 letters, digits, - or _.', code: 'REVIEW_RULE_INVALID' }, 400);
      const parsed = parsePersonalRuleInput(await readJsonObject(c));
      if (!parsed.ok) return c.json({ error: parsed.error, code: 'REVIEW_RULE_INVALID' }, 400);
      const existing = await readPersonalRules(projectId, actor.userId);
      if (!existing) return c.json({ error: 'Not found' }, 404);
      if (!existing.some((rule) => rule.id === ruleId) && existing.length >= PERSONAL_RULES_MAX) {
        return c.json({ error: `You have ${PERSONAL_RULES_MAX} review rules, the limit. Remove one first.`, code: 'REVIEW_RULES_LIMIT' }, 409);
      }
      const rules = await upsertPersonalRule(projectId, actor.userId, ruleId, parsed.rule);
      if (!rules) return c.json({ error: 'Not found' }, 404);
      return c.json({ rules });
    },
  );

  // DELETE /v1/workspaces/:workspaceId/review-policy/me/rules/:ruleId
  projectsApp.openapi(
    createRoute({
      method: 'delete',
      path: '/{workspaceId}/review-policy/me/rules/{ruleId}',
      tags: ['change-requests'],
      summary: 'Remove one of your review rules',
      ...auth,
      request: { params: z.object({ workspaceId: z.string(), ruleId: z.string() }) },
      responses: { 200: RULES_RESPONSE, ...errors(403, 404) },
    }),
    async (c: Context<AppEnv>) => {
      const projectId = workspaceIdParam(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_GITOPS_READ);
      assertAgentScope(c, PROJECT_ACTIONS.PROJECT_GITOPS_READ);
      const actor = await personFor(c, loaded.row.accountId, PROJECT_ACTIONS.PROJECT_GITOPS_READ);
      const result = await deletePersonalRule(projectId, actor.userId, c.req.param('ruleId') ?? '');
      if (!result) return c.json({ error: 'Not found' }, 404);
      if (!result.removed) return c.json({ error: 'Rule not found', code: 'REVIEW_RULE_NOT_FOUND' }, 404);
      return c.json({ rules: result.rules });
    },
  );
}
