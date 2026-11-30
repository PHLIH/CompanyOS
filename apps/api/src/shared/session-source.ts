import { sql, type SQL } from 'drizzle-orm';

/**
 * THE one rule for "what started a session's spend". The rule itself is two
 * SQL functions (migration 20261130181620475_gateway_spend_controls), so the
 * spend reports, the gateway budgets and the rollup trigger
 * `kortix.gateway_spend_rollup_add` all evaluate the same expression:
 *
 *   kortix.gateway_session_trigger(...) the trigger slug that started the
 *     session, or its parent session (a worker a trigger session spawned is
 *     billed to that trigger). NULL = no trigger.
 *   kortix.gateway_session_source(...)  'trigger' when a trigger did, else the
 *     session's initiator type (member, channel, api, system). NULL = unclassified.
 *
 * Callers pass the initiator columns of the session and of its parent session
 * (a left-joined alias of project_sessions), and the log row's session id.
 */
export interface SessionSourceColumns {
  sessionInitiator: SQL | unknown;
  sessionInitiatorId: SQL | unknown;
  parentInitiator: SQL | unknown;
  parentInitiatorId: SQL | unknown;
}

function args(c: SessionSourceColumns): SQL {
  return sql`${c.sessionInitiator}::text, ${c.sessionInitiatorId}, ${c.parentInitiator}::text, ${c.parentInitiatorId}`;
}

/** The trigger slug that started the session or its parent; NULL = none. */
export function sessionTriggerSql(c: SessionSourceColumns): SQL<string | null> {
  return sql<string | null>`kortix.gateway_session_trigger(${args(c)})`;
}

/**
 * The source kind a budget's `source` target matches: member, trigger,
 * channel, api, system; `unattributed` for a request outside any session,
 * `unknown` for a session no backfill classified.
 */
export function sessionSourceKindSql(c: SessionSourceColumns, logSessionId: SQL | unknown): SQL<string> {
  return sql<string>`coalesce(
    kortix.gateway_session_source(${args(c)}),
    case when ${logSessionId} is null then 'unattributed' end,
    'unknown'
  )`;
}

/**
 * The label the spend reports group by: the trigger slug, else the source
 * kind. (`GET /gateway/sources`, `GET /gateway/usage?group_by=source`.)
 */
export function sessionSourceLabelSql(c: SessionSourceColumns, logSessionId: SQL | unknown): SQL<string> {
  return sql<string>`coalesce(
    kortix.gateway_session_trigger(${args(c)}),
    kortix.gateway_session_source(${args(c)}),
    case when ${logSessionId} is null then 'unattributed' end,
    'unknown'
  )`;
}
