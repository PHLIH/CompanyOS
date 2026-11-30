/**
 * Mention tokens in a channel message's text (contract: channels-v2 README,
 * "Mention tokens"): `<@user:UUID>`, `<@agent:NAME>`, `<#space:UUID>`. The
 * server parses them into `mentions`; clients draw them as chips. This module
 * is the one reader and writer of the token syntax in the UI.
 */

export type MentionKind = 'user' | 'agent' | 'space';

export interface MentionRef {
  kind: MentionKind;
  /** A user id, an agent name, or a space id. */
  id: string;
}

export type TextSegment = { type: 'text'; text: string } | { type: 'mention'; mention: MentionRef; raw: string };

const TOKEN = /<(@user|@agent|#space):([^<>\s]+)>/g;

function kindOf(tag: string): MentionKind {
  if (tag === '@user') return 'user';
  if (tag === '@agent') return 'agent';
  return 'space';
}

/** The token for one mention. */
export function mentionToken(ref: MentionRef): string {
  if (ref.kind === 'space') return `<#space:${ref.id}>`;
  return `<@${ref.kind}:${ref.id}>`;
}

/** Text and mention segments, in order. Adjacent text stays one segment. */
export function splitMentions(text: string): TextSegment[] {
  const out: TextSegment[] = [];
  let last = 0;
  for (const match of text.matchAll(TOKEN)) {
    const index = match.index ?? 0;
    if (index > last) out.push({ type: 'text', text: text.slice(last, index) });
    out.push({ type: 'mention', mention: { kind: kindOf(match[1]!), id: match[2]! }, raw: match[0] });
    last = index + match[0].length;
  }
  if (last < text.length) out.push({ type: 'text', text: text.slice(last) });
  return out;
}

/** Every mention in `text`, deduplicated, in first-seen order. */
export function mentionsIn(text: string): MentionRef[] {
  const seen = new Set<string>();
  const out: MentionRef[] = [];
  for (const segment of splitMentions(text)) {
    if (segment.type !== 'mention') continue;
    const key = `${segment.mention.kind}:${segment.mention.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(segment.mention);
  }
  return out;
}

/** Resolves a mention to the name a reader sees, without its `@` or `#`. */
export type MentionNamer = (ref: MentionRef) => string | null;

/** The label of a mention chip: `@Ana`, `@Release Captain`, `#general`. Unknown ids fall back to a short form. */
export function mentionLabel(ref: MentionRef, name: MentionNamer): string {
  const known = name(ref);
  if (ref.kind === 'space') return `#${known ?? 'unknown-channel'}`;
  if (known) return `@${known}`;
  return ref.kind === 'agent' ? `@${ref.id}` : '@someone';
}

/** `text` with every token replaced by its label: previews, notifications, "Copy message". */
export function plainMentions(text: string, name: MentionNamer): string {
  return splitMentions(text)
    .map((segment) => (segment.type === 'text' ? segment.text : mentionLabel(segment.mention, name)))
    .join('');
}

/** One line of preview text: tokens named, markdown marks and line breaks dropped, cut to `max` characters. */
export function previewText(text: string, name: MentionNamer, max = 140): string {
  const flat = plainMentions(text, name)
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[*_~`>#]+/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/** The message mentions this agent by name. */
export function mentionsAgent(text: string, agentName: string): boolean {
  return mentionsIn(text).some((ref) => ref.kind === 'agent' && ref.id === agentName);
}
