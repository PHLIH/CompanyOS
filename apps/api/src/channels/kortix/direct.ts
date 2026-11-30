/**
 * Person DMs (`project_spaces.kind = 'direct'`, Channels v2): a DM between
 * people, 1:1 or a group of up to 9, with optional agents. Its participants
 * are its `project_space_members` rows. `POST /spaces/direct` opens the DM
 * with exactly that set of people, or reuses the one that exists: an advisory
 * lock on (workspace, set) makes two racing opens agree on one row.
 */
import { CHANNEL_LIMITS, type ChannelDirectInput, type ChannelDirectResult } from '@kortix/api-contract';
import { projectSpaceMembers, projectSpaces } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { nonProjectMembers } from '../../projects/surface';
import { db } from '../../shared/db';
import { emitChannelEvents } from './events';
import { ChannelError, type ChannelActor } from './types';

export const DIRECT_SPACE_NAME = 'Direct message';

function rowsOf<T>(result: unknown): T[] {
  return ((result as { rows?: T[] }).rows ?? (result as T[])) as T[];
}

export async function openDirect(
  actor: ChannelActor,
  input: ChannelDirectInput,
  isAgent: (name: string) => boolean,
): Promise<ChannelDirectResult> {
  const participants = [...new Set([actor.userId, ...input.user_ids.map((id) => id.toLowerCase())])].sort();
  if (participants.length < 2) throw new ChannelError(422, 'channel_invalid', 'A direct message needs at least one other person.');
  if (participants.length > CHANNEL_LIMITS.direct_participants) {
    throw new ChannelError(422, 'channel_invalid', `A direct message has at most ${CHANNEL_LIMITS.direct_participants} people.`);
  }
  const outsiders = await nonProjectMembers(actor, participants);
  if (outsiders.length > 0) throw new ChannelError(422, 'not_project_member', 'Only members of the workspace can be in a direct message.');
  const agents = [...new Set(input.agents ?? [])];
  const unknown = agents.find((name) => !isAgent(name));
  if (unknown) throw new ChannelError(422, 'invalid_agents', `No agent "${unknown}" in this workspace.`);
  const key = `kortix-direct:${actor.projectId}:${participants.join(',')}`;
  const result = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${key}))`);
    const found = rowsOf<{ space_id: string; agents: string[] }>(
      await tx.execute(sql`
        select s.space_id::text as space_id, s.agents
          from kortix.project_spaces s
         where s.project_id = ${actor.projectId}::uuid and s.kind = 'direct' and s.archived_at is null
           and (select array_agg(m.user_id::text order by m.user_id::text) from kortix.project_space_members m where m.space_id = s.space_id)
               = array[${sql.join(participants.map((id) => sql`${id}::text`), sql`, `)}]
         limit 1`),
    );
    const existing = found[0];
    if (existing) {
      const merged = [...new Set([...(existing.agents ?? []), ...agents])];
      if (merged.length !== (existing.agents ?? []).length) {
        await tx.update(projectSpaces).set({ agents: merged, updatedAt: new Date() }).where(eq(projectSpaces.spaceId, existing.space_id));
      }
      return { spaceId: existing.space_id, agents: merged, created: false };
    }
    const [space] = await tx
      .insert(projectSpaces)
      .values({
        accountId: actor.accountId,
        projectId: actor.projectId,
        kind: 'direct',
        name: DIRECT_SPACE_NAME,
        agents,
        createdBy: actor.userId,
      })
      .returning({ spaceId: projectSpaces.spaceId });
    await tx
      .insert(projectSpaceMembers)
      .values(participants.map((userId) => ({ spaceId: space!.spaceId, userId, addedBy: actor.userId })));
    await emitChannelEvents(
      tx,
      participants.map((userId) => ({
        projectId: actor.projectId,
        spaceId: space!.spaceId,
        userId,
        type: 'space.updated' as const,
        payload: { reason: 'direct_created' },
      })),
    );
    return { spaceId: space!.spaceId, agents, created: true };
  });
  return {
    space_id: result.spaceId,
    kind: 'direct',
    name: DIRECT_SPACE_NAME,
    participant_ids: participants,
    agents: result.agents,
    created: result.created,
  };
}
