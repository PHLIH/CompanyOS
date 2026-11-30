import { and, desc, eq, gte, sql } from 'drizzle-orm';
import { gatewayRequestLogs, gatewaySpendDaily, gatewaySpendPendingDays, projectSessions } from '@kortix/db';
import type { AuthedPrincipal } from '@kortix/llm-gateway';
import { alias } from 'drizzle-orm/pg-core';
import { db } from '../shared/db';
import { rowTotalSpendSql, totalSpendSql } from '../shared/llm-spend';
import { memoInRequest } from '../shared/request-memo';
import { sessionSourceKindSql, sessionTriggerSql } from '../shared/session-source';
import {
  type BudgetRequest,
  type BudgetRule,
  type Period,
  type SpendFilter,
  bindBudget,
  budgetExhaustedMessage,
  budgetNeedsModel,
  budgetNeedsSessionAttributes,
  budgetPeriodResetsAt,
  budgetRuleFromRow,
  budgetSubject,
  perValue,
  startOfBudgetPeriod,
} from './budget-rules';
import { type SpendDimension, spendByDimension, spendFor } from './budget-spend';
import { toWireModel } from './resolution/effective';
import { listBudgets } from './budget-store';

export type { Period } from './budget-rules';
export { budgetPeriodResetsAt, startOfBudgetPeriod } from './budget-rules';

/** A budget at or past 80% of its limit this period: who to tell (KRTX-1718). */
export interface BudgetCrossing {
  budgetId: string;
  /** The highest threshold reached; spend only grows within a period. */
  threshold: 80 | 100;
  scope: 'project' | 'member';
  subjectUserId: string | null;
  period: Period;
  action: 'block' | 'warn';
  limitUsd: number;
  spentUsd: number;
  /** Who the budget limits, in words (`Agent "newsletter"`, `Workspace`). */
  label?: string;
  /** An "each" budget: the member, session, agent, trigger or model that crossed. */
  perValue?: string | null;
}

export interface BudgetCheckResult {
  /** A 'block' budget is exhausted — the caller must deny the request. */
  exceeded: boolean;
  /** Human-readable reason when `exceeded` is true. */
  message?: string;
  /**
   * One or more 'warn' budgets are exhausted. Unlike `exceeded`, this never
   * blocks the request — it's a signal for the caller to log/notify so a
   * 'warn' budget isn't a silent no-op (it used to never even be queried).
   */
  warnings?: string[];
  /** Budgets at or past 80% this period, for the budget alerts. */
  crossings?: BudgetCrossing[];
}

export interface BudgetSpend {
  spentUsd: number;
  periodStart: Date;
  /** null for a `total` budget: it never resets. */
  resetsAt: Date | null;
  /** An "each" budget: the values with the most spend this period, most first. */
  top?: Array<{ value: string; spentUsd: number }>;
}

/** gateway_spend_daily's key for a log row with no actor. */
const NO_ACTOR = '00000000-0000-0000-0000-000000000000';
const utcDay = (d: Date) => d.toISOString().slice(0, 10);

/**
 * True when gateway_spend_daily is complete for every UTC day from `from`:
 * no day in gateway_spend_pending_days (the days before the trigger and the
 * day it was installed). Otherwise the readers sum gateway_request_logs.
 */
async function dailyTotalsComplete(from: Date): Promise<boolean> {
  const [pending] = await db
    .select({ day: gatewaySpendPendingDays.day })
    .from(gatewaySpendPendingDays)
    .where(gte(gatewaySpendPendingDays.day, utcDay(from)))
    .limit(1);
  return !pending;
}

type BudgetRowLike = Parameters<typeof budgetRuleFromRow>[0];

const PER_DIMENSION: Record<NonNullable<BudgetRule['per']>, SpendDimension> = {
  member: 'actor',
  session: 'session',
  agent: 'agent',
  trigger: 'trigger',
  model: 'model',
};
const PER_METER_VALUES = 5;

