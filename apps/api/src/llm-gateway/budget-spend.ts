import { and, eq, gte, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import {
  gatewayRequestLogs,
  gatewaySpendDaily,
  gatewaySpendPendingDays,
  gatewaySpendRollup,
  gatewaySpendRollupPendingDays,
  projectSessions,
} from '@kortix/db';
import { db } from '../shared/db';
import { rowTotalSpendSql, totalSpendWhereSql } from '../shared/llm-spend';
import { servedModelSql } from '../shared/served-model';
import { sessionSourceKindSql, sessionTriggerSql } from '../shared/session-source';
import { type Period, type SpendFilter, startOfBudgetPeriod } from './budget-rules';

// The spend of a budget filter in its current period, read from the cheapest
// source that is exact for it:
//
//   filter                         source
//   -----------------------------  ------------------------------------------------
//   names a session                gateway_request_logs of that one session
//                                  (idx_gateway_logs_project_session_time)
//   period 'hour'                  gateway_request_logs of the last clock hour
//                                  (idx_gateway_logs_project_time_covering_v4)
//   nothing, or only the member    gateway_spend_daily (one row per day and actor)
//   anything else                  gateway_spend_rollup (one row per day and
//                                  model/agent/trigger/source/actor/key)
//
// A running total serves only whole settled UTC days: while a day of the
// window is still pending (before the trigger existed, or the install day),
// that query sums the log rows instead, as before the totals existed.

export interface SpendQuery {
  period: Period;
  filter: SpendFilter;
}

/** gateway_spend_daily / gateway_spend_rollup key for "no actor" and "no key". */
export const NO_ID = '00000000-0000-0000-0000-000000000000';
const utcDay = (d: Date) => d.toISOString().slice(0, 10);
const parent = alias(projectSessions, 'budget_parent_session');
const logs = gatewayRequestLogs;

const sourceColumns = {
  sessionInitiator: projectSessions.initiatorType,
  sessionInitiatorId: projectSessions.initiatorId,
  parentInitiator: parent.initiatorType,
  parentInitiatorId: parent.initiatorId,
};

/** The served model as a wire id, as gateway_spend_rollup.model stores it. */
export const servedWireModelSql = sql<string>`regexp_replace(${servedModelSql}, '^kortix/', '')`;

type Route = 'session' | 'logs' | 'daily' | 'rollup';

function routeOf(query: SpendQuery): Route {
  const dims = Object.keys(query.filter) as Array<keyof SpendFilter>;
  if (query.filter.session !== undefined) return 'session';
  if (query.period === 'hour') return 'logs';
  // `total` reads the rollup: gateway_spend_daily starts at its own install
  // month, the rollup at SPEND_TRACKING_START (budget-rules.ts).
  if (query.period !== 'total' && dims.every((dim) => dim === 'actor')) return 'daily';
  return 'rollup';
}

function needsSessionJoin(filter: SpendFilter): boolean {
  return filter.agent !== undefined || filter.trigger !== undefined || filter.source !== undefined;
}

/** The log rows `filter` counts (the session join must be present for agent/trigger/source). */
function logConditions(filter: SpendFilter): SQL[] {
  const conds: SQL[] = [];
  if (filter.actor !== undefined) conds.push(eq(logs.actorUserId, filter.actor));
  if (filter.key !== undefined) conds.push(eq(logs.keyId, filter.key));
  if (filter.session !== undefined) conds.push(eq(logs.sessionId, filter.session));
  if (filter.model !== undefined) conds.push(sql`${servedWireModelSql} = ${filter.model}`);
  if (filter.agent !== undefined) conds.push(eq(projectSessions.agentName, filter.agent));
  if (filter.trigger !== undefined) conds.push(sql`${sessionTriggerSql(sourceColumns)} = ${filter.trigger}`);
  if (filter.source !== undefined) conds.push(sql`${sessionSourceKindSql(sourceColumns, logs.sessionId)} = ${filter.source}`);
  return conds;
}

/** The rollup rows `filter` counts. */
function rollupConditions(filter: SpendFilter): SQL[] {
  const r = gatewaySpendRollup;
  const conds: SQL[] = [];
  if (filter.actor !== undefined) conds.push(eq(r.actorUserId, filter.actor));
  if (filter.key !== undefined) conds.push(eq(r.keyId, filter.key));
  if (filter.model !== undefined) conds.push(eq(r.model, filter.model));
  if (filter.agent !== undefined) conds.push(eq(r.agentName, filter.agent));
  if (filter.trigger !== undefined) conds.push(eq(r.triggerSlug, filter.trigger));
  if (filter.source !== undefined) conds.push(eq(r.source, filter.source));
  return conds;
}

const both = (conds: SQL[]): SQL => (conds.length ? (and(...conds) as SQL) : sql`true`);

/** One statement over the log rows: one filtered sum per query. */
async function logSpends(
  projectId: string,
  queries: SpendQuery[],
  starts: Date[],
  options: { sessionId?: string; onlyDays?: string[] } = {},
): Promise<number[]> {
  // Only the pending days (a hybrid read): scan from the first of them.
  const firstDay = options.onlyDays?.length ? new Date(`${[...options.onlyDays].sort()[0]}T00:00:00.000Z`) : null;
  const floors = starts.map((s) => (firstDay && firstDay > s ? firstDay : s));
  const from = new Date(Math.min(...floors.map((s) => s.getTime())));
  const join = queries.some((q) => needsSessionJoin(q.filter));
  const onDays = options.onlyDays?.length
    ? sql`((${logs.createdAt} at time zone 'UTC')::date)::text in (${sql.join(options.onlyDays.map((d) => sql`${d}`), sql`, `)})`
    : undefined;
  const columns = Object.fromEntries(
    queries.map((q, i) => [`b${i}`, totalSpendWhereSql(both([gte(logs.createdAt, floors[i]!), ...logConditions(q.filter)]))]),
  );
  const where = and(
    eq(logs.projectId, projectId),
    gte(logs.createdAt, from),
    options.sessionId !== undefined ? eq(logs.sessionId, options.sessionId) : undefined,
    onDays,
  );
  const base = db.select(columns).from(logs);
  const [row] = join
    ? await base
      .leftJoin(projectSessions, eq(projectSessions.sessionId, logs.sessionId))
      .leftJoin(parent, eq(parent.sessionId, projectSessions.parentSessionId))
      .where(where)
    : await base.where(where);
  return queries.map((_, i) => Number((row as Record<string, unknown> | undefined)?.[`b${i}`] ?? 0));
}

/** gateway_spend_daily for project/member filters; the log rows while a day is pending. */
async function dailySpends(projectId: string, queries: SpendQuery[], starts: Date[]): Promise<number[]> {
  const from = new Date(Math.min(...starts.map((s) => s.getTime())));
  const d = gatewaySpendDaily;
  const [row] = await db
    .select({
      pending: sql<boolean>`exists (select 1 from ${gatewaySpendPendingDays} where ${gte(gatewaySpendPendingDays.day, utcDay(from))})`,
      ...Object.fromEntries(
        queries.map((q, i) => {
          const rows = q.filter.actor !== undefined
            ? sql`${gte(d.day, utcDay(starts[i]!))} and ${eq(d.actorUserId, q.filter.actor)}`
            : gte(d.day, utcDay(starts[i]!));
          return [`b${i}`, sql<number>`coalesce(sum(${d.totalCost}) filter (where ${rows}), 0)::float8`];
        }),
      ),
    })
    .from(d)
    .where(and(eq(d.projectId, projectId), gte(d.day, utcDay(from))));
  if (row?.pending) return logSpends(projectId, queries, starts);
  return queries.map((_, i) => Number((row as Record<string, unknown> | undefined)?.[`b${i}`] ?? 0));
}

/**
 * gateway_spend_rollup for targeted filters. A pending day of the window
 * (before the trigger existed, or the install day) is read from its log rows
 * instead, and only that day: settled days stay on the rollup, so the install
 * day costs one day of log rows, not the whole period.
 */
async function rollupSpends(projectId: string, queries: SpendQuery[], starts: Date[]): Promise<number[]> {
  const from = new Date(Math.min(...starts.map((s) => s.getTime())));
  const r = gatewaySpendRollup;
  const pendingDays = sql`(select ${gatewaySpendRollupPendingDays.day} from ${gatewaySpendRollupPendingDays} where ${gte(gatewaySpendRollupPendingDays.day, utcDay(from))})`;
  const [row] = await db
    .select({
      pending: sql<string[] | null>`(select array_agg(p.day::text) from ${pendingDays} p)`,
      ...Object.fromEntries(
        queries.map((q, i) => [
          `b${i}`,
          sql<number>`coalesce(sum(${r.totalCost}) filter (where ${both([gte(r.day, utcDay(starts[i]!)), ...rollupConditions(q.filter)])}), 0)::float8`,
        ]),
      ),
    })
    .from(r)
    .where(and(eq(r.projectId, projectId), gte(r.day, utcDay(from)), sql`${r.day} not in ${pendingDays}`));
  const settled = queries.map((_, i) => Number((row as Record<string, unknown> | undefined)?.[`b${i}`] ?? 0));
  const pending = row?.pending ?? [];
  if (!pending.length) return settled;
  // A closed pending day never changes (log rows are insert-only), so its sum
  // is cached until the backfill settles it; only today's rows are read live.
  // After a deploy that bounds a `total` budget to one read of the backlog per
  // replica and filter, then one day of log rows per admission.
  const today = utcDay(new Date());
  const closed = pending.filter((day) => day < today).sort();
  const open = pending.filter((day) => day >= today);
  const closedSums = await cachedClosedDaySums(projectId, queries, starts, closed);
  const openSums = open.length ? await logSpends(projectId, queries, starts, { onlyDays: open }) : queries.map(() => 0);
  return settled.map((value, i) => value + (closedSums[i] ?? 0) + (openSums[i] ?? 0));
}

const CLOSED_DAY_TTL_MS = 10 * 60_000;
const CLOSED_DAY_MAX = 2_000;
// replica-local: the log-row sum of closed pending days per project, filter
// and period start. The key carries the day set, so a settled day drops out.
const closedDaySums = new Map<string, { at: number; value: number }>();

/** Test seam: forget the cached closed-day sums. */
export function __resetClosedDaySumsForTests(): void {
  closedDaySums.clear();
}

async function cachedClosedDaySums(projectId: string, queries: SpendQuery[], starts: Date[], closed: string[]): Promise<number[]> {
  if (!closed.length) return queries.map(() => 0);
  const now = Date.now();
  const keys = queries.map((q, i) => `${projectId}|${starts[i]!.toISOString()}|${JSON.stringify(q.filter)}|${closed.join(',')}`);
  const out = keys.map((key) => {
    const hit = closedDaySums.get(key);
    return hit && now - hit.at < CLOSED_DAY_TTL_MS ? hit.value : null;
  });
  const missing = out.flatMap((value, i) => (value === null ? [i] : []));
  if (missing.length) {
    const sums = await logSpends(projectId, missing.map((i) => queries[i]!), missing.map((i) => starts[i]!), { onlyDays: closed });
    if (closedDaySums.size >= CLOSED_DAY_MAX) closedDaySums.clear();
    missing.forEach((index, j) => {
      out[index] = sums[j] ?? 0;
      closedDaySums.set(keys[index]!, { at: now, value: sums[j] ?? 0 });
    });
  }
  return out.map((value) => value ?? 0);
}

/**
 * Each query's spend in its current period, in input order. At most one
 * statement per source (see the table above), run in parallel.
 */
export async function spendFor(projectId: string, queries: readonly SpendQuery[], now: Date = new Date()): Promise<number[]> {
  const out = new Array<number>(queries.length).fill(0);
  const groups = new Map<string, number[]>();
  queries.forEach((query, i) => {
    const route = routeOf(query);
    const key = route === 'session' ? `session:${query.filter.session}` : route;
    groups.set(key, [...(groups.get(key) ?? []), i]);
  });
  await Promise.all(
    [...groups.entries()].map(async ([key, indexes]) => {
      const group = indexes.map((i) => queries[i]!);
      const starts = group.map((q) => startOfBudgetPeriod(q.period, now));
      const sums = key.startsWith('session:')
        ? await logSpends(projectId, group, starts, { sessionId: group[0]!.filter.session })
        : key === 'logs'
          ? await logSpends(projectId, group, starts)
          : key === 'daily'
            ? await dailySpends(projectId, group, starts)
            : await rollupSpends(projectId, group, starts);
      indexes.forEach((index, j) => {
        out[index] = sums[j] ?? 0;
      });
    }),
  );
  return out;
}

export type SpendDimension = 'actor' | 'session' | 'agent' | 'trigger' | 'model';

/**
 * The spend of `filter` in the period, split by one dimension, most first: the
 * meters of an "each" budget (`per`). At most `limit` values; empty values
 * (no agent, no trigger) are left out.
 */
export async function spendByDimension(
  projectId: string,
  query: SpendQuery,
  dimension: SpendDimension,
  limit: number,
  now: Date = new Date(),
): Promise<Array<{ value: string; spentUsd: number }>> {
  const start = startOfBudgetPeriod(query.period, now);
  const route = routeOf(query);
  if (dimension !== 'session' && route !== 'session' && route !== 'logs') {
    const r = gatewaySpendRollup;
    const [pending] = await db
      .select({ day: gatewaySpendRollupPendingDays.day })
      .from(gatewaySpendRollupPendingDays)
      .where(gte(gatewaySpendRollupPendingDays.day, utcDay(start)))
      .limit(1);
    if (!pending) {
      const column = { actor: r.actorUserId, agent: r.agentName, trigger: r.triggerSlug, model: r.model }[dimension];
      const rows = await db
        .select({ value: sql<string>`${column}::text`, spent: sql<number>`sum(${r.totalCost})::float8` })
        .from(r)
        .where(and(eq(r.projectId, projectId), gte(r.day, utcDay(start)), ...rollupConditions(query.filter), sql`${column}::text not in ('', ${NO_ID})`))
        .groupBy(column)
        .orderBy(sql`2 desc`)
        .limit(limit);
      return rows.map((row) => ({ value: row.value, spentUsd: Number(row.spent) }));
    }
  }
  const expr = {
    actor: sql<string>`${logs.actorUserId}::text`,
    session: sql<string>`${logs.sessionId}`,
    agent: sql<string>`${projectSessions.agentName}`,
    trigger: sessionTriggerSql(sourceColumns),
    model: servedWireModelSql,
  }[dimension];
  const join = needsSessionJoin(query.filter) || dimension === 'agent' || dimension === 'trigger';
  const where = and(
    eq(logs.projectId, projectId),
    gte(logs.createdAt, start),
    ...logConditions(query.filter),
    sql`${expr} is not null`,
  );
  const base = db.select({ value: expr, spent: sql<number>`coalesce(sum(${rowTotalSpendSql}), 0)::float8` }).from(logs);
  const rows = await (join
    ? base
      .leftJoin(projectSessions, eq(projectSessions.sessionId, logs.sessionId))
      .leftJoin(parent, eq(parent.sessionId, projectSessions.parentSessionId))
      .where(where)
    : base.where(where))
    .groupBy(expr)
    .orderBy(sql`2 desc`)
    .limit(limit);
  return rows.map((row) => ({ value: String(row.value), spentUsd: Number(row.spent) }));
}

/**
 * Recompute one closed pending UTC day of gateway_spend_rollup from the log
 * rows and take it off the pending list, in one transaction, as
 * `settleGatewaySpendDay` does for gateway_spend_daily. Returns false when no
 * closed day is pending.
 */
export async function settleGatewaySpendRollupDay(): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [pending] = await tx.execute<{ day: string }>(sql`
      delete from kortix.gateway_spend_rollup_pending_days
      where day = (
        select day from kortix.gateway_spend_rollup_pending_days
        where day < ((now() - interval '10 minutes') at time zone 'UTC')::date
        order by day desc
        limit 1
        for update skip locked
      )
      returning day::text`);
    if (!pending) return false;
    await tx.execute(sql`delete from kortix.gateway_spend_rollup where day = ${pending.day}::date`);
    const s = projectSessions;
    await tx.execute(sql`
      insert into kortix.gateway_spend_rollup
        (project_id, day, model, agent_name, trigger_slug, source, actor_user_id, key_id, requests, total_cost)
      select ${logs.projectId}, ${pending.day}::date, ${servedWireModelSql},
             coalesce(${s.agentName}, ''),
             coalesce(${sessionTriggerSql(sourceColumns)}, ''),
             ${sessionSourceKindSql(sourceColumns, logs.sessionId)},
             coalesce(${logs.actorUserId}, ${NO_ID}::uuid), coalesce(${logs.keyId}, ${NO_ID}::uuid),
             count(*)::int, sum(${rowTotalSpendSql})
      from ${logs}
      left join ${s} on ${s.sessionId} = ${logs.sessionId}
      left join kortix.project_sessions as budget_parent_session on ${parent.sessionId} = ${s.parentSessionId}
      where ${logs.projectId} is not null
        and ${logs.createdAt} >= (${pending.day}::date)::timestamp at time zone 'UTC'
        and ${logs.createdAt} < (${pending.day}::date + 1)::timestamp at time zone 'UTC'
      group by 1, 3, 4, 5, 6, 7, 8`);
    return true;
  });
}
