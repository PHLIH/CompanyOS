import { createRoute, z } from '@hono/zod-openapi';
import { auth, errors, json } from '../../openapi';
import { PROJECT_ACTIONS } from '../../iam/actions';
import { assertProjectCapability, loadProjectForUser, lookupEmailsByUserIds, projectCapabilityAllowed } from '../lib/access';
import { projectsApp } from '../lib/app';
import { projectReadView } from '../lib/project-read-view';
import { budgetSpends, monthToDateGatewaySpend } from '../../llm-gateway/budgets';
import { BUDGET_PER, BUDGET_PERIODS, BUDGET_SOURCES, budgetLimitText, budgetRuleFromRow, budgetSubject } from '../../llm-gateway/budget-rules';
import {
  type BudgetDefinition,
  BudgetError,
  type BudgetRow,
  createBudget,
  deleteBudget,
  listBudgets,
  updateBudget,
  upsertBudget,
} from '../../llm-gateway/budget-store';

const Params = z.object({ workspaceId: z.string() });
const target = z.string().trim().max(200).nullable().optional();

/** Every field a budget write may carry. Absent = the default (create) or the stored value (update by id). */
const BudgetFields = z.object({
  scope: z.enum(['project', 'member']).optional(),
  subject_user_id: z.string().uuid().nullable().optional(),
  limit_usd: z.number().positive().max(10_000_000),
  period: z.enum(BUDGET_PERIODS).optional(),
  action: z.enum(['block', 'warn']).optional(),
  model: target,
  agent: target,
  trigger: target,
  source: z.enum(BUDGET_SOURCES).nullable().optional(),
  session_id: target,
  key_id: z.string().uuid().nullable().optional(),
  per: z.enum(BUDGET_PER).nullable().optional(),
});
const PutBody = BudgetFields.partial({ limit_usd: true }).extend({ budget_id: z.string().uuid().optional() });
type Fields = z.infer<typeof PutBody>;

function definitionOf(body: Fields): BudgetDefinition {
  const scope = body.scope ?? (body.subject_user_id ? 'member' : 'project');
  return {
    scope,
    subjectUserId: scope === 'member' ? (body.subject_user_id ?? null) : null,
    limitUsd: body.limit_usd ?? 0,
    period: body.period ?? 'month',
    action: body.action ?? 'block',
    model: body.model ?? null,
    agent: body.agent ?? null,
    trigger: body.trigger ?? null,
    source: body.source ?? null,
    sessionId: body.session_id ?? null,
    keyId: body.key_id ?? null,
    per: body.per ?? null,
  };
}

/** Only the fields the body names, for an update by id. */
function patchOf(body: Fields): Partial<BudgetDefinition> {
  const patch: Partial<BudgetDefinition> = {};
  if (body.scope !== undefined) patch.scope = body.scope;
  if (body.subject_user_id !== undefined) patch.subjectUserId = body.subject_user_id;
  if (body.limit_usd !== undefined) patch.limitUsd = body.limit_usd;
  if (body.period !== undefined) patch.period = body.period;
  if (body.action !== undefined) patch.action = body.action;
  if (body.model !== undefined) patch.model = body.model;
  if (body.agent !== undefined) patch.agent = body.agent;
  if (body.trigger !== undefined) patch.trigger = body.trigger;
  if (body.source !== undefined) patch.source = body.source;
  if (body.session_id !== undefined) patch.sessionId = body.session_id;
  if (body.key_id !== undefined) patch.keyId = body.key_id;
  if (body.per !== undefined) patch.per = body.per;
  return patch;
}