/** A budget's targets as a spend filter, with the `per` dimension left open. */
function targetFilter(rule: BudgetRule): SpendFilter {
  const filter: SpendFilter = {};
  if (rule.scope === 'member' && rule.subjectUserId) filter.actor = rule.subjectUserId;
  if (rule.keyId) filter.key = rule.keyId;
  if (rule.sessionId) filter.session = rule.sessionId;
  if (rule.model) filter.model = rule.model;
  if (rule.agent) filter.agent = rule.agent;
  if (rule.trigger) filter.trigger = rule.trigger;
  if (rule.source) filter.source = rule.source;
  return filter;
}

/**
 * Each budget's spend in its current period, in input order: the number
 * `checkBudget` compares with the limit. GET /gateway/budgets reports these
 * same numbers, so the meter and the gate cannot disagree (KRTX-1725). An
 * "each" budget (`per`) has no single number: its meter is the value with the
 * most spend, and `top` lists the values with the most spend.
 */
export async function budgetSpends(
  projectId: string,
  budgets: ReadonlyArray<BudgetRowLike>,
  now: Date = new Date(),
): Promise<BudgetSpend[]> {
  if (budgets.length === 0) return [];
  const rules = budgets.map((row) => budgetRuleFromRow(row));
  const plain = rules.map((rule, i) => ({ rule, i })).filter(({ rule }) => !rule.per);
  const sums = await spendFor(projectId, plain.map(({ rule }) => ({ period: rule.period, filter: targetFilter(rule) })), now);
  const spent = new Map(plain.map(({ i }, j) => [i, sums[j] ?? 0]));
  const tops = await Promise.all(
    rules.map((rule) => rule.per
      ? spendByDimension(projectId, { period: rule.period, filter: targetFilter(rule) }, PER_DIMENSION[rule.per], PER_METER_VALUES, now)
      : null),
  );
  return rules.map((rule, i) => {
    const top = tops[i];
    return {
      spentUsd: top ? (top[0]?.spentUsd ?? 0) : (spent.get(i) ?? 0),
      periodStart: startOfBudgetPeriod(rule.period, now),
      resetsAt: budgetPeriodResetsAt(rule.period, now),
      ...(top ? { top } : {}),
    };
  });
}

export interface MonthToDateGatewaySpend {
  project: { requests: number; cost: number };
  /** Per actor, most spend first. Rows without an actor are left out. */
  members: { userId: string; requests: number; cost: number; tokens: number }[];
}

/**
 * Month-to-date requests and total spend of a project, and per member. With
 * `onlyUserId`, `members` holds that member only; only `null` means every
 * member, so an empty id matches no row (fails closed). Reads gateway_spend_daily,
 * or the log rows while a day of the month is pending.
 */
export async function monthToDateGatewaySpend(
  projectId: string,
  onlyUserId: string | null,
  now: Date = new Date(),
): Promise<MonthToDateGatewaySpend> {
  const monthStart = startOfBudgetPeriod('month', now);
  if (await dailyTotalsComplete(monthStart)) {
    const d = gatewaySpendDaily;
    const rows = await db
      .select({
        userId: d.actorUserId,
        requests: sql<number>`sum(${d.requests})::int`,
        cost: sql<number>`sum(${d.totalCost})::float8`,
        tokens: sql<number>`sum(${d.tokens})::float8`,
        // The project totals over every actor row, as one exact numeric sum.
        projectRequests: sql<number>`(sum(sum(${d.requests})) over ())::int`,
        projectCost: sql<number>`(sum(sum(${d.totalCost})) over ())::float8`,
      })
      .from(d)
      .where(and(eq(d.projectId, projectId), gte(d.day, utcDay(monthStart))))
      .groupBy(d.actorUserId);
    const project = { requests: rows[0]?.projectRequests ?? 0, cost: rows[0]?.projectCost ?? 0 };
    const members = rows
      .filter((r) => r.userId !== NO_ACTOR && (onlyUserId === null || r.userId === onlyUserId))
      .map(({ userId, requests, cost, tokens }) => ({ userId, requests, cost, tokens }))
      .sort((a, b) => b.cost - a.cost);
    return { project, members };
  }

  const inMonth = and(eq(gatewayRequestLogs.projectId, projectId), gte(gatewayRequestLogs.createdAt, monthStart));
  const members = await db
    .select({
      userId: sql<string>`${gatewayRequestLogs.actorUserId}`,
      requests: sql<number>`count(*)::int`,
      // Budgets cap what a project SPENDS, so per-member spend here is the
      // same total-spend figure the budget gate enforces on — not the
      // Kortix-billed slice, which is 0 on every BYOK request.
      cost: totalSpendSql,
      tokens: sql<number>`coalesce(sum(${gatewayRequestLogs.inputTokens} + ${gatewayRequestLogs.outputTokens}), 0)::float8`,
    })
    .from(gatewayRequestLogs)
    .where(
      and(
        inMonth,
        onlyUserId !== null
          ? eq(gatewayRequestLogs.actorUserId, onlyUserId)
          : sql`${gatewayRequestLogs.actorUserId} is not null`,
      ),
    )
    .groupBy(gatewayRequestLogs.actorUserId)
    .orderBy(desc(totalSpendSql));
  const [project] = await db
    .select({ requests: sql<number>`count(*)::int`, cost: totalSpendSql })
    .from(gatewayRequestLogs)
    .where(inMonth);
  return { project: { requests: project?.requests ?? 0, cost: project?.cost ?? 0 }, members };
}

