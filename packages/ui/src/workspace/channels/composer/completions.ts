/**
 * What `@`, `#` and `:` offer in the channel composer (Buzz spec §4.7, §4.8),
 * and in which order. Pure: the composer hands in the candidates.
 */

export type CompletionItem =
  | { kind: 'user'; id: string; label: string; avatarUrl?: string | null; member: boolean }
  | { kind: 'agent'; id: string; label: string; member: boolean }
  | { kind: 'space'; id: string; label: string; isPrivate: boolean; member: boolean }
  | { kind: 'emoji'; id: string; label: string; emoji: string };

/** Rows a menu shows at most. */
export const COMPLETION_LIMIT = 8;

/**
 * How well `query` names `label`: 0 exact, 1 prefix, 2 a word equals it,
 * 3 a word starts with it, null no match. No substring matching (Buzz).
 */
export function matchTier(label: string, query: string): number | null {
  const name = label.toLowerCase();
  const q = query.toLowerCase().trim();
  if (!q) return 3;
  if (name === q) return 0;
  if (name.startsWith(q)) return 1;
  const words = name.split(/[\s\-_.]+/).filter(Boolean);
  if (words.some((word) => word === q)) return 2;
  if (words.some((word) => word.startsWith(q))) return 3;
  return null;
}

/** People and agents for `@`: members before outsiders, then match strength, then people before agents, then A–Z. */
export function rankMentions(query: string, items: readonly CompletionItem[], limit = COMPLETION_LIMIT): CompletionItem[] {
  const scored: { item: CompletionItem; score: number[] }[] = [];
  for (const item of items) {
    const tier = matchTier(item.label, query) ?? (item.kind === 'agent' ? matchTier(item.id, query) : null);
    if (tier === null) continue;
    const member = 'member' in item && item.member ? 0 : 1;
    const kind = item.kind === 'user' ? 0 : 1;
    scored.push({ item, score: [member, tier, kind] });
  }
  scored.sort((a, b) => {
    for (let index = 0; index < a.score.length; index += 1) {
      const delta = a.score[index]! - b.score[index]!;
      if (delta !== 0) return delta;
    }
    return a.item.label.localeCompare(b.item.label);
  });
  return scored.slice(0, limit).map((entry) => entry.item);
}

/** One emoji of the emojibase dataset the app serves at `/emojibase/en/data.json`. */
export interface EmojiEntry {
  emoji: string;
  label: string;
  tags?: string[];
}

/** `:` + 2 or more characters: emoji whose name or tag starts with the query, shortest name first. */
export function rankEmoji(query: string, entries: readonly EmojiEntry[], limit = COMPLETION_LIMIT): CompletionItem[] {
  const q = query.toLowerCase().replace(/_/g, ' ');
  if (q.length < 2) return [];
  const out: { item: CompletionItem; tier: number }[] = [];
  for (const entry of entries) {
    const tier = matchTier(entry.label, q) ?? ((entry.tags ?? []).some((tag) => tag.toLowerCase().startsWith(q)) ? 4 : null);
    if (tier === null) continue;
    out.push({ item: { kind: 'emoji', id: entry.label, label: entry.label.replace(/\s+/g, '_'), emoji: entry.emoji }, tier });
  }
  out.sort((a, b) => a.tier - b.tier || a.item.label.length - b.item.label.length);
  return out.slice(0, limit).map((entry) => entry.item);
}

/** Strips the emoji variation selector, so 👍 from the bar and 👍️ from the picker are one reaction. */
export function normalizeEmoji(emoji: string): string {
  return emoji.replace(/️/g, '');
}
