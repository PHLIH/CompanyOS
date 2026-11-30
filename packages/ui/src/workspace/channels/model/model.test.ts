import { describe, expect, test } from 'bun:test';

import {
  activeTyping,
  directName,
  draftKey,
  isUnread,
  stepConversation,
  toggleReaction,
  typingSentence,
} from './conversation';
import { mentionLabel, mentionToken, mentionsIn, plainMentions, previewText, splitMentions } from './mention-tokens';
import { dayLabel, elapsedLabel, gutterTime, shortRelative } from './time-format';
import { buildTimeline, isEmojiOnly, lastOwnMessage, mergeMessages, newLineSeq } from './timeline';
import type { MessageView } from './types';

const ANA = { kind: 'person' as const, id: 'u-ana', name: 'Ana' };
const BO = { kind: 'person' as const, id: 'u-bo', name: 'Bo' };
const SCOUT = { kind: 'agent' as const, id: 'scout', name: 'Scout' };

function msg(seq: number, at: string, author: MessageView['author'] = ANA, extra: Partial<MessageView> = {}): MessageView {
  return {
    id: `m${seq}`,
    seq,
    spaceId: 's1',
    threadRootId: null,
    author,
    text: `message ${seq}`,
    createdAt: at,
    editedAt: null,
    reactions: [],
    replyCount: 0,
    lastReplyAt: null,
    replyParticipants: [],
    alsoInChannel: false,
    sessionId: null,
    attachments: [],
    ...extra,
  };
}

describe('mention tokens', () => {
  test('splits text and the three token kinds in order', () => {
    const segments = splitMentions('hi <@user:u-1>, ask <@agent:release-captain> in <#space:s-9>!');
    expect(segments.map((s) => (s.type === 'text' ? s.text : `${s.mention.kind}:${s.mention.id}`))).toEqual([
      'hi ',
      'user:u-1',
      ', ask ',
      'agent:release-captain',
      ' in ',
      'space:s-9',
      '!',
    ]);
  });

  test('round-trips a token and deduplicates mentions', () => {
    expect(mentionToken({ kind: 'agent', id: 'scout' })).toBe('<@agent:scout>');
    expect(mentionToken({ kind: 'space', id: 's1' })).toBe('<#space:s1>');
    expect(mentionsIn('<@agent:scout> and <@agent:scout> <@user:u>')).toEqual([
      { kind: 'agent', id: 'scout' },
      { kind: 'user', id: 'u' },
    ]);
  });

  test('labels and plain text name every mention, unknown people stay anonymous', () => {
    const namer = (ref: { kind: string; id: string }) => (ref.id === 'u-ana' ? 'Ana' : ref.id === 's1' ? 'general' : null);
    expect(plainMentions('<@user:u-ana> see <#space:s1>', namer)).toBe('@Ana see #general');
    expect(mentionLabel({ kind: 'user', id: 'nope' }, namer)).toBe('@someone');
    expect(mentionLabel({ kind: 'agent', id: 'scout' }, namer)).toBe('@scout');
  });

  test('a preview drops markdown, collapses lines and cuts long text', () => {
    const namer = () => 'Ana';
    expect(previewText('**Ship** it\n\n> now <@user:x>', namer)).toBe('Ship it now @Ana');
    expect(previewText('a'.repeat(200), namer, 10)).toBe(`${'a'.repeat(9)}…`);
  });
});

describe('time labels', () => {
  const now = new Date(2026, 10, 30, 15, 0, 0);
  const labels = { today: 'Today', yesterday: 'Yesterday' };
  test('day dividers read Today, Yesterday, a weekday, then a date', () => {
    expect(dayLabel(new Date(2026, 10, 30, 1), now, 'en-US', labels)).toBe('Today');
    expect(dayLabel(new Date(2026, 10, 29, 23), now, 'en-US', labels)).toBe('Yesterday');
    expect(dayLabel(new Date(2026, 10, 26, 9), now, 'en-US', labels)).toBe('Thursday');
    expect(dayLabel(new Date(2026, 5, 20, 9), now, 'en-US', labels)).toBe('Saturday, June 20');
    expect(dayLabel(new Date(2025, 5, 20, 9), now, 'en-US', labels)).toBe('June 20, 2025');
  });

  test('the elapsed timer ticks s, then m s, then h m', () => {
    expect(elapsedLabel(0, 999)).toBe('0s');
    expect(elapsedLabel(0, 42_000)).toBe('42s');
    expect(elapsedLabel(0, 185_000)).toBe('3m 05s');
    expect(elapsedLabel(0, 3_720_000)).toBe('1h 02m');
    expect(elapsedLabel(10_000, 0)).toBe('0s');
  });

  test('the gutter time has no day period', () => {
    expect(gutterTime(new Date(2026, 10, 30, 14, 34), 'en-US')).toBe('2:34');
  });

  test('a short relative time steps from now to a date', () => {
    expect(shortRelative(new Date(now.getTime() - 30_000), now, 'en-US', 'now')).toBe('now');
    expect(shortRelative(new Date(now.getTime() - 5 * 60_000), now, 'en-US', 'now')).toBe('5m');
    expect(shortRelative(new Date(now.getTime() - 3 * 3_600_000), now, 'en-US', 'now')).toBe('3h');
  });
});

