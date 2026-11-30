import { formatUsdAsCredits } from '@kortix/shared';

// The pure rules of a gateway budget: which requests it counts, its period,
// and the words of its refusal. No I/O here; budgets.ts reads the rows and the
// spend, budget-spend.ts sums the spend these filters describe.
//
// A budget counts the requests that match ALL of its targets (null matches
// every value). `per` makes it an "each" budget: the limit applies to each
// member, session, agent, trigger or model separately, so the request's own
// value of that dimension is bound into the filter.

export const BUDGET_PERIODS = ['hour', 'day', 'week', 'month', 'total'] as const;
export type Period = (typeof BUDGET_PERIODS)[number];

export const BUDGET_PER = ['member', 'session', 'agent', 'trigger', 'model'] as const;
export type BudgetPer = (typeof BUDGET_PER)[number];

/**
 * What started the requests' session (kortix.gateway_session_source):
 * `unattributed` is a request outside any session (a gateway key called directly).
 */
export const BUDGET_SOURCES = ['member', 'trigger', 'channel', 'api', 'system', 'unattributed'] as const;
export type BudgetSource = (typeof BUDGET_SOURCES)[number];

export interface BudgetRule {
  budgetId: string;
  scope: 'project' | 'member';
  /** The member target (scope 'member'). */
  subjectUserId: string | null;
  limitUsd: number;
  period: Period;
  action: 'block' | 'warn';
  model: string | null;
  agent: string | null;
  trigger: string | null;
  source: string | null;
  sessionId: string | null;
  keyId: string | null;
  per: BudgetPer | null;
}

/** One request as the budget check sees it. null = the request has no such value. */
export interface BudgetRequest {
  userId: string | null;
  keyId: string | null;
  sessionId: string | null;
  /** The routed or served model, as a wire id. null before the route is known. */
  model: string | null;
  agent: string | null;
  trigger: string | null;
  source: string | null;
}

/** The exact set of requests one budget counts for one request. */
export interface SpendFilter {
  actor?: string;
  key?: string;
  session?: string;
  model?: string;
  agent?: string;
  trigger?: string;
  source?: string;
}

/** `kortix/<id>` and `<id>` name the same model. */
export function sameModelId(model: string): string {
  return model.startsWith('kortix/') ? model.slice('kortix/'.length) : model;
}

/** The budget names a model, so it is decided once the route names one. */
export function budgetNeedsModel(rule: Pick<BudgetRule, 'model' | 'per'>): boolean {
  return rule.model !== null || rule.per === 'model';
}

/** The budget reads the session's agent, trigger or source. */
export function budgetNeedsSessionAttributes(rule: Pick<BudgetRule, 'agent' | 'trigger' | 'source' | 'per'>): boolean {
  return rule.agent !== null || rule.trigger !== null || rule.source !== null || rule.per === 'agent' || rule.per === 'trigger';
}

const PER_DIMENSION: Record<BudgetPer, keyof SpendFilter> = {
  member: 'actor',
  session: 'session',
  agent: 'agent',
  trigger: 'trigger',
  model: 'model',
};

const PER_REQUEST_VALUE: Record<BudgetPer, keyof BudgetRequest> = {
  member: 'userId',
  session: 'sessionId',
  agent: 'agent',
  trigger: 'trigger',
  model: 'model',
};

/**
 * The spend filter of `rule` for `request`, or null when the budget does not
 * count this request: a target differs, or the request has no value for a
 * target or for the `per` dimension.
 */
export function bindBudget(rule: BudgetRule, request: BudgetRequest): SpendFilter | null {
  const filter: SpendFilter = {};
  const pairs: Array<[keyof SpendFilter, string | null, string | null]> = [
    ['actor', rule.scope === 'member' ? rule.subjectUserId : null, request.userId],
    ['key', rule.keyId, request.keyId],
    ['session', rule.sessionId, request.sessionId],
    ['model', rule.model, request.model],
    ['agent', rule.agent, request.agent],
    ['trigger', rule.trigger, request.trigger],
    ['source', rule.source, request.source],
  ];
  for (const [dimension, target, value] of pairs) {
    if (target === null) continue;
    if (value === null) return null;
    const matches = dimension === 'model' ? sameModelId(target) === sameModelId(value) : target === value;
    if (!matches) return null;
    filter[dimension] = dimension === 'model' ? sameModelId(target) : target;
  }
  if (rule.per) {
    const value = request[PER_REQUEST_VALUE[rule.per]];
    if (value === null) return null;
    filter[PER_DIMENSION[rule.per]] = rule.per === 'model' ? sameModelId(value) : value;
  }
  return filter;
}