/**
 * Recompute one closed pending UTC day of gateway_spend_daily from the log
 * rows and take it off the pending list, in one transaction. Returns false
 * when no closed day is pending. A day counts as closed 10 minutes after UTC
 * midnight: a log row's created_at is its INSERT's start, and the audit pool
 * that runs the INSERT (DB_AUDIT_STATEMENT_TIMEOUT_MS, 10 s by default) ends
 * every INSERT long before that. `skip locked`
 * lets a second runner pass over a day in progress.
 */
export async function settleGatewaySpendDay(): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [pending] = await tx.execute<{ day: string }>(sql`
      delete from kortix.gateway_spend_pending_days
      where day = (
        select day from kortix.gateway_spend_pending_days
        where day < ((now() - interval '10 minutes') at time zone 'UTC')::date
        order by day desc
        limit 1
        for update skip locked
      )
      returning day::text`);
    if (!pending) return false;
    await tx.execute(sql`delete from kortix.gateway_spend_daily where day = ${pending.day}::date`);
    await tx.execute(sql`
      insert into kortix.gateway_spend_daily (project_id, day, actor_user_id, requests, total_cost, tokens)
      select project_id, ${pending.day}::date, coalesce(actor_user_id, ${NO_ACTOR}::uuid), count(*)::int,
             sum(${rowTotalSpendSql}), sum(input_tokens::bigint + output_tokens)
      from kortix.gateway_request_logs
      where project_id is not null
        and created_at >= (${pending.day}::date)::timestamp at time zone 'UTC'
        and created_at < (${pending.day}::date + 1)::timestamp at time zone 'UTC'
      group by 1, 3`);
    return true;
  });
}

// ─── In-flight admission reservation for 'block' budgets ───────────────────
//
// checkBudget's `spent` comes from gatewayRequestLogs, which is only written
// once a request fully SETTLES (post-stream, for a streaming completion that
// can run for tens of seconds to the pipeline's 240s retry deadline). Without
// this, N concurrent requests admitted inside that window all read the same
// stale `spent` and all pass — the exact scenario this audit flagged (e.g. 20
// concurrent agent sessions against a project 'block' budget).
//
// This is a PRAGMATIC, honestly-scoped slice of the full fix (a real
// reservation ledger with release-on-settle, tracked as a follow-up — see PR
// description): a conservative FIXED reservation per in-flight admission,
// held in-process (no schema change, no cross-request plumbing) and expired
// automatically via TTL rather than explicitly released. It bounds the
// overshoot to (concurrent admissions × RESERVATION_USD) instead of the
// previous unbounded (concurrency × real average cost over the whole request
// lifetime) — not a perfect fix (RESERVATION_USD is an estimate, not the
// request's real eventual cost), but a real, honest improvement over "no
// bound at all". Resets on process restart; in a multi-pod deployment the
// bound is per-pod, not global — documented here rather than hidden.
//
// A settled request releases its reservation (`releaseBudgetReservation`,
// called from the usage settlement): its cost is now in the logged spend, so
// keeping the $0.50 as well counted it twice and denied a budget far below its
// limit. The TTL remains the backstop for a request that never settles on this
// process (crash, or a settlement handled by another replica).
const RESERVATION_USD = 0.5;
const RESERVATION_TTL_MS = 5 * 60_000;

