import { and, desc, eq, gte, inArray, type SQL, sql } from 'drizzle-orm';
import {
  accountGroupMembers,
  gatewayBudgets,
  gatewayRequestLogs,
  gatewaySpendDaily,
  gatewaySpendPendingDays,
  projectSessions,
} from '@kortix/db';
import type { AuthedPrincipal } from '@kortix/llm-gateway';
import { groupMemberRows, groupsForMemberRows } from '../iam/group-read';
import { db } from '../shared/db';
import { rowTotalSpendSql, totalSpendSql, totalSpendWhereSql } from '../shared/llm-spend';
import { formatUsdAsCredits } from '@kortix/shared';

export type Period = 'day' | 'week' | 'month';
type BudgetScope = 'project' | 'member' | 'agent' | 'group';

/**
 * The order the gate checks budgets in, narrowest first (KRTX-1843): an agent
 * budget caps one agent's sessions, a member budget one person, a group budget
 * the members of one account group together, the project budget everything.
 * Every applicable budget binds. The order decides which exhausted budget the
 * refusal names: the narrowest one, so the person reads the cap they can act on.
 */
const SCOPE_RANK: Record<BudgetScope, number> = { agent: 0, member: 1, group: 2, project: 3 };

/** The subject columns of a gateway_budgets row: who it caps. */
interface BudgetSubject {
  scope: string;
  subjectUserId: string | null;
  subjectAgentName?: string | null;
  subjectGroupId?: string | null;
  period: string;
}

