/**
 * The rows a conversation draws, from its messages (Buzz spec §2.3, §2.5,
 * §2.6): day dividers, the fixed "New" line, and message rows grouped by
 * author. Pure: the view passes the clock and the read position at entry.
 */
import { sameDay } from './time-format';
import type { ChannelAuthor, MessageView } from './types';

/** A message continues the previous row's group within this window (Buzz 1.0: 5 min). */
export const GROUP_WINDOW_MS = 5 * 60_000;

export type TimelineItem =
  | { kind: 'day'; key: string; date: Date }
  | { kind: 'new'; key: string }
  | { kind: 'message'; key: string; message: MessageView; continued: boolean };

export interface TimelineOptions {
  /**
   * The viewer's read position when they opened the conversation. The "New"
   * line goes above the first later message by someone else, and only when a
   * read message is loaded above it. Null: no line.
   */
  newAfterSeq: number | null;
  viewerId: string | null;
}

function sameAuthor(a: ChannelAuthor, b: ChannelAuthor): boolean {
  return a.kind === b.kind && a.id === b.id;
}

/** `b` continues `a`'s group: same author, same day, at most 5 minutes apart, both plain channel messages. */
export function continuesGroup(a: MessageView, b: MessageView): boolean {
  if (a.author.kind === 'system' || b.author.kind === 'system') return false;
  if (!sameAuthor(a.author, b.author)) return false;
  // A reply also sent to the channel stands alone, as Buzz's "sent from thread".
  if (b.alsoInChannel && b.threadRootId) return false;
  const at = new Date(a.createdAt);
  const bt = new Date(b.createdAt);
  if (!sameDay(at, bt)) return false;
  const delta = bt.getTime() - at.getTime();
  return delta >= 0 && delta <= GROUP_WINDOW_MS;
}

/** The seq above which the "New" line sits, or null. */
export function newLineSeq(messages: readonly MessageView[], options: TimelineOptions): number | null {
  const { newAfterSeq, viewerId } = options;
  if (newAfterSeq === null) return null;
  const hasRead = messages.some((message) => message.seq <= newAfterSeq);
  if (!hasRead) return null;
  const first = messages.find(
    (message) => message.seq > newAfterSeq && !(message.author.kind === 'person' && message.author.id === viewerId),
  );
  return first ? first.seq : null;
}

/** Rows in display order. `messages` must be sorted by `seq`, oldest first. */
export function buildTimeline(messages: readonly MessageView[], options: TimelineOptions): TimelineItem[] {
  const items: TimelineItem[] = [];
  const lineSeq = newLineSeq(messages, options);
  let previous: MessageView | null = null;
  for (const message of messages) {
    const date = new Date(message.createdAt);
    let breaks = false;
    if (!previous || !sameDay(new Date(previous.createdAt), date)) {
      items.push({ kind: 'day', key: `day-${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`, date });
      breaks = true;
    }
    if (lineSeq !== null && message.seq === lineSeq) {
      items.push({ kind: 'new', key: 'new-line' });
      breaks = true;
    }
    const continued = !breaks && previous !== null && continuesGroup(previous, message);
    items.push({ kind: 'message', key: message.clientId ?? message.id, message, continued });
    previous = message;
  }
  return items;
}

/** Messages that count as unread for the viewer: later than `lastReadSeq` and not their own. */
export function unreadAfter(messages: readonly MessageView[], lastReadSeq: number, viewerId: string | null): MessageView[] {
  return messages.filter(
    (message) => message.seq > lastReadSeq && !(message.author.kind === 'person' && message.author.id === viewerId),
  );
}

/** Merges a page or a live event into a sorted list: one row per id, server rows replace optimistic ones by `clientId`. */
export function mergeMessages(current: readonly MessageView[], incoming: readonly MessageView[]): MessageView[] {
  const byKey = new Map<string, MessageView>();
  for (const message of current) byKey.set(message.id, message);
  for (const message of incoming) {
    if (message.clientId) {
      for (const [key, existing] of byKey) {
        if (existing.clientId === message.clientId && existing.id !== message.id) byKey.delete(key);
      }
    }
    byKey.set(message.id, message);
  }
  return [...byKey.values()].sort((a, b) => a.seq - b.seq || a.createdAt.localeCompare(b.createdAt));
}

/** The viewer's newest message that they may edit (↑ in an empty composer). */
export function lastOwnMessage(messages: readonly MessageView[], viewerId: string | null): MessageView | null {
  if (!viewerId) return null;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.author.kind === 'person' && message.author.id === viewerId && !message.delivery) return message;
  }
  return null;
}

/** An emoji-only message (up to 3 emoji, no other text) renders large, as in Slack. */
export function isEmojiOnly(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 24) return false;
  const stripped = trimmed.replace(/\p{Extended_Pictographic}|\p{Emoji_Modifier}|‍|️|\s/gu, '');
  if (stripped.length > 0) return false;
  const count = [...trimmed.matchAll(/\p{Extended_Pictographic}/gu)].length;
  return count > 0 && count <= 3;
}
