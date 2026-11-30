/**
 * The threads a person follows (Channels v2), as SQL: a thread root of the
 * given spaces that has replies and that they wrote, replied in, or were
 * mentioned in. The overview counts its unread replies, the inbox lists them,
 * and "mark all read" moves them.
 */
import { sql, type SQL } from 'drizzle-orm';

/** `select root message_id, space_id, max reply seq` of the threads `userId` follows in `spaceIds`. */
export function followedThreadsSql(userId: string, spaceIds: readonly string[]): SQL {
  const spaces = sql.join(spaceIds.map((id) => sql`${id}::uuid`), sql`, `);
  const mention = sql`jsonb_build_object('users', jsonb_build_array(${userId}::text))`;
  return sql`
    select r.message_id, r.space_id,
           (select max(x.seq) from kortix.channel_messages x where x.thread_root_id = r.message_id) as max_seq
      from kortix.channel_messages r
     where r.space_id in (${spaces})
       and r.thread_root_id is null
       and r.reply_count > 0
       and (r.author_user_id = ${userId}::uuid
            or r.mentions @> ${mention}
            or exists (select 1 from kortix.channel_messages m
                        where m.thread_root_id = r.message_id
                          and (m.author_user_id = ${userId}::uuid or m.mentions @> ${mention})))`;
}