/** A budget at or past 80% of its limit this period: who to tell (KRTX-1718). */
export interface BudgetCrossing {
  budgetId: string;
  /** The highest threshold reached; spend only grows within a period. */
  threshold: 80 | 100;
  scope: BudgetScope;
  subjectUserId: string | null;
  /** scope 'agent': the agent it caps. */
  subjectAgentName: string | null;
  /** scope 'group': the group's name, for the alert. */
  subjectGroupName: string | null;
  period: Period;
  action: 'block' | 'warn';
  limitUsd: number;
  spentUsd: number;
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

/** The start of a budget's current period: UTC midnight, the Monday of a week, the 1st of a month. */
export function startOfBudgetPeriod(period: Period, now: Date = new Date()): Date {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  if (period === 'week') start.setUTCDate(start.getUTCDate() - ((start.getUTCDay() + 6) % 7));
  if (period === 'month') start.setUTCDate(1);
  return start;
}

/** When a budget's current period ends and its spend starts again from 0. */
export function budgetPeriodResetsAt(period: Period, now: Date = new Date()): Date {
  const next = startOfBudgetPeriod(period, now);
  if (period === 'month') next.setUTCMonth(next.getUTCMonth() + 1);
  else next.setUTCDate(next.getUTCDate() + (period === 'week' ? 7 : 1));
  return next;
}

export interface BudgetSpend {
  spentUsd: number;
  periodStart: Date;
  resetsAt: Date;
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

/** Which actors a budget counts: one member, the members of one group, or everyone (null). */
function actorFilter(budget: BudgetSubject, actor: typeof gatewaySpendDaily.actorUserId | typeof gatewayRequestLogs.actorUserId): SQL | null {
  if (budget.scope === 'member' && budget.subjectUserId) return eq(actor, budget.subjectUserId);
  if (budget.scope === 'group' && budget.subjectGroupId) {
    return sql`${actor} in (select ${accountGroupMembers.userId} from ${accountGroupMembers} where ${eq(accountGroupMembers.groupId, budget.subjectGroupId)})`;
  }
  return null;
}

/**
 * Each budget's spend in its current period, in input order: the number
 * `checkBudget` compares with the limit. GET /gateway/budgets reports these
 * same numbers, so the meter and the gate cannot disagree (KRTX-1725). A
 * member budget counts the requests of its member only, a group budget the
 * requests of every member of its group, and an agent budget the requests of
 * every session that runs its agent (KRTX-1843).
 *
 * One statement for any number of project, member and group budgets, one
 * filtered sum per budget. It reads the running total gateway_spend_daily (one
 * row per UTC day and actor), or, while a day of the window is still pending,
 * the log rows as before. Budget periods start at UTC midnight, so whole UTC
 * days cover them exactly. gateway_spend_daily has no agent dimension, so the
 * agent budgets add one statement over the log rows of their agents' sessions
 * (`agentSpends`).
 */
export async function budgetSpends(
  projectId: string,
  budgets: ReadonlyArray<BudgetSubject>,
  now: Date = new Date(),
): Promise<BudgetSpend[]> {
  if (budgets.length === 0) return [];
  const windows = budgets.map((budget) => {
    const period = budget.period as Period;
    return {
      periodStart: startOfBudgetPeriod(period, now),
      resetsAt: budgetPeriodResetsAt(period, now),
      budget,
    };
  });
  // Agent budgets read the log rows (gateway_spend_daily has no agent
  // dimension); the others read the running total. Each list keeps input order.
  const agentSpent = windows.some((w) => w.budget.scope === 'agent')
    ? await agentSpends(projectId, windows.filter((w) => w.budget.scope === 'agent'))
    : [];
  const actorSpent = windows.some((w) => w.budget.scope !== 'agent')
    ? await actorSpends(projectId, windows.filter((w) => w.budget.scope !== 'agent'))
    : [];
  let agentAt = 0;
  let actorAt = 0;
  return windows.map((w) => ({
    spentUsd: (w.budget.scope === 'agent' ? agentSpent[agentAt++] : actorSpent[actorAt++]) ?? 0,
    periodStart: w.periodStart,
    resetsAt: w.resetsAt,
  }));
}

interface SpendWindow {
  periodStart: Date;
  budget: BudgetSubject;
}

/**
 * The spend of each agent budget: the log rows of the project's sessions that
 * run its agent. The session rollup index (project_id, session_id, created_at,
 * covering the cost columns) answers it without the wide log rows.
 */
async function agentSpends(projectId: string, windows: SpendWindow[]): Promise<number[]> {
  const l = gatewayRequestLogs;
  const s = projectSessions;
  const from = new Date(Math.min(...windows.map((w) => w.periodStart.getTime())));
  const sessionsOf = (agentNames: SQL) =>
    sql`${l.sessionId} in (select ${s.sessionId} from ${s} where ${eq(s.projectId, projectId)} and ${s.agentName} ${agentNames})`;
  const names = [...new Set(windows.map((w) => w.budget.subjectAgentName ?? ''))];
  const [row] = await db
    .select(
      Object.fromEntries(
        windows.map((w, i) => [
          `b${i}`,
          totalSpendWhereSql(
            sql`${gte(l.createdAt, w.periodStart)} and ${sessionsOf(sql`= ${w.budget.subjectAgentName ?? ''}`)}`,
          ),
        ]),
      ),
    )
    .from(l)
    .where(
      and(
        eq(l.projectId, projectId),
        gte(l.createdAt, from),
        sessionsOf(sql`in (${sql.join(names.map((name) => sql`${name}`), sql`, `)})`),
      ),
    );
  return windows.map((_, i) => Number(row?.[`b${i}`] ?? 0));
}

/** The spend of each project, member and group budget, in one statement. */
async function actorSpends(projectId: string, windows: SpendWindow[]): Promise<number[]> {
  const from = new Date(Math.min(...windows.map((w) => w.periodStart.getTime())));

  // The pending-day check rides in the same statement as the sum, so the
  // admission gate pays one round trip once every day has settled.
  const d = gatewaySpendDaily;
  const [daily] = await db
    .select({
      pending: sql<boolean>`exists (select 1 from ${gatewaySpendPendingDays} where ${gte(gatewaySpendPendingDays.day, utcDay(from))})`,
      ...Object.fromEntries(
        windows.map((w, i) => {
          const actors = actorFilter(w.budget, d.actorUserId);
          const rows = actors
            ? sql`${gte(d.day, utcDay(w.periodStart))} and ${actors}`
            : gte(d.day, utcDay(w.periodStart));
          return [`b${i}`, sql<number>`coalesce(sum(${d.totalCost}) filter (where ${rows}), 0)::float8`];
        }),
      ),
    })
    .from(d)
    .where(and(eq(d.projectId, projectId), gte(d.day, utcDay(from))));
  let agg = daily as Record<string, unknown> | undefined;
  if (daily?.pending) {
    [agg] = await db
      // TOTAL spend, not the Kortix-billed slice. A gateway budget caps what a
      // project spends on inference; measuring it with `final_cost` alone made
      // every budget on a BYOK project permanently inert, because BYOK routes
      // resolve to `billingMode: 'none'` with `markup: 0` and bill 0 no matter
      // how many tokens they burn. See shared/llm-spend.ts.
      .select(
        Object.fromEntries(
          windows.map((w, i) => {
            const inPeriod = gte(gatewayRequestLogs.createdAt, w.periodStart);
            const actors = actorFilter(w.budget, gatewayRequestLogs.actorUserId);
            const rows = actors ? sql`${inPeriod} and ${actors}` : inPeriod;
            return [`b${i}`, totalSpendWhereSql(rows)];
          }),
        ),
      )
      .from(gatewayRequestLogs)
      .where(and(eq(gatewayRequestLogs.projectId, projectId), gte(gatewayRequestLogs.createdAt, from)));
  }
  return windows.map((_, i) => Number(agg?.[`b${i}`] ?? 0));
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
const reservationsByKey = new Map<string, Reservation[]>();

function reservationKey(projectId: string, subjectUserId: string | null): string {
  return `${projectId}\u0000${subjectUserId ?? ''}`;
}

/** The reservation key of a project or member budget. */
function budgetReservationKey(projectId: string, budget: BudgetSubject): string {
  return reservationKey(projectId, budget.scope === 'member' ? budget.subjectUserId : null);
}

/**
 * Group and agent budgets reserve on the request's own key: its user's
 * (`actor:`) and its session's (`session:`). A group's in-flight amount is the
 * sum over its members now, an agent's the sum over the sessions that run it
 * now. Settled spend counts the same way (`actorFilter` reads the current
 * group membership, `agentSpends` the session's current agent), and a user
 * can join a group, or a release can repoint a session to another agent,
 * while a request runs. Every request of one user, or of one session, holds
 * the same key, so a settlement releasing the oldest one is exact.
 */
function actorReservationKey(projectId: string, userId: string): string {
  return reservationKey(projectId, `actor:${userId}`);
}

function sessionReservationKey(projectId: string, sessionId: string): string {
  return reservationKey(projectId, `session:${sessionId}`);
}

// replica-local: the agent each in-flight session ran when it was admitted,
// by its session reservation key. An agent's in-flight sum reads it for a
// session admitted while this check awaited its reads; the database answers
// for every other in-flight session. Dropped when the session's key empties.
const admittedAgentBySession = new Map<string, string>();

/** The in-flight reservations of these users, by their keys. */
function reservedUsdOf(keys: readonly string[]): number {
  return keys.reduce((sum, key) => sum + activeReservedUsd(key), 0);
}

/**
 * The in-flight reservations of the sessions that run `agentName` now. Runs
 * in the same synchronous step as the admission's own reservation, so a
 * concurrent admission is either counted here or sees this one.
 */
function agentReservedUsd(projectId: string, agentName: string, currentAgents: ReadonlyMap<string, string>): number {
  let sum = 0;
  for (const sessionId of inFlightSessionIds(projectId)) {
    const key = sessionReservationKey(projectId, sessionId);
    if ((currentAgents.get(sessionId) ?? admittedAgentBySession.get(key)) === agentName) sum += activeReservedUsd(key);
  }
  return sum;
}

/** The sessions of a project that hold an in-flight reservation on this process. */
function inFlightSessionIds(projectId: string): string[] {
  const prefix = sessionReservationKey(projectId, '');
  return [...reservationsByKey.keys()].filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length));
}

/** Sum of still-active (non-expired) reservations for a project/member key, purging expired ones as a side effect. */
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

/**
 * Release the oldest active reservation on each block-budget key this request
 * could have reserved: the project key, the member key, the user's group key
 * and the agent key of its session. Called once per settled request. A key
 * with no reservation on this process is left alone.
 */
export function releaseBudgetReservation(
  projectId: string | null | undefined,
  userId: string | null | undefined,
  sessionId?: string | null,
): void {
  if (!projectId) return;
  const keys = [reservationKey(projectId, null)];
  if (userId) keys.push(reservationKey(projectId, userId), actorReservationKey(projectId, userId));
  const sessionKey = sessionId ? sessionReservationKey(projectId, sessionId) : null;
  if (sessionKey) keys.push(sessionKey);
  const now = Date.now();
  for (const key of keys) {
    const list = reservationsByKey.get(key);
    if (!list) continue;
    const index = list.findIndex((r) => r.expiresAt > now);
    if (index >= 0) list.splice(index, 1);
    const active = list.filter((r) => r.expiresAt > now);
    if (active.length === 0) reservationsByKey.delete(key);
    else reservationsByKey.set(key, active);
  }
  if (sessionKey && !reservationsByKey.has(sessionKey)) admittedAgentBySession.delete(sessionKey);
}

/** Test-only seam: clears every in-flight reservation. */
export function __resetBudgetReservationsForTests(): void {
  reservationsByKey.clear();
  admittedAgentBySession.clear();
}

/** The budget refusal or warning a caller reads, in credits (1 credit = $0.01). */
function budgetExhaustedMessage(who: string, limitUsd: number, spentUsd: number, period: Period): string {
  return `${who} gateway budget (${formatUsdAsCredits(limitUsd)} credits/${period}) is exhausted — ${formatUsdAsCredits(spentUsd)} credits used this ${period}.`;
}

/** Whose budget a refusal or a warning names. */
function budgetOwner(scope: BudgetScope, agentName: string | null | undefined, groupName: string | null): string {
  if (scope === 'member') return 'Your';
  if (scope === 'agent') return `The ${agentName ?? ''} agent's`;
  if (scope === 'group') return `The ${groupName ?? ''} group's`;
  return "This project's";
}

/**
 * Who the request is, for the agent and group budgets: the agent its session
 * runs, and the account groups its user is in. Read only when a budget of
 * that scope exists, so a project with project and member budgets pays no
 * extra statement. A request with no session matches no agent budget.
 */
async function requestSubjects(
  principal: AuthedPrincipal,
  projectId: string,
  budgets: ReadonlyArray<BudgetSubject>,
): Promise<{ agentName: string | null; groups: Map<string, string> }> {
  const [session, groups] = await Promise.all([
    budgets.some((b) => b.scope === 'agent') && principal.sessionId
      ? db
          .select({ sessionId: projectSessions.sessionId, agentName: projectSessions.agentName })
          .from(projectSessions)
          .where(and(eq(projectSessions.sessionId, principal.sessionId), eq(projectSessions.projectId, projectId)))
      : [],
    budgets.some((b) => b.scope === 'group') ? groupsForMemberRows(principal.accountId, principal.userId) : [],
  ]);
  return {
    agentName: session.find((row) => row.sessionId === principal.sessionId)?.agentName ?? null,
    groups: new Map(groups.map((g) => [g.groupId, g.name])),
  };
}

/** True when the budget caps this request: its project, its member, its agent or one of its groups. */
function budgetApplies(
  budget: BudgetSubject,
  principal: AuthedPrincipal,
  subjects: { agentName: string | null; groups: Map<string, string> },
): boolean {
  if (budget.scope === 'member') return budget.subjectUserId === principal.userId;
  if (budget.scope === 'agent') return !!subjects.agentName && budget.subjectAgentName === subjects.agentName;
  if (budget.scope === 'group') return !!budget.subjectGroupId && subjects.groups.has(budget.subjectGroupId);
  return true;
}

/**
 * What the block group and agent budgets read to count in-flight requests:
 * each group's members now, and the current agent of each session in flight
 * when the read starts. One statement per scope, only when a block budget of
 * that scope applies.
 */
async function inFlightSubjects(
  projectId: string,
  budgets: ReadonlyArray<BudgetSubject & { action: string }>,
): Promise<{ groupMembers: Map<string, string[]>; sessionAgents: Map<string, string> }> {
  const blocks = budgets.filter((b) => b.action === 'block');
  const groupIds = blocks.flatMap((b) => (b.scope === 'group' && b.subjectGroupId ? [b.subjectGroupId] : []));
  const groupMembers = new Map<string, string[]>();
  if (groupIds.length > 0) {
    for (const row of await groupMemberRows(groupIds)) {
      groupMembers.set(row.groupId, [...(groupMembers.get(row.groupId) ?? []), row.userId]);
    }
  }
  const sessionAgents = new Map<string, string>();
  const sessionIds = blocks.some((b) => b.scope === 'agent') ? inFlightSessionIds(projectId) : [];
  if (sessionIds.length > 0) {
    const rows = await db
      .select({ sessionId: projectSessions.sessionId, agentName: projectSessions.agentName })
      .from(projectSessions)
      .where(and(eq(projectSessions.projectId, projectId), inArray(projectSessions.sessionId, sessionIds)));
    for (const row of rows) if (sessionIds.includes(row.sessionId)) sessionAgents.set(row.sessionId, row.agentName);
  }
  return { groupMembers, sessionAgents };
}

/**
 * Evaluate the project's gateway budgets of one action. 'block' runs at
 * admission: every applicable budget binds, checked narrowest first (agent,
 * member, group, project — `SCOPE_RANK`), and the first exhausted one denies
 * the request, so the refusal names the narrowest cap. Each admitted request
 * reserves against every block budget it passed. 'warn' never denies, so it
 * runs at settlement, after the response, off the latency path. An exhausted
 * 'warn' budget goes into `warnings`.
 */
export async function checkBudget(
  principal: AuthedPrincipal,
  action: 'block' | 'warn' = 'block',
): Promise<BudgetCheckResult> {
  const { projectId } = principal;
  if (!projectId) return { exceeded: false };

  const budgets = await db
    .select()
    .from(gatewayBudgets)
    .where(eq(gatewayBudgets.projectId, projectId));
  if (budgets.length === 0) return { exceeded: false };

  const now = new Date();
  const warnings: string[] = [];
  const crossings: BudgetCrossing[] = [];
  const signals = () => ({
    ...(warnings.length ? { warnings } : {}),
    ...(crossings.length ? { crossings } : {}),
  });
  const ofAction = budgets.filter((b) => b.action === action);
  if (ofAction.length === 0) return { exceeded: false };
  const subjects = await requestSubjects(principal, projectId, ofAction);
  const applicable = ofAction
    .filter((b) => budgetApplies(b, principal, subjects))
    .sort((a, b) => SCOPE_RANK[a.scope] - SCOPE_RANK[b.scope]);
  // With a block group or agent budget in the project, every admitted
  // request reserves on its user's and its session's own key, capped or not:
  // a user can join a group, and a release can repoint a session to another
  // agent, while the request runs.
  const blockScopes = new Set(ofAction.filter((b) => b.action === 'block').map((b) => b.scope));
  const reserveOwnKeys = () => {
    if (blockScopes.has('group')) addReservation(actorReservationKey(projectId, principal.userId));
    if (blockScopes.has('agent') && principal.sessionId) {
      const key = sessionReservationKey(projectId, principal.sessionId);
      addReservation(key);
      if (subjects.agentName) admittedAgentBySession.set(key, subjects.agentName);
    }
  };
  if (applicable.length === 0) {
    reserveOwnKeys();
    return { exceeded: false };
  }
  // Every budget of this action in one statement (two with an agent budget).
  const spends = await budgetSpends(projectId, applicable, now);
  const inFlight = await inFlightSubjects(projectId, applicable);
  // What this check reserved: a refusal returns all of it, so a refused
  // request never holds headroom another member's request needs.
  const taken: Array<[string, Reservation]> = [];
  for (const [i, b] of applicable.entries()) {
    const subject = b.scope === 'member' ? b.subjectUserId : null;
    const groupName = b.scope === 'group' && b.subjectGroupId ? (subjects.groups.get(b.subjectGroupId) ?? null) : null;
    const who = budgetOwner(b.scope, b.subjectAgentName, groupName);
    const spent = spends[i]?.spentUsd ?? 0;
    const limit = Number(b.limitUsd);
    const threshold = spent >= limit ? 100 : spent >= limit * 0.8 ? 80 : null;
    if (threshold && b.budgetId) {
      crossings.push({
        budgetId: b.budgetId,
        threshold,
        scope: b.scope,
        subjectUserId: subject,
        subjectAgentName: b.scope === 'agent' ? b.subjectAgentName : null,
        subjectGroupName: groupName,
        period: b.period as Period,
        action: b.action as BudgetCrossing['action'],
        limitUsd: limit,
        spentUsd: spent,
      });
    }

    if (b.action === 'block') {
      // Fold in other admissions still in flight for this budget — see the
      // reservation comment above. A group counts its members' requests, an
      // agent the requests of the sessions that run it.
      const key = b.scope === 'group' || b.scope === 'agent' ? null : budgetReservationKey(projectId, b);
      const reserved = key
        ? activeReservedUsd(key)
        : b.scope === 'group'
          ? reservedUsdOf((inFlight.groupMembers.get(b.subjectGroupId ?? '') ?? []).map((u) => actorReservationKey(projectId, u)))
          : agentReservedUsd(projectId, b.subjectAgentName ?? '', inFlight.sessionAgents);
      if (spent + reserved >= limit) {
        for (const [takenKey, reservation] of taken) dropReservation(takenKey, reservation);
        return {
          exceeded: true,
          message: budgetExhaustedMessage(who, limit, spent, b.period),
          ...signals(),
        };
      }
      // Reserve for THIS admission before returning — the next concurrent
      // check (even one that started a moment ago and hasn't settled) will
      // see it. Group and agent budgets reserve once, after the loop.
      if (key) taken.push([key, addReservation(key)]);
      continue;
    }

    // action === 'warn': never blocks and never needs a reservation.
    if (spent >= limit) warnings.push(budgetExhaustedMessage(who, limit, spent, b.period));
  }
  // One reservation on the user's key and one on the session's count this
  // admission in every group the user is in and for the agent the session
  // runs, now or later in the request.
  reserveOwnKeys();
  return { exceeded: false, ...signals() };
}