interface Reservation {
  expiresAt: number;
}
// replica-local: in-flight reservations per budget key, see the comment above.
const reservationsByKey = new Map<string, Reservation[]>();
// replica-local: the reservations each admission took, oldest first, per
// request fingerprint (project, actor, session) and phase, so a settled
// request releases exactly one admission's worth.
const admissionsByFingerprint = new Map<string, Array<{ expiresAt: number; taken: Array<[string, Reservation]> }>>();

/** One key per project budget and, for an "each" budget, per bound value. */
function reservationKey(projectId: string, budgetId: string, bound: string | null): string {
  return `${projectId}\u0000${budgetId}\u0000${bound ?? ''}`;
}

type Phase = 'admission' | 'model';

function fingerprint(phase: Phase, projectId: string, userId: string | null | undefined, sessionId: string | null | undefined): string {
  return `${phase}\u0000${projectId}\u0000${userId ?? ''}\u0000${sessionId ?? ''}`;
}

/** Sum of still-active (non-expired) reservations for a key, purging expired ones as a side effect. */
function activeReservedUsd(key: string): number {
  const list = reservationsByKey.get(key);
  if (!list || list.length === 0) return 0;
  const now = Date.now();
  const active = list.filter((r) => r.expiresAt > now);
  if (active.length === 0) reservationsByKey.delete(key);
  else if (active.length !== list.length) reservationsByKey.set(key, active);
  return active.length * RESERVATION_USD;
}

function addReservation(key: string): Reservation {
  const list = reservationsByKey.get(key) ?? [];
  const reservation = { expiresAt: Date.now() + RESERVATION_TTL_MS };
  list.push(reservation);
  reservationsByKey.set(key, list);
  return reservation;
}

/** Drop exactly this reservation: never another in-flight request's on the same key. */
function dropReservation(key: string, reservation: Reservation): void {
  const list = reservationsByKey.get(key);
  if (!list) return;
  const rest = list.filter((r) => r !== reservation);
  if (rest.length === 0) reservationsByKey.delete(key);
  else reservationsByKey.set(key, rest);
}

type Admission = { expiresAt: number; taken: Array<[string, Reservation]> };

function recordAdmission(print: string, taken: Array<[string, Reservation]>): Admission | null {
  if (!taken.length) return null;
  const now = Date.now();
  const list = (admissionsByFingerprint.get(print) ?? []).filter((a) => a.expiresAt > now);
  const admission = { expiresAt: now + RESERVATION_TTL_MS, taken };
  list.push(admission);
  admissionsByFingerprint.set(print, list);
  return admission;
}

/** The admissions this request took, shared by its checks through the request memo. */
function requestAdmissions(): Promise<Array<{ print: string; admission: Admission }>> {
  return memoInRequest('gateway-budget-admissions', async () => []);
}

/**
 * Return exactly the reservations this request's own checks took (never
 * another in-flight request's): for a request refused after admission, at the
 * route step. Outside a request memo there is nothing to return.
 */
export async function releaseRequestReservations(): Promise<void> {
  const mine = await requestAdmissions();
  for (const { print, admission } of mine.splice(0)) {
    for (const [key, reservation] of admission.taken) dropReservation(key, reservation);
    const rest = (admissionsByFingerprint.get(print) ?? []).filter((a) => a !== admission);
    if (rest.length) admissionsByFingerprint.set(print, rest);
    else admissionsByFingerprint.delete(print);
  }
}

function releaseOldestAdmission(print: string): void {
  const list = admissionsByFingerprint.get(print);
  if (!list) return;
  const now = Date.now();
  const active = list.filter((a) => a.expiresAt > now);
  const oldest = active.shift();
  if (oldest) for (const [key, reservation] of oldest.taken) dropReservation(key, reservation);
  if (active.length === 0) admissionsByFingerprint.delete(print);
  else admissionsByFingerprint.set(print, active);
}

/**
 * Release the reservations of one settled (or refused) request: the oldest
 * admission of each phase this request's project, actor and session took.
 * Called once per settled request. Nothing reserved on this process: no-op.
 */
