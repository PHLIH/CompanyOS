/**
 * Agent runs in a channel (`kortix.channel_agent_runs`, Channels v2): one row
 * per agent wake. It drives the 👀 on the trigger message, the "{agent} ·
 * {step}" line, the sidebar timer, Stop and Retry. The agent bridge writes it
 * through these helpers; every write emits `agent_run.updated`.
 *
 * States: queued → working → done | failed | stopped. `started_at` is set on
 * the first `working`; `ended_at` on a terminal state.
 */
import type { ChannelAgentRun, ChannelAgentRunState } from '@kortix/api-contract';
import { channelAgentRuns } from '@kortix/db';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../../shared/db';
import { emitChannelEvents } from './events';
import { serializeAgentRun } from './serialize';
import type { ChannelAgentRunRow, Tx } from './types';

const TERMINAL: readonly ChannelAgentRunState[] = ['done', 'failed', 'stopped'];
export const ACTIVE_RUN_STATES: readonly ChannelAgentRunState[] = ['queued', 'working'];

export function isTerminalRunState(state: ChannelAgentRunState): boolean {
  return TERMINAL.includes(state);
}

async function emitRun(tx: Tx, row: ChannelAgentRunRow): Promise<ChannelAgentRun> {
  const run = serializeAgentRun(row);
  await emitChannelEvents(tx, [{ projectId: row.projectId, spaceId: row.spaceId, type: 'agent_run.updated', payload: { run } }]);
  return run;
}

/** Record a new wake (state `queued`, or `working` when given). */
export async function createAgentRun(input: {
  projectId: string;
  spaceId: string;
  threadRootId: string | null;
  agentName: string;
  triggerMessageId: string | null;
  sessionId?: string | null;
  state?: 'queued' | 'working';
  step?: string | null;
}): Promise<ChannelAgentRun> {
  return db.transaction(async (tx) => {
    const working = input.state === 'working';
    const [row] = await tx
      .insert(channelAgentRuns)
      .values({
        projectId: input.projectId,
        spaceId: input.spaceId,
        threadRootId: input.threadRootId,
        agentName: input.agentName,
        triggerMessageId: input.triggerMessageId,
        sessionId: input.sessionId ?? null,
        state: input.state ?? 'queued',
        step: input.step ?? null,
        startedAt: working ? sql`now()` : null,
      })
      .returning();
    return emitRun(tx, row!);
  });
}

/**
 * Move a run. A terminal run never moves again (null). `state: 'working'`
 * stamps `started_at` once; a terminal state stamps `ended_at`. `step: null`
 * clears the label.
 */
export async function updateAgentRun(
  runId: string,
  patch: { state?: ChannelAgentRunState; step?: string | null; error?: string | null; sessionId?: string | null },
): Promise<ChannelAgentRun | null> {
  return db.transaction(async (tx) => {
    const [current] = await tx.select().from(channelAgentRuns).where(eq(channelAgentRuns.runId, runId)).for('update').limit(1);
    if (!current || isTerminalRunState(current.state)) return null;
    const next = patch.state ?? current.state;
    const [row] = await tx
      .update(channelAgentRuns)
      .set({
        state: next,
        ...(patch.step !== undefined ? { step: patch.step } : {}),
        ...(patch.error !== undefined ? { error: patch.error } : {}),
        ...(patch.sessionId !== undefined ? { sessionId: patch.sessionId } : {}),
        ...(next === 'working' && !current.startedAt ? { startedAt: sql`now()` } : {}),
        ...(isTerminalRunState(next) ? { endedAt: sql`now()` } : {}),
        updatedAt: sql`now()`,
      })
      .where(eq(channelAgentRuns.runId, runId))
      .returning();
    return emitRun(tx, row!);
  });
}

export async function getAgentRun(runId: string): Promise<ChannelAgentRun | null> {
  const [row] = await db.select().from(channelAgentRuns).where(eq(channelAgentRuns.runId, runId)).limit(1);
  return row ? serializeAgentRun(row) : null;
}

/** The runs still `queued` or `working` in a space, newest first. */
export async function activeAgentRuns(spaceId: string): Promise<ChannelAgentRun[]> {
  const rows = await db
    .select()
    .from(channelAgentRuns)
    .where(and(eq(channelAgentRuns.spaceId, spaceId), inArray(channelAgentRuns.state, [...ACTIVE_RUN_STATES])))
    .orderBy(desc(channelAgentRuns.createdAt));
  return rows.map(serializeAgentRun);
}

/** The newest run of a session, if any (the bridge maps a turn to its run). */
export async function latestAgentRunOfSession(sessionId: string): Promise<ChannelAgentRun | null> {
  const [row] = await db
    .select()
    .from(channelAgentRuns)
    .where(eq(channelAgentRuns.sessionId, sessionId))
    .orderBy(desc(channelAgentRuns.createdAt))
    .limit(1);
  return row ? serializeAgentRun(row) : null;
}
