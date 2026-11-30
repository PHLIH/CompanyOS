/**
 * `GET /channels/search?q=` (Channels v2): messages in the spaces the caller
 * may read (case-insensitive substring), then channels, people and agents
 * whose name matches.
 */
import { CHANNEL_LIMITS, type ChannelSearchResult } from '@kortix/api-contract';
import { channelMessages } from '@kortix/db';
import { and, desc, ilike, inArray, isNull } from 'drizzle-orm';
import { db } from '../../shared/db';
import { listVisibleSpaces } from './access';
import { withReactions } from './messages';
import { workspacePeople } from './people';
import { ChannelError, type ChannelActor } from './types';

/** `%` and `_` match themselves. */
function likePattern(q: string): string {
  return `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

export async function channelSearch(actor: ChannelActor, query: string, agentNames: readonly string[]): Promise<ChannelSearchResult> {
  const q = query.trim();
  if (q.length === 0 || q.length > 200) throw new ChannelError(422, 'channel_invalid', 'q needs 1 to 200 characters.');
  const needle = q.toLowerCase();
  const limit = CHANNEL_LIMITS.search_results;
  const spaces = await listVisibleSpaces(actor);
  const ids = spaces.map((space) => space.spaceId);
  const rows = ids.length
    ? await db
        .select()
        .from(channelMessages)
        .where(and(inArray(channelMessages.spaceId, ids), isNull(channelMessages.deletedAt), ilike(channelMessages.text, likePattern(q))))
        .orderBy(desc(channelMessages.createdAt))
        .limit(limit)
    : [];
  const people = await workspacePeople(actor);
  return {
    query: q,
    messages: await withReactions(rows),
    spaces: spaces
      .filter((space) => space.kind === 'channel')
      .filter((space) => [space.name, space.slug ?? '', space.description ?? ''].some((value) => value.toLowerCase().includes(needle)))
      .slice(0, limit)
      .map((space) => ({ space_id: space.spaceId, kind: space.kind, name: space.name, slug: space.slug, description: space.description })),
    people: people
      .filter((person) => person.name.toLowerCase().includes(needle))
      .slice(0, limit)
      .map((person) => ({ user_id: person.userId, name: person.name, avatar_url: person.avatarUrl })),
    agents: agentNames
      .filter((name) => name.toLowerCase().includes(needle))
      .slice(0, limit)
      .map((name) => ({ name })),
  };
}