export function releaseBudgetReservation(
  projectId: string | null | undefined,
  userId: string | null | undefined,
  sessionId?: string | null,
): void {
  if (!projectId) return;
  releaseOldestAdmission(fingerprint('admission', projectId, userId, sessionId));
  releaseOldestAdmission(fingerprint('model', projectId, userId, sessionId));
}

/** Test-only seam: clears every in-flight reservation. */
export function __resetBudgetReservationsForTests(): void {
  reservationsByKey.clear();
  admissionsByFingerprint.clear();
}

// ─── The budget check ───────────────────────────────────────────────────────

/** The project's budgets, read once per request (admission and route share it). */
function loadBudgetRules(projectId: string): Promise<BudgetRule[]> {
  // Both tables (budget-store.ts): two primary-key-prefix reads in parallel.
  return memoInRequest(`gateway-budgets:${projectId}`, async () =>
    (await listBudgets(projectId)).map((row) => budgetRuleFromRow(row)));
}

/** The project has a block budget that names a model: the route step must check it. */
export async function projectHasModelBudgets(projectId: string): Promise<boolean> {
  return (await loadBudgetRules(projectId)).some((rule) => rule.action === 'block' && budgetNeedsModel(rule));
}

export interface SessionBudgetAttributes {
  agent: string | null;
  trigger: string | null;
  source: string;
}

const SESSION_ATTRIBUTES_TTL_MS = 60_000;
const SESSION_ATTRIBUTES_MAX = 5_000;
// replica-local: a session's agent, trigger and source, for the budget check.
// The trigger and source never change after creation; the agent rarely does,
// and a minute of a stale agent only shifts which agent budget is checked.
const sessionAttributes = new Map<string, { at: number; value: SessionBudgetAttributes }>();
const parentSession = alias(projectSessions, 'budget_check_parent');

/** Test-only seam: forget the cached session attributes. */
export function __resetSessionBudgetAttributesForTests(): void {
  sessionAttributes.clear();
}

/** A session's agent, trigger and source (the one source rule, shared/session-source.ts). */
export async function sessionBudgetAttributes(sessionId: string): Promise<SessionBudgetAttributes> {
  const hit = sessionAttributes.get(sessionId);
  if (hit && Date.now() - hit.at < SESSION_ATTRIBUTES_TTL_MS) return hit.value;
  const columns = {
    sessionInitiator: projectSessions.initiatorType,
    sessionInitiatorId: projectSessions.initiatorId,
    parentInitiator: parentSession.initiatorType,
    parentInitiatorId: parentSession.initiatorId,
  };
  const [row] = await db
    .select({
      agent: projectSessions.agentName,
      trigger: sessionTriggerSql(columns),
      source: sessionSourceKindSql(columns, projectSessions.sessionId),
    })
    .from(projectSessions)
    .leftJoin(parentSession, eq(parentSession.sessionId, projectSessions.parentSessionId))
    .where(eq(projectSessions.sessionId, sessionId))
    .limit(1);
  const value: SessionBudgetAttributes = row
    ? { agent: row.agent ?? null, trigger: row.trigger ?? null, source: row.source }
    : { agent: null, trigger: null, source: 'unknown' };
  if (sessionAttributes.size >= SESSION_ATTRIBUTES_MAX) sessionAttributes.clear();
  sessionAttributes.set(sessionId, { at: Date.now(), value });
  return value;
}

export interface CheckBudgetOptions {
  /**
   * `admission` (default): every budget that does not name a model, before
   * the route is known. `model`: the budgets that name a model, for `model`.
   * `all`: both, for `model` (the settled request's served model).
   */
  phase?: 'admission' | 'model' | 'all';
  /** The routed or served model. */
  model?: string | null;
  /** false: decide only, take no reservation (a fallback candidate's screen). */
  reserve?: boolean;
}

type CheckPrincipal = Pick<AuthedPrincipal, 'projectId' | 'userId'> & Partial<Pick<AuthedPrincipal, 'sessionId' | 'keyId'>>;

