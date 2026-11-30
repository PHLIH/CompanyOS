/**
 * Small rules of a conversation that the views share: drafts, reactions,
 * typing, DM names and sidebar navigation (Buzz spec §1.7, §4.6, §4.9, §5.4, §8).
 */
import type { ConversationSummary, ReactionView, TypingView } from './types';

/* ── Drafts ─────────────────────────────────────────────────────────────── */

/** One draft per conversation and per thread (`draft:<space>[:thread:<root>]`). */
export function draftKey(spaceId: string, threadRootId: string | null = null): string {
  return threadRootId ? `kortix:channel-draft:${spaceId}:thread:${threadRootId}` : `kortix:channel-draft:${spaceId}`;
}

/** The saved draft, or empty. Storage that throws (private mode) reads as empty. */
export function readDraft(key: string): string {
  try {
    return globalThis.localStorage?.getItem(key) ?? '';
  } catch {
    return '';
  }
}

/** Saves a draft; an empty one is removed. Storage that throws is ignored: a draft is a convenience. */
export function writeDraft(key: string, text: string): void {
  try {
    if (text.trim()) globalThis.localStorage?.setItem(key, text);
    else globalThis.localStorage?.removeItem(key);
  } catch {
    // A draft is a convenience; a full or blocked storage drops it.
  }
}

/* ── Reactions ──────────────────────────────────────────────────────────── */

/** The reactions after the viewer adds or removes `emoji`: the optimistic state. */
export function toggleReaction(reactions: readonly ReactionView[], emoji: string, add: boolean, viewerName: string): ReactionView[] {
  const index = reactions.findIndex((reaction) => reaction.emoji === emoji);
  if (add) {
    if (index === -1) return [...reactions, { emoji, count: 1, mine: true, names: [viewerName] }];
    const current = reactions[index]!;
    if (current.mine) return [...reactions];
    const next = [...reactions];
    next[index] = { ...current, count: current.count + 1, mine: true, names: [viewerName, ...current.names] };
    return next;
  }
  if (index === -1 || !reactions[index]!.mine) return [...reactions];
  const current = reactions[index]!;
  if (current.count <= 1) return reactions.filter((_, i) => i !== index);
  const next = [...reactions];
  next[index] = {
    ...current,
    count: current.count - 1,
    mine: false,
    names: current.names.filter((name) => name !== viewerName),
  };
  return next;
}

/** The hint of a reaction pill: who reacted, the viewer as `you` first. */
export function reactorNames(reaction: ReactionView, you: string): string[] {
  const others = reaction.names.filter((name) => name !== you);
  return reaction.mine ? [you, ...others.slice(0, Math.max(0, reaction.count - 1))] : others;
}

/* ── Typing ─────────────────────────────────────────────────────────────── */

/** A typing entry expires this long after its last event (contract: 6 s). */
export const TYPING_TTL_MS = 6_000;
/** A person sends a typing event at most this often (Buzz: 3 s). */
export const TYPING_THROTTLE_MS = 3_000;

/** Who types in one composer now, newest event first, without the viewer. */
export function activeTyping(
  entries: readonly TypingView[],
  threadRootId: string | null,
  viewerId: string | null,
  nowMs: number,
): TypingView[] {
  const latest = new Map<string, TypingView>();
  for (const entry of entries) {
    if (entry.threadRootId !== threadRootId || entry.userId === viewerId) continue;
    if (nowMs - entry.at > TYPING_TTL_MS) continue;
    const seen = latest.get(entry.userId);
    if (!seen || seen.at < entry.at) latest.set(entry.userId, entry);
  }
  return [...latest.values()].sort((a, b) => b.at - a.at);
}

/** Which typing sentence to show, and its values: "Ana is typing", "Ana and Bo are typing", "Ana, Bo and 2 others are typing". */
export function typingSentence(names: readonly string[]):
  | { key: 'one'; values: { a: string } }
  | { key: 'two'; values: { a: string; b: string } }
  | { key: 'many'; values: { a: string; b: string; count: number } }
  | null {
  if (names.length === 0) return null;
  if (names.length === 1) return { key: 'one', values: { a: names[0]! } };
  if (names.length === 2) return { key: 'two', values: { a: names[0]!, b: names[1]! } };
  return { key: 'many', values: { a: names[0]!, b: names[1]!, count: names.length - 2 } };
}

/* ── Person DMs ─────────────────────────────────────────────────────────── */

/** A DM's name: the other people sorted, the first 3 joined, then `+N`. Empty: null (the host says "Notes to self"). */
export function directName(names: readonly string[]): string | null {
  const sorted = [...names].sort((a, b) => a.localeCompare(b));
  if (sorted.length === 0) return null;
  const head = sorted.slice(0, 3).join(', ');
  return sorted.length > 3 ? `${head} +${sorted.length - 3}` : head;
}

/* ── Sidebar navigation (⌥↑/↓, ⌥⇧↑/↓) ──────────────────────────────────── */

/** A conversation the viewer should look at: unread messages, or a mention in a muted one. */
export function isUnread(summary: Pick<ConversationSummary, 'unread' | 'mentions' | 'muted'>): boolean {
  if (summary.mentions > 0) return true;
  return !summary.muted && summary.unread > 0;
}

/**
 * The conversation one step away from `currentId` in sidebar order, wrapping.
 * `onlyUnread`: the next one that is unread. Null when there is none.
 */
export function stepConversation<T extends { spaceId: string }>(
  order: readonly T[],
  currentId: string | null,
  direction: 1 | -1,
  isCandidate: (item: T) => boolean = () => true,
): T | null {
  if (order.length === 0) return null;
  const start = currentId ? order.findIndex((item) => item.spaceId === currentId) : -1;
  for (let step = 1; step <= order.length; step += 1) {
    const index = (((start + direction * step) % order.length) + order.length) % order.length;
    const item = order[index]!;
    if (item.spaceId === currentId) continue;
    if (isCandidate(item)) return item;
  }
  return null;
}
