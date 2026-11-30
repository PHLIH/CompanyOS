/**
 * The message list as a reader sees it, rendered from fixtures: one day
 * divider, the fixed "New" line above the first unread message, grouped rows
 * that drop the repeated byline, "(edited)", a reaction pill, and a thread
 * summary with its reply count.
 */
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import { MessageList } from './message-list';
import type { MessageActions } from './message-row';
import type { MessageView } from './model/types';

const ANA = { kind: 'person' as const, id: 'u-ana', name: 'Ana Lima' };
const SCOUT = { kind: 'agent' as const, id: 'scout', name: 'Scout' };
const today = new Date();
const at = (minutes: number) => new Date(today.getFullYear(), today.getMonth(), today.getDate(), 9, minutes).toISOString();

function msg(seq: number, minutes: number, author: MessageView['author'], extra: Partial<MessageView> = {}): MessageView {
  return {
    id: `m${seq}`,
    seq,
    spaceId: 's1',
    threadRootId: null,
    author,
    text: `message number ${seq}`,
    createdAt: at(minutes),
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

const actions: MessageActions = { react: () => undefined, linkOf: () => 'http://x/m', reply: () => undefined };

describe('MessageList', () => {
  const html = renderToStaticMarkup(
    <MessageList
      messages={[
        msg(1, 0, ANA),
        msg(2, 2, ANA, { editedAt: at(3), reactions: [{ emoji: '🎉', count: 2, mine: true, names: ['Ana Lima', 'Bo'] }] }),
        msg(3, 4, SCOUT, { replyCount: 3, replyParticipants: [ANA] }),
      ]}
      viewerId="u-bo"
      locale="en-US"
      actions={actions}
      newAfterSeq={2}
      isLoading={false}
      error={null}
      onRetry={() => undefined}
      hasOlder={false}
      loadingOlder={false}
      onLoadOlder={() => undefined}
    />,
  );

  test('one day divider, then the New line right above the first unread message', () => {
    expect(html.match(/role="separator"/g)?.length).toBe(2);
    expect(html.indexOf('data-new-line')).toBeGreaterThan(html.indexOf('message number 2'));
    expect(html.indexOf('data-new-line')).toBeLessThan(html.indexOf('message number 3'));
  });

  test('a grouped row keeps its author for screen readers only', () => {
    expect(html.match(/Ana Lima<\/span><\/button>/g)?.length ?? 0).toBe(1);
    expect(html).toContain('<span class="sr-only">Ana Lima</span>');
  });

  test('(edited), the viewer’s reaction pressed with its count, and the thread summary', () => {
    expect(html).toContain('edited');
    expect(html).toMatch(/aria-pressed="true"[^>]*>.*🎉.*2/);
    expect(html).toContain('data-message-seq="3"');
    expect(html).toMatch(/replies/);
  });
});