describe('timeline', () => {
  test('groups one author within 5 minutes and breaks on a new author, a gap or a new day', () => {
    const items = buildTimeline(
      [
        msg(1, '2026-11-30T10:00:00'),
        msg(2, '2026-11-30T10:04:00'),
        msg(3, '2026-11-30T10:10:00'),
        msg(4, '2026-11-30T10:11:00', SCOUT),
        msg(5, '2026-12-01T10:11:30', SCOUT),
      ],
      { newAfterSeq: null, viewerId: null },
    );
    expect(items.map((item) => (item.kind === 'message' ? `${item.message.seq}${item.continued ? '+' : ''}` : item.kind))).toEqual([
      'day',
      '1',
      '2+',
      '3',
      '4',
      'day',
      '5',
    ]);
  });

  test('the New line sits above the first unread message by someone else, once a read one is loaded', () => {
    const messages = [msg(1, '2026-11-30T10:00:00'), msg(2, '2026-11-30T10:01:00', BO), msg(3, '2026-11-30T10:02:00', ANA)];
    expect(newLineSeq(messages, { newAfterSeq: 1, viewerId: 'u-bo' })).toBe(3);
    expect(newLineSeq(messages, { newAfterSeq: 1, viewerId: 'u-ana' })).toBe(2);
    expect(newLineSeq(messages, { newAfterSeq: 0, viewerId: 'u-ana' })).toBe(null);
    const items = buildTimeline(messages, { newAfterSeq: 1, viewerId: 'u-ana' });
    const kinds = items.map((item) => (item.kind === 'message' ? `${item.message.seq}${item.continued ? '+' : ''}` : item.kind));
    expect(kinds).toEqual(['day', '1', 'new', '2', '3']);
  });

  test('a server message replaces its optimistic copy by client id and the list stays in seq order', () => {
    const optimistic = msg(Number.MAX_SAFE_INTEGER, '2026-11-30T10:05:00', ANA, { id: 'local-1', clientId: 'c1', delivery: 'sending' });
    const merged = mergeMessages([msg(1, '2026-11-30T10:00:00'), optimistic], [msg(2, '2026-11-30T10:05:00', ANA, { clientId: 'c1' })]);
    expect(merged.map((m) => m.id)).toEqual(['m1', 'm2']);
  });

  test('↑ edits the viewer\'s newest delivered message', () => {
    const messages = [msg(1, '2026-11-30T10:00:00'), msg(2, '2026-11-30T10:01:00', BO), msg(3, '2026-11-30T10:02:00', ANA, { delivery: 'failed' })];
    expect(lastOwnMessage(messages, 'u-ana')?.id).toBe('m1');
    expect(lastOwnMessage(messages, null)).toBe(null);
  });

  test('emoji-only messages are 1 to 3 emoji and nothing else', () => {
    expect(isEmojiOnly('🎉')).toBe(true);
    expect(isEmojiOnly('👍🏽 🎉')).toBe(true);
    expect(isEmojiOnly('🎉🎉🎉🎉')).toBe(false);
    expect(isEmojiOnly('ok 🎉')).toBe(false);
    expect(isEmojiOnly('12')).toBe(false);
  });
});

describe('conversation rules', () => {
  test('a reaction toggles on and off, and the count follows', () => {
    let reactions = toggleReaction([], '👍', true, 'Ana');
    expect(reactions).toEqual([{ emoji: '👍', count: 1, mine: true, names: ['Ana'] }]);
    reactions = toggleReaction([{ emoji: '👍', count: 1, mine: false, names: ['Bo'] }], '👍', true, 'Ana');
    expect(reactions[0]).toMatchObject({ count: 2, mine: true });
    reactions = toggleReaction(reactions, '👍', false, 'Ana');
    expect(reactions[0]).toEqual({ emoji: '👍', count: 1, mine: false, names: ['Bo'] });
    expect(toggleReaction(toggleReaction([], '🎉', true, 'Ana'), '🎉', false, 'Ana')).toEqual([]);
  });

  test('typing drops the viewer, other composers and stale entries', () => {
    const now = 100_000;
    const active = activeTyping(
      [
        { userId: 'u-bo', name: 'Bo', threadRootId: null, at: now - 1_000 },
        { userId: 'u-ana', name: 'Ana', threadRootId: null, at: now - 500 },
        { userId: 'u-cy', name: 'Cy', threadRootId: 'root', at: now - 500 },
        { userId: 'u-di', name: 'Di', threadRootId: null, at: now - 9_000 },
      ],
      null,
      'u-ana',
      now,
    );
    expect(active.map((entry) => entry.name)).toEqual(['Bo']);
    expect(typingSentence(['Bo'])).toEqual({ key: 'one', values: { a: 'Bo' } });
    expect(typingSentence(['A', 'B', 'C', 'D'])).toEqual({ key: 'many', values: { a: 'A', b: 'B', count: 2 } });
    expect(typingSentence([])).toBe(null);
  });

  test('a DM is named by its people, sorted, first three then +N', () => {
    expect(directName(['Zed', 'Ana'])).toBe('Ana, Zed');
    expect(directName(['D', 'C', 'B', 'A', 'E'])).toBe('A, B, C +2');
    expect(directName([])).toBe(null);
  });

  test('drafts are keyed per conversation and per thread', () => {
    expect(draftKey('s1')).toBe('kortix:channel-draft:s1');
    expect(draftKey('s1', 'm9')).toBe('kortix:channel-draft:s1:thread:m9');
  });

  test('⌥↓ steps through conversations and wraps; ⌥⇧↓ skips read ones', () => {
    const order = [
      { spaceId: 'a', unread: 0, mentions: 0, muted: false },
      { spaceId: 'b', unread: 3, mentions: 0, muted: true },
      { spaceId: 'c', unread: 1, mentions: 0, muted: false },
    ];
    expect(stepConversation(order, 'a', 1)?.spaceId).toBe('b');
    expect(stepConversation(order, 'a', -1)?.spaceId).toBe('c');
    expect(stepConversation(order, 'a', 1, isUnread)?.spaceId).toBe('c');
    expect(stepConversation(order, 'c', 1, isUnread)).toBe(null);
  });
});