/** The budget as GET lists it: the original fields, then its targets, meter and words. */
function budgetResponse(
  row: BudgetRow,
  spend: Awaited<ReturnType<typeof budgetSpends>>[number],
  emails: Map<string, string | null>,
  viewer: { userId: string; full: boolean },
) {
  const rule = budgetRuleFromRow(row);
  const member = row.subjectUserId ? (emails.get(row.subjectUserId) ?? null) : null;
  // `top` names members, sessions, agents and triggers: a manager reads it; a
  // member reads only their own row of an "each member" budget, and no other.
  const top = viewer.full
    ? spend.top
    : rule.per === 'member'
      ? spend.top?.filter((entry) => entry.value === viewer.userId)
      : undefined;
  const subject = budgetSubject(rule);
  return {
    budget_id: row.budgetId,
    scope: row.scope,
    subject_user_id: row.subjectUserId,
    subject_email: member,
    limit_usd: Number(row.limitUsd),
    period: row.period,
    action: row.action,
    spent_usd: top && !viewer.full && rule.per === 'member' ? (top[0]?.spentUsd ?? 0) : spend.spentUsd,
    period_start: spend.periodStart.toISOString(),
    ...(spend.resetsAt ? { resets_at: spend.resetsAt.toISOString() } : {}),
    model: rule.model,
    agent: rule.agent,
    trigger: rule.trigger,
    source: rule.source,
    session_id: rule.sessionId,
    key_id: rule.keyId,
    per: rule.per,
    origin: row.origin === 'declared' ? 'declared' : 'runtime',
    // `Agent "newsletter" budget (2,000 credits/day)`: the words the refusal uses.
    label: `${rule.scope === 'member' ? subject.replace(/^Your/, member ?? 'Member') : subject} budget (${budgetLimitText(rule)})`,
    ...(top ? { top: top.map((entry) => ({ value: entry.value, spent_usd: entry.spentUsd })) } : {}),
  };
}

type Caller = { projectId: string; userId: string; accountId: string };

async function writer(c: Parameters<typeof loadProjectForUser>[0], projectId: string): Promise<Caller | { status: 403 | 404; body: { error: string } }> {
  const loaded = await loadProjectForUser(c, projectId, 'read');
  if (!loaded) return { status: 404, body: { error: 'Not found' } };
  const allowed = await projectCapabilityAllowed(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_GATEWAY_BUDGET_SET);
  if (!allowed) return { status: 403, body: { error: 'You do not have permission to set budgets' } };
  return { projectId, userId: loaded.userId, accountId: loaded.row.accountId };
}

function budgetFailure(err: unknown): { status: 400 | 404 | 409; body: { error: string; code: string } } {
  if (!(err instanceof BudgetError)) throw err;
  return { status: err.status, body: { error: err.message, code: err.code } };
}

