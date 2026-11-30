/**
 * The sidebar's numbers (`GET /channels/overview`) and the activity inbox
 * (`GET /channels/inbox`), Channels v2.
 *
 * Unread: a message by someone else (a person or an agent) after the person's
 * read position. Top-level messages and `also_in_channel` replies count
 * against the space position; thread replies against the thread position.
 * A mention is an unread message whose text mentions the person; in a DM
 * (`dm`, `direct`) every unread message counts as one.
 */
import {
  CHANNEL_LIMITS,
  type ChannelInbox,
  type ChannelInboxItem,
  type ChannelInboxTab,
  type ChannelOverview,
  type ChannelOverviewSpace,
} from '@kortix/api-contract';
import { channelAgentRuns, channelMessages } from '@kortix/db';
import { and, inArray, sql } from 'drizzle-orm';
import { db } from '../../shared/db';
import { directParticipants, listVisibleSpaces, viewerAccess } from './access';
import { latestChannelEventId } from './events';
import { followedThreadsSql } from './follow';
import { withReactions } from './messages';
import { iso, serializeAgentRun } from './serialize';
import type { ChannelActor, SpaceRow } from './types';

function rowsOf<T>(result: unknown): T[] {
  return ((result as { rows?: T[] }).rows ?? (result as T[])) as T[];
}

function mentionOf(userId: string) {
  return sql`jsonb_build_object('users', jsonb_build_array(${userId}::text))`;
}