/** The value the `per` dimension is bound to in `filter`, for reservations and alerts. */
export function perValue(rule: Pick<BudgetRule, 'per'>, filter: SpendFilter): string | null {
  return rule.per ? (filter[PER_DIMENSION[rule.per]] ?? null) : null;
}

/**
 * Where a `total` budget starts counting: 2026-10-01 00:00 UTC, the first day
 * the per-budget spend totals cover (gateway_spend_rollup is backfilled from
 * it, migration 20261130194543980). Every read path of a `total` budget, the
 * rollup and the log rows alike, starts here, so a total means the same on
 * each: all spend since spend tracking began.
 */
export const SPEND_TRACKING_START = new Date(Date.UTC(2026, 9, 1));

/**
 * The first instant of a budget's current period: the UTC hour, UTC midnight,
 * the Monday of a week, the 1st of a month. `total`: SPEND_TRACKING_START.
 */
export function startOfBudgetPeriod(period: Period, now: Date = new Date()): Date {
  if (period === 'total') return new Date(SPEND_TRACKING_START);
  if (period === 'hour') {
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours()));
  }
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  if (period === 'week') start.setUTCDate(start.getUTCDate() - ((start.getUTCDay() + 6) % 7));
  if (period === 'month') start.setUTCDate(1);
  return start;
}

/** When the current period ends and its spend starts again from 0. null for `total`: it never resets. */
export function budgetPeriodResetsAt(period: Period, now: Date = new Date()): Date | null {
  if (period === 'total') return null;
  const next = startOfBudgetPeriod(period, now);
  if (period === 'hour') next.setUTCHours(next.getUTCHours() + 1);
  else if (period === 'month') next.setUTCMonth(next.getUTCMonth() + 1);
  else next.setUTCDate(next.getUTCDate() + (period === 'week' ? 7 : 1));
  return next;
}

const quote = (value: string) => `"${value.length > 64 ? `${value.slice(0, 61)}...` : value}"`;
const SOURCE_WORDS: Record<string, string> = {
  member: 'Chat',
  trigger: 'Trigger',
  channel: 'Channel',
  api: 'API',
  system: 'System',
  unattributed: 'Direct gateway',
};

/**
 * Who a budget limits, as the words before "budget": `Agent "newsletter"`,
 * `Your`, `This session's`, `Workspace`. With a `filter` (a refusal), a `per`
 * budget names the value it was bound to; without one (a listing) the limit
 * text says "each <per>".
 */