export function registerGatewayBudgetRoutes(): void {
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/gateway/budgets',
      tags: ['gateway'],
      summary: 'List LLM gateway budgets',
      description:
        'Each budget with its targets (model, agent, trigger, source, session_id, key_id, member), `per` ("each" budget), period, action, origin (`declared` = kortix.yaml, read-only) and its spend this period. An "each" budget lists the values with the most spend in `top`; its `spent_usd` is the highest one. A `total` budget has no `resets_at`.',
      ...auth,
      request: { params: Params },
      responses: { 200: json(z.any(), 'Gateway budgets + per-member spend'), ...errors(404) },
    }),
    async (c) => {
      const { workspaceId: projectId } = c.req.valid('param');
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_GATEWAY_SPEND_READ);
      const now = new Date();
      // A non-manager reads the budgets of no member and their own, never
      // another member's id, email or spend.
      const { full } = await projectReadView(c, loaded);
      const budgets = await listBudgets(projectId, full ? null : loaded.userId);
      const [{ project: projectSpend, members: memberRows }, spends] = await Promise.all([
        monthToDateGatewaySpend(projectId, full ? null : loaded.userId, now),
        // The gate's own measure of each budget (KRTX-1725).
        budgetSpends(projectId, budgets, now),
      ]);
      const emails = await lookupEmailsByUserIds(
        [...memberRows.map((r) => r.userId), ...budgets.map((b) => b.subjectUserId)].filter((v): v is string => !!v),
      );
      return c.json({
        // Month-to-date, whatever the budgets' periods. A meter reads its own budget's `spent_usd`.
        project_spend: projectSpend,
        budgets: budgets.map((b, i) => budgetResponse(b, spends[i]!, emails, { userId: loaded.userId, full })),
        members: memberRows.map((r) => ({
          user_id: r.userId,
          email: r.userId ? (emails.get(r.userId) ?? null) : null,
          requests: r.requests,
          cost: r.cost,
          tokens: r.tokens,
        })),
      }, 200);
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/gateway/budgets',
      tags: ['gateway'],
      summary: 'Create an LLM gateway budget',
      description:
        'Creates a budget. Targets narrow it to the requests that match all of them: `model` (served model; `kortix/<id>` = `<id>`), `agent`, `trigger` (slug), `source` (member, trigger, channel, api, system, unattributed), `session_id`, `key_id`, and a member (`scope: member` + `subject_user_id`). `per` applies the limit to each member, session, agent, trigger or model separately. `period`: hour, day, week, month (UTC) or total (never resets).',
      ...auth,
      request: { params: Params, body: { content: { 'application/json': { schema: BudgetFields } } } },
      responses: { 201: json(z.object({ ok: z.boolean(), budget_id: z.string() }), 'Budget created'), ...errors(400, 403, 404, 409) },
    }),
    async (c) => {
      const { workspaceId: projectId } = c.req.valid('param');
      const who = await writer(c, projectId);
      if ('body' in who) return c.json(who.body, who.status);
      try {
        const budgetId = await createBudget(projectId, definitionOf(c.req.valid('json')), who.userId);
        return c.json({ ok: true, budget_id: budgetId }, 201);
      } catch (err) {
        const failure = budgetFailure(err);
        return c.json(failure.body, failure.status);
      }
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'put',
      path: '/{workspaceId}/gateway/budgets',
      tags: ['gateway'],
      summary: 'Set an LLM gateway budget',
      description:
        'With `budget_id`: changes the fields the body names on that budget. Without: updates the budget with the same scope, member, targets and `per` (the period is not part of the match), else creates one; `limit_usd` is then required. A budget declared in kortix.yaml answers 409 `budget_declared`.',
      ...auth,
      request: { params: Params, body: { content: { 'application/json': { schema: PutBody } } } },
      responses: { 200: json(z.object({ ok: z.boolean(), budget_id: z.string() }), 'Budget set'), ...errors(400, 403, 404, 409) },
    }),
    async (c) => {
      const { workspaceId: projectId } = c.req.valid('param');
      const who = await writer(c, projectId);
      if ('body' in who) return c.json(who.body, who.status);
      const body = c.req.valid('json');
      try {
        if (body.budget_id) {
          await updateBudget(projectId, body.budget_id, patchOf(body));
          return c.json({ ok: true, budget_id: body.budget_id }, 200);
        }
        if (body.limit_usd === undefined) return c.json({ error: 'limit_usd is required', code: 'invalid_budget' }, 400);
        const budgetId = await upsertBudget(projectId, definitionOf(body), who.userId);
        return c.json({ ok: true, budget_id: budgetId }, 200);
      } catch (err) {
        const failure = budgetFailure(err);
        return c.json(failure.body, failure.status);
      }
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'delete',
      path: '/{workspaceId}/gateway/budgets/{budgetId}',
      tags: ['gateway'],
      summary: 'Delete an LLM gateway budget',
      description: 'A budget declared in kortix.yaml answers 409 `budget_declared`: remove it from the file.',
      ...auth,
      request: { params: z.object({ workspaceId: z.string(), budgetId: z.string().uuid() }) },
      responses: { 200: json(z.object({ ok: z.boolean() }), 'Budget removed'), ...errors(403, 404, 409) },
    }),
    async (c) => {
      const { workspaceId: projectId, budgetId } = c.req.valid('param');
      const who = await writer(c, projectId);
      if ('body' in who) return c.json(who.body, who.status);
      try {
        await deleteBudget(projectId, budgetId);
      } catch (err) {
        const failure = budgetFailure(err);
        // A budget that is already gone is deleted: the original contract answered 200.
        if (failure.status === 404) return c.json({ ok: true }, 200);
        return c.json(failure.body, failure.status === 400 ? 409 : failure.status);
      }
      return c.json({ ok: true }, 200);
    },
  );
}
