import { expect, test } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';
import type { ChannelMessage, ChannelMessagePage, ChannelOverview, ChannelThread } from '../core/rest/projects-client/channel-messages';
import type { ChannelStreamEvent } from '../core/stream/channel-stream';
import { applyChannelStreamEvent, channelTypingSnapshot, insertOptimisticChannelMessage } from './channel-cache';
import { qk } from './query-keys';

function message(overrides: Partial<ChannelMessage> = {}): ChannelMessage {
  return {
    message_id: 'm1',
    space_id: 's1',
    seq: 1,
    thread_root_id: null,
    author_kind: 'person',
    author_user_id: 'u1',
    author_agent_name: null,
    session_id: null,
    request_message_id: null,
    text: 'hi',
    mentions: { users: [], agents: [], spaces: [] },
    attachments: [],
    also_in_channel: false,
    reply_count: 0,
    last_reply_at: null,
    reply_participants: [],
    reactions: [],
    client_id: null,
    edited_at: null,
    deleted_at: null,
    created_at: '2026-11-30T10:00:00.000Z',
    ...overrides,
  };
}

const created = (m: ChannelMessage, id: number): ChannelStreamEvent => ({ event_id: id, space_id: m.space_id, at: m.created_at, type: 'message.created', payload: { message: m } });

test('a created message lands in its space page and its thread; an agent run lands in the overview', () => {
  const client = new QueryClient();
  const page: ChannelMessagePage = { messages: [message()], has_more_before: false, has_more_after: false, last_seq: 1 };
  const thread: ChannelThread = { root: message(), replies: [], has_more: false };
  const overview: ChannelOverview = {
    spaces: [{ space_id: 's1', kind: 'channel', last_seq: 1, last_read_seq: 1, unread_count: 0, mention_count: 0, unread_threads: 0, muted: false, last_message_at: null, working_runs: [], participant_ids: [] }],
    inbox_unread: 0,
    cursor: 1,
  };
  client.setQueryData(qk.project.channelMessages('p1', 's1'), page);
  client.setQueryData(qk.project.channelThread('p1', 's1', 'm1'), thread);
  client.setQueryData(qk.project.channelOverview('p1'), overview);

  applyChannelStreamEvent(client, 'p1', created(message({ message_id: 'm2', seq: 2 }), 2));
  applyChannelStreamEvent(client, 'p1', created(message({ message_id: 'r1', seq: 3, thread_root_id: 'm1' }), 3));
  const run = {
    run_id: 'run1', space_id: 's1', thread_root_id: 'm1', agent_name: 'researcher', session_id: null, trigger_message_id: 'm1',
    state: 'working' as const, step: 'Reading', error: null, started_at: 'x', ended_at: null, created_at: 'x', updated_at: 'x',
  };
  applyChannelStreamEvent(client, 'p1', { event_id: 4, space_id: 's1', at: 'x', type: 'agent_run.updated', payload: { run } });

  expect(client.getQueryData<ChannelMessagePage>(qk.project.channelMessages('p1', 's1'))!.messages.map((m) => m.message_id)).toEqual(['m1', 'm2']);
  expect(client.getQueryData<ChannelThread>(qk.project.channelThread('p1', 's1', 'm1'))!.replies.map((m) => m.message_id)).toEqual(['r1']);
  const after = client.getQueryData<ChannelOverview>(qk.project.channelOverview('p1'))!;
  expect(after.spaces[0]!.last_seq).toBe(3);
  expect(after.spaces[0]!.working_runs.map((r) => r.run_id)).toEqual(['run1']);
  expect(after.cursor).toBe(4);

  applyChannelStreamEvent(client, 'p1', { event_id: 5, space_id: 's1', at: 'x', type: 'agent_run.updated', payload: { run: { ...run, state: 'done' } } });
  expect(client.getQueryData<ChannelOverview>(qk.project.channelOverview('p1'))!.spaces[0]!.working_runs).toEqual([]);
});

test('an optimistic post shows at once and the server copy replaces it by client_id', () => {
  const client = new QueryClient();
  client.setQueryData<ChannelMessagePage>(qk.project.channelMessages('p1', 's1'), { messages: [message()], has_more_before: false, has_more_after: false, last_seq: 1 });
  insertOptimisticChannelMessage(client, 'p1', 's1', { text: 'yo', client_id: 'c9' }, 'u1');
  let page = client.getQueryData<ChannelMessagePage>(qk.project.channelMessages('p1', 's1'))!;
  expect(page.messages.map((m) => [m.client_id, m.pending === true])).toEqual([[null, false], ['c9', true]]);

  applyChannelStreamEvent(client, 'p1', created(message({ message_id: 'm2', seq: 2, client_id: 'c9', text: 'yo' }), 2));
  page = client.getQueryData<ChannelMessagePage>(qk.project.channelMessages('p1', 's1'))!;
  expect(page.messages.map((m) => m.message_id)).toEqual(['m1', 'm2']);
  expect(page.messages[1]!.pending).toBeUndefined();
});

test('typing frames show for 6 s and never for the sender of a message that landed', () => {
  const client = new QueryClient();
  const now = Date.now();
  applyChannelStreamEvent(client, 'p1', { event_id: null, space_id: 's1', at: 'x', type: 'typing', payload: { user_id: 'u2', thread_root_id: null } }, now);
  expect(channelTypingSnapshot('p1', 's1', null, now + 1_000)).toEqual(['u2']);
  expect(channelTypingSnapshot('p1', 's1', null, now + 7_000)).toEqual([]);
  applyChannelStreamEvent(client, 'p1', { event_id: null, space_id: 's1', at: 'x', type: 'typing', payload: { user_id: 'u2', thread_root_id: null } }, now);
  applyChannelStreamEvent(client, 'p1', created(message({ message_id: 'm3', seq: 3, author_user_id: 'u2' }), 3), now);
  expect(channelTypingSnapshot('p1', 's1', null, now + 1_000)).toEqual([]);
});