export function budgetSubject(rule: BudgetRule, filter?: SpendFilter): string {
  const bound = (per: BudgetPer) => (rule.per === per && filter ? filter[PER_DIMENSION[per]] : undefined);
  const session = rule.sessionId ?? bound('session');
  const parts: string[] = [];
  const agent = rule.agent ?? bound('agent');
  const trigger = rule.trigger ?? bound('trigger');
  const model = rule.model ?? bound('model');
  if (agent) parts.push(`agent ${quote(agent)}`);
  if (trigger) parts.push(`trigger ${quote(trigger)}`);
  if (rule.source) parts.push(`${(SOURCE_WORDS[rule.source] ?? rule.source).toLowerCase()} requests`);
  if (model) parts.push(`model ${quote(model)}`);
  if (rule.keyId) parts.push(`gateway key ${quote(rule.keyId.slice(0, 8))}`);
  const member = rule.scope === 'member' || bound('member') !== undefined;
  if (session && !parts.length && !member) return rule.sessionId ? `Session ${quote(session.slice(0, 12))}` : "This session's";
  if (session) parts.push(`session ${quote(session.slice(0, 12))}`);
  if (member) return parts.length ? `Your ${parts.join(', ')}` : 'Your';
  if (!parts.length) return 'Workspace';
  const text = parts.join(', ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** `2,000 credits/day`, `500 credits total, each session`. */
export function budgetLimitText(rule: Pick<BudgetRule, 'limitUsd' | 'period' | 'per'>): string {
  const period = rule.period === 'total' ? ' total' : `/${rule.period}`;
  const each = rule.per ? `, each ${rule.per}` : '';
  return `${formatUsdAsCredits(rule.limitUsd)} credits${period}${each}`;
}

/** `It resets at 00:00 UTC.`, `It resets on 2026-12-01 at 00:00 UTC.`, `It never resets.` */
export function budgetResetText(period: Period, now: Date = new Date()): string {
  const resetsAt = budgetPeriodResetsAt(period, now);
  if (!resetsAt) return 'It never resets.';
  const iso = resetsAt.toISOString();
  const clock = iso.slice(11, 16);
  if (period === 'hour' || period === 'day') return `It resets at ${clock} UTC.`;
  return `It resets on ${iso.slice(0, 10)} at ${clock} UTC.`;
}

/**
 * The refusal (block) or warning (warn) a caller reads, in credits:
 * `Agent "newsletter" budget (2,000 credits/day) is used up. It resets at 00:00 UTC.`
 */
export function budgetExhaustedMessage(rule: BudgetRule, filter: SpendFilter | undefined, now: Date = new Date()): string {
  return `${budgetSubject(rule, filter)} budget (${budgetLimitText(rule)}) is used up. ${budgetResetText(rule.period, now)}`;
}

/** A row of gateway_budgets as a rule. Unknown enum text falls back to the safe default. */
export function budgetRuleFromRow(row: {
  budgetId: string;
  scope: string;
  subjectUserId: string | null;
  limitUsd: string | number;
  period: string;
  action: string;
  targetModel?: string | null;
  targetAgent?: string | null;
  targetTrigger?: string | null;
  targetSource?: string | null;
  targetSessionId?: string | null;
  targetKeyId?: string | null;
  per?: string | null;
}): BudgetRule {
  return {
    budgetId: row.budgetId,
    scope: row.scope === 'member' ? 'member' : 'project',
    subjectUserId: row.scope === 'member' ? row.subjectUserId : null,
    limitUsd: Number(row.limitUsd),
    period: (BUDGET_PERIODS as readonly string[]).includes(row.period) ? (row.period as Period) : 'month',
    action: row.action === 'warn' ? 'warn' : 'block',
    model: row.targetModel ? sameModelId(row.targetModel) : null,
    agent: row.targetAgent ?? null,
    trigger: row.targetTrigger ?? null,
    source: row.targetSource ?? null,
    sessionId: row.targetSessionId ?? null,
    keyId: row.targetKeyId ?? null,
    per: row.per && (BUDGET_PER as readonly string[]).includes(row.per) ? (row.per as BudgetPer) : null,
  };
}

/**
 * Why a budget definition is contradictory, or null. A `per` dimension that a
 * target already fixes counts one value only, so "each" means nothing there.
 */
export function budgetDefinitionError(rule: Pick<BudgetRule, 'scope' | 'subjectUserId' | 'model' | 'agent' | 'trigger' | 'source' | 'sessionId' | 'per' | 'limitUsd'>): string | null {
  if (!(rule.limitUsd > 0)) return 'The limit must be more than 0 credits.';
  if (rule.scope === 'member' && !rule.subjectUserId) return 'A member budget needs subject_user_id.';
  if (rule.source !== null && !(BUDGET_SOURCES as readonly string[]).includes(rule.source)) {
    return `source must be one of ${BUDGET_SOURCES.join(', ')}.`;
  }
  const fixed: Record<BudgetPer, boolean> = {
    member: rule.scope === 'member',
    session: rule.sessionId !== null,
    agent: rule.agent !== null,
    trigger: rule.trigger !== null,
    model: rule.model !== null,
  };
  if (rule.per && fixed[rule.per]) return `per "${rule.per}" cannot be combined with a ${rule.per} target: the target already names one ${rule.per}.`;
  return null;
}