function uuidList(ids: readonly string[]) {
  return sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `);
}

interface SpaceCounts {
  space_id: string;
  last_read_seq: string | number | null;
  muted: boolean | null;
  unread: string | number;
  mentions: string | number;
  last_message_at: string | Date | null;
}

async function spaceCounts(userId: string, spaceIds: readonly string[]): Promise<Map<string, SpaceCounts>> {
  if (spaceIds.length === 0) return new Map();
  const mention = mentionOf(userId);
  const result = await db.execute(sql`
    select s.space_id::text as space_id, rs.last_read_seq, rs.muted,
      (select count(*) from kortix.channel_messages m
        where m.space_id = s.space_id and (m.thread_root_id is null or m.also_in_channel)
          and m.deleted_at is null and m.seq > coalesce(rs.last_read_seq, 0)
          and m.author_user_id is distinct from ${userId}::uuid) as unread,
      (select count(*) from kortix.channel_messages m
         left join kortix.channel_read_states tr on tr.thread_root_id = m.thread_root_id and tr.user_id = ${userId}::uuid
        where m.space_id = s.space_id and m.deleted_at is null
          and m.author_user_id is distinct from ${userId}::uuid
          and m.mentions @> ${mention}
          and m.seq > case when m.thread_root_id is null or m.also_in_channel then coalesce(rs.last_read_seq, 0) else coalesce(tr.last_read_seq, 0) end) as mentions,
      (select max(m.created_at) from kortix.channel_messages m where m.space_id = s.space_id and m.deleted_at is null) as last_message_at
    from unnest(array[${uuidList(spaceIds)}]) as s(space_id)
    left join kortix.channel_read_states rs on rs.space_id = s.space_id and rs.user_id = ${userId}::uuid and rs.thread_root_id is null`);
  return new Map(rowsOf<SpaceCounts>(result).map((row) => [row.space_id, row]));
}

/** Per space: followed threads with a reply by someone else after the thread position. */
async function unreadThreads(userId: string, spaceIds: readonly string[]): Promise<Map<string, number>> {
  if (spaceIds.length === 0) return new Map();
  const result = await db.execute(sql`
    select f.space_id::text as space_id, count(*) as n
      from (${followedThreadsSql(userId, spaceIds)}) f
      left join kortix.channel_read_states tr on tr.thread_root_id = f.message_id and tr.user_id = ${userId}::uuid
     where exists (select 1 from kortix.channel_messages m
                    where m.thread_root_id = f.message_id and m.deleted_at is null
                      and m.author_user_id is distinct from ${userId}::uuid
                      and m.seq > coalesce(tr.last_read_seq, 0))
     group by f.space_id`);
  return new Map(rowsOf<{ space_id: string; n: string | number }>(result).map((row) => [row.space_id, Number(row.n)]));
}

/** `GET /channels/overview`. */
export async function channelOverview(actor: ChannelActor): Promise<ChannelOverview> {
  const viewer = await viewerAccess(actor);
  const [spaces, cursor] = await Promise.all([listVisibleSpaces(actor, viewer), latestChannelEventId(actor.projectId)]);
  const ids = spaces.map((space) => space.spaceId);
  const [counts, threads, runs, participants, inbox] = await Promise.all([
    spaceCounts(actor.userId, ids),
    unreadThreads(actor.userId, ids),
    ids.length
      ? db
          .select()
          .from(channelAgentRuns)
          .where(and(inArray(channelAgentRuns.spaceId, ids), inArray(channelAgentRuns.state, ['queued', 'working'])))
      : Promise.resolve([]),
    directParticipants(spaces.filter((space) => space.kind === 'direct').map((space) => space.spaceId)),
    channelInbox(actor, { tab: 'all', unreadOnly: true }, spaces),
  ]);
  const out: ChannelOverviewSpace[] = spaces.map((space) => {
    const row = counts.get(space.spaceId);
    const unread = Number(row?.unread ?? 0);
    const mentions = Number(row?.mentions ?? 0);
    const isDm = space.kind === 'dm' || space.kind === 'direct';
    return {
      space_id: space.spaceId,
      kind: space.kind,
      last_seq: Number(space.lastSeq),
      last_read_seq: Number(row?.last_read_seq ?? 0),
      unread_count: unread,
      mention_count: isDm ? Math.max(unread, mentions) : mentions,
      unread_threads: threads.get(space.spaceId) ?? 0,
      muted: row?.muted ?? false,
      last_message_at: iso(row?.last_message_at ?? null),
      working_runs: runs.filter((run) => run.spaceId === space.spaceId).map(serializeAgentRun),
      participant_ids: participants.get(space.spaceId) ?? [],
    };
  });
  return { spaces: out, inbox_unread: inbox.items.length, cursor };
}

interface InboxRow {
  kind: ChannelInboxItem['kind'];
  message_id: string;
  space_id: string;
  at: string | Date;
  unread: boolean;
  emoji: string | null;
  r_user_id: string | null;
  r_agent_name: string | null;
}

/** `GET /channels/inbox?tab=&unread=1`: newest first, at most {@link CHANNEL_LIMITS.inbox_items}. */
export async function channelInbox(
  actor: ChannelActor,
  opts: { tab: ChannelInboxTab; unreadOnly: boolean },
  visible?: SpaceRow[],
): Promise<ChannelInbox> {
  const spaces = visible ?? (await listVisibleSpaces(actor));
  if (spaces.length === 0) return { tab: opts.tab, items: [] };
  const me = actor.userId;
  const ids = uuidList(spaces.map((space) => space.spaceId));
  const dmIds = spaces.filter((space) => space.kind !== 'channel').map((space) => space.spaceId);
  const limit = CHANNEL_LIMITS.inbox_items;
  const spacePos = sql`coalesce((select rs.last_read_seq from kortix.channel_read_states rs where rs.space_id = m.space_id and rs.user_id = ${me}::uuid and rs.thread_root_id is null), 0)`;
  const threadPos = sql`coalesce((select tr.last_read_seq from kortix.channel_read_states tr where tr.thread_root_id = m.thread_root_id and tr.user_id = ${me}::uuid), 0)`;
  const position = sql`(case when m.thread_root_id is null or m.also_in_channel then ${spacePos} else ${threadPos} end)`;
  const others = sql`m.deleted_at is null and m.author_user_id is distinct from ${me}::uuid`;
  const parts = [];
  if (opts.tab === 'all' || opts.tab === 'mentions') {
    parts.push(sql`
      (select 'mention' as kind, m.message_id::text as message_id, m.space_id::text as space_id, m.created_at as at, m.seq > ${position} as unread,
              null::text as emoji, null::text as r_user_id, null::text as r_agent_name
         from kortix.channel_messages m
        where m.space_id in (${ids}) and ${others} and m.mentions @> ${mentionOf(me)}
        order by m.created_at desc limit ${limit})`);
  }
  if (opts.tab === 'all' || opts.tab === 'threads') {
    parts.push(sql`
      (select 'thread_reply' as kind, m.message_id::text as message_id, m.space_id::text as space_id, m.created_at as at, m.seq > ${threadPos} as unread,
              null::text as emoji, null::text as r_user_id, null::text as r_agent_name
         from kortix.channel_messages m
         join (${followedThreadsSql(me, spaces.map((space) => space.spaceId))}) f on f.message_id = m.thread_root_id
        where ${others}
        order by m.created_at desc limit ${limit})`);
  }
  if ((opts.tab === 'all' || opts.tab === 'dms') && dmIds.length > 0) {
    parts.push(sql`
      (select 'dm' as kind, m.message_id::text as message_id, m.space_id::text as space_id, m.created_at as at, m.seq > ${position} as unread,
              null::text as emoji, null::text as r_user_id, null::text as r_agent_name
         from kortix.channel_messages m
        where m.space_id in (${uuidList(dmIds)}) and ${others} and (m.thread_root_id is null or m.also_in_channel)
        order by m.created_at desc limit ${limit})`);
  }
  if (opts.tab === 'all' || opts.tab === 'reactions') {
    parts.push(sql`
      (select 'reaction' as kind, m.message_id::text as message_id, m.space_id::text as space_id, r.created_at as at,
              r.created_at > coalesce((select rs.updated_at from kortix.channel_read_states rs where rs.space_id = m.space_id and rs.user_id = ${me}::uuid and rs.thread_root_id is null), '-infinity'::timestamptz) as unread,
              r.emoji as emoji, r.user_id::text as r_user_id, r.agent_name as r_agent_name
         from kortix.channel_message_reactions r
         join kortix.channel_messages m on m.message_id = r.message_id
        where m.space_id in (${ids}) and m.author_user_id = ${me}::uuid and m.deleted_at is null
          and r.user_id is distinct from ${me}::uuid
        order by r.created_at desc limit ${limit})`);
  }
  if (parts.length === 0) return { tab: opts.tab, items: [] };
  const unreadFilter = opts.unreadOnly ? sql`where u.unread` : sql``;
  const result = await db.execute(sql`
    select * from (${sql.join(parts, sql` union all `)}) u ${unreadFilter}
    order by u.at desc limit ${limit * 2}`);
  // One line per message: a mention in a DM is a mention, a reply that mentions is a mention.
  const rank: Record<InboxRow['kind'], number> = { mention: 0, thread_reply: 1, dm: 2, reaction: 3 };
  const chosen = new Map<string, InboxRow>();
  for (const row of rowsOf<InboxRow>(result)) {
    const key = row.kind === 'reaction' ? `r:${row.message_id}:${row.emoji}:${row.r_user_id ?? row.r_agent_name}` : `m:${row.message_id}`;
    const held = chosen.get(key);
    if (!held || rank[row.kind] < rank[held.kind]) chosen.set(key, row);
  }
  const rows = [...chosen.values()].sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime()).slice(0, limit);
  const messageRows = rows.length
    ? await db.select().from(channelMessages).where(inArray(channelMessages.messageId, [...new Set(rows.map((row) => row.message_id))]))
    : [];
  const messages = new Map((await withReactions(messageRows)).map((message) => [message.message_id, message]));
  const items: ChannelInboxItem[] = rows.flatMap((row) => {
    const message = messages.get(row.message_id);
    if (!message) return [];
    return [
      {
        kind: row.kind,
        space_id: row.space_id,
        message,
        unread: row.unread === true,
        at: iso(row.at)!,
        reaction: row.kind === 'reaction' ? { emoji: row.emoji ?? '', user_id: row.r_user_id, agent_name: row.r_agent_name } : null,
      },
    ];
  });
  return { tab: opts.tab, items };
}
