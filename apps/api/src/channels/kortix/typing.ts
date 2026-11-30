/**
 * "Someone is typing" (Channels v2). Never stored: one NOTIFY on
 * `kortix_channel_typing` reaches every replica, whose open streams of the
 * workspace pass it to the people who may read the space. A lost one costs a
 * typing indicator.
 */
import { onChannelTypingNotify, publishChannelTyping } from '../../shared/pg-broadcast';
import { isUuid } from '../../shared/validate';
import { loadReadableSpace } from './access';
import type { ChannelActor } from './types';

export interface TypingSignal {
  projectId: string;
  spaceId: string;
  threadRootId: string | null;
  userId: string;
  at: string;
}

/** `POST /spaces/:spaceId/typing`. */
export async function sendTyping(actor: ChannelActor, spaceId: string, threadRootId: string | null): Promise<void> {
  const space = await loadReadableSpace(actor, spaceId);
  const signal: TypingSignal = {
    projectId: actor.projectId,
    spaceId: space.spaceId,
    threadRootId,
    userId: actor.userId,
    at: new Date().toISOString(),
  };
  publishChannelTyping(JSON.stringify(signal));
}

function parseTyping(payload: string): TypingSignal | null {
  try {
    const value = JSON.parse(payload) as Partial<TypingSignal>;
    if (!isUuid(value.projectId) || !isUuid(value.spaceId) || !isUuid(value.userId)) return null;
    return {
      projectId: value.projectId,
      spaceId: value.spaceId,
      userId: value.userId,
      threadRootId: isUuid(value.threadRootId) ? value.threadRootId : null,
      at: typeof value.at === 'string' ? value.at : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

/** Subscribe to typing signals. Returns the unsubscribe. */
export function onTyping(handler: (signal: TypingSignal) => void): () => void {
  return onChannelTypingNotify((payload) => {
    const signal = parseTyping(payload);
    if (signal) handler(signal);
  });
}