async function budgetRequest(principal: CheckPrincipal, model: string | null, rules: BudgetRule[]): Promise<BudgetRequest> {
  const sessionId = principal.sessionId ?? null;
  const attributes = sessionId && rules.some(budgetNeedsSessionAttributes)
    ? await sessionBudgetAttributes(sessionId)
    : null;
  return {
    userId: principal.userId ?? null,
    keyId: principal.keyId ?? null,
    sessionId,
    model: model ? toWireModel(model) : null,
    agent: attributes?.agent ?? null,
    trigger: attributes?.trigger ?? null,
    source: sessionId ? (attributes?.source ?? null) : 'unattributed',
  };
}

/**
 * Evaluate the project's gateway budgets of one action for one request. 'block'
 * runs at admission (and, for the budgets that name a model, at the route
 * step): the first exhausted one denies the request, and each admitted
 * request reserves against every block budget it counts toward. 'warn' never
 * denies, so it runs at settlement, after the response, off the latency path.
 * An exhausted 'warn' budget goes into `warnings`.
 */
export async function checkBudget(
  principal: CheckPrincipal,
  action: 'block' | 'warn' = 'block',
  options: CheckBudgetOptions = {},
): Promise<BudgetCheckResult> {
  const { projectId } = principal;
  if (!projectId) return { exceeded: false };
  const phase = options.phase ?? 'admission';
  const all = await loadBudgetRules(projectId);
  const phased = all.filter((rule) => rule.action === action && (
    phase === 'all' || (phase === 'model') === budgetNeedsModel(rule)
  ));
  if (phased.length === 0) return { exceeded: false };
  const request = await budgetRequest(principal, options.model ?? null, phased);
  const applicable = phased
    .map((rule) => ({ rule, filter: bindBudget(rule, request) }))
    .filter((entry): entry is { rule: BudgetRule; filter: SpendFilter } => entry.filter !== null);
  if (applicable.length === 0) return { exceeded: false };

  const now = new Date();
  // Every applicable budget in at most one statement per spend source.
  const spends = await spendFor(projectId, applicable.map(({ rule, filter }) => ({ period: rule.period, filter })), now);
  const warnings: string[] = [];
  const crossings: BudgetCrossing[] = [];
  const signals = () => ({
    ...(warnings.length ? { warnings } : {}),
    ...(crossings.length ? { crossings } : {}),
  });
  // What this check reserved: a refusal returns all of it, so a refused
  // request never holds headroom another request needs.
  const taken: Array<[string, Reservation]> = [];
  const reserve = action === 'block' && options.reserve !== false;
  for (const [i, { rule, filter }] of applicable.entries()) {
    const spent = spends[i] ?? 0;
    const limit = rule.limitUsd;
    const bound = perValue(rule, filter);
    const threshold = spent >= limit ? 100 : spent >= limit * 0.8 ? 80 : null;
    if (threshold) {
      crossings.push({
        budgetId: rule.budgetId,
        threshold,
        scope: rule.scope,
        subjectUserId: rule.scope === 'member' ? rule.subjectUserId : rule.per === 'member' ? bound : null,
        period: rule.period,
        action: rule.action,
        limitUsd: limit,
        spentUsd: spent,
        label: budgetSubject(rule, filter),
        perValue: bound,
      });
    }

    if (rule.action === 'warn') {
      if (spent >= limit) warnings.push(budgetExhaustedMessage(rule, filter, now));
      continue;
    }
    // Fold in other admissions still in flight for this budget (and value).
    const key = reservationKey(projectId, rule.budgetId, bound);
    if (spent + activeReservedUsd(key) >= limit) {
      for (const [takenKey, reservation] of taken) dropReservation(takenKey, reservation);
      return { exceeded: true, message: budgetExhaustedMessage(rule, filter, now), ...signals() };
    }
    // Reserve for THIS admission before returning: the next concurrent check
    // (even one that started a moment ago and has not settled) sees it.
    if (reserve) taken.push([key, addReservation(key)]);
  }
  if (reserve) {
    const print = fingerprint(phase === 'model' ? 'model' : 'admission', projectId, principal.userId, principal.sessionId);
    const admission = recordAdmission(print, taken);
    if (admission) (await requestAdmissions()).push({ print, admission });
  }
  return { exceeded: false, ...signals() };
}
