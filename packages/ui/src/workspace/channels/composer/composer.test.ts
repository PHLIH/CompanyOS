import { describe, expect, test } from 'bun:test';

import { matchTier, normalizeEmoji, rankEmoji, rankMentions, type CompletionItem } from './completions';
import { docToText, textToDoc } from './serialize';

const namer = (ref: { kind: string; id: string }) => ({ 'u-ana': 'Ana Lima', scout: 'Scout', s1: 'general' } as Record<string, string>)[ref.id] ?? null;

describe('composer document ↔ message text', () => {
  test('chips serialize to mention tokens and lines to newlines', () => {
    const text = 'hi <@user:u-ana>\nask <@agent:scout> in <#space:s1>';
    const doc = textToDoc(text, namer);
    expect(doc.content?.[0]?.content?.[1]).toEqual({ type: 'channelMention', attrs: { kind: 'user', id: 'u-ana', label: 'Ana Lima' } });
    expect(docToText(doc)).toBe(text);
  });

  test('trailing blank lines and spaces are dropped, inner blank lines kept', () => {
    expect(docToText(textToDoc('one\n\ntwo\n\n', namer))).toBe('one\n\ntwo');
  });

  test('an unknown person still round-trips by id', () => {
    const doc = textToDoc('<@user:u-gone>', namer);
    expect(docToText(doc)).toBe('<@user:u-gone>');
  });
});

describe('completions', () => {
  const items: CompletionItem[] = [
    { kind: 'agent', id: 'release-captain', label: 'Release Captain', member: true },
    { kind: 'user', id: 'u1', label: 'Rebecca Stone', member: false },
    { kind: 'user', id: 'u2', label: 'Ren', member: true },
    { kind: 'agent', id: 'researcher', label: 'Researcher', member: false },
  ];

  test('match tiers: exact, prefix, word, word prefix, no substring', () => {
    expect(matchTier('Ren', 'ren')).toBe(0);
    expect(matchTier('Release Captain', 'rel')).toBe(1);
    expect(matchTier('Release Captain', 'captain')).toBe(2);
    expect(matchTier('Release Captain', 'cap')).toBe(3);
    expect(matchTier('Release Captain', 'apt')).toBe(null);
  });

  test('members lead, then match strength, then people before agents', () => {
    expect(rankMentions('re', items).map((item) => item.id)).toEqual(['u2', 'release-captain', 'u1', 'researcher']);
    expect(rankMentions('ren', items).map((item) => item.id)).toEqual(['u2']);
  });

  test(': needs two characters and ranks the shortest name first', () => {
    const entries = [
      { emoji: '👍️', label: 'thumbs up', tags: ['+1', 'like'] },
      { emoji: '🎉', label: 'party popper', tags: ['tada'] },
      { emoji: '🥳', label: 'partying face' },
    ];
    expect(rankEmoji('p', entries)).toEqual([]);
    expect(rankEmoji('part', entries).map((item) => item.label)).toEqual(['party_popper', 'partying_face']);
    expect(rankEmoji('tada', entries).map((item) => item.kind === 'emoji' && item.emoji)).toEqual(['🎉']);
  });

  test('the picker and the bar give one reaction for 👍', () => {
    expect(normalizeEmoji('👍️')).toBe('👍');
  });
});
