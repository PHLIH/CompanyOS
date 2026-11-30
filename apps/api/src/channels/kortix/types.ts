/**
 * Shared shapes of the Kortix channel services (Channels v2). A service takes a
 * `ChannelActor` (plain values the route builds from the request), never a
 * Hono context.
 */
import type { channelAgentRuns, channelMessages, projectSpaces } from '@kortix/db';
import type { db } from '../../shared/db';

/** Who acts, in which workspace. `bound`: the session of a session-bound token, null for a person. */
export interface ChannelActor {
  projectId: string;
  accountId: string;
  userId: string;
  bound: string | null;
}

export type SpaceRow = typeof projectSpaces.$inferSelect;
export type ChannelMessageRow = typeof channelMessages.$inferSelect;
export type ChannelAgentRunRow = typeof channelAgentRuns.$inferSelect;
export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** A service refusal the route maps to an HTTP answer. */
export class ChannelError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 422,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export const spaceNotFound = () => new ChannelError(404, 'space_not_found', 'Channel not found.');
export const messageNotFound = () => new ChannelError(404, 'message_not_found', 'Message not found.');
