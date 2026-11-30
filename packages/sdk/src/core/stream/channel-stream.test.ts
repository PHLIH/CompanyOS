import { beforeEach, expect, test } from 'bun:test';
import { configureKortix } from '../http/config';
import type { ChannelMessage, ChannelMessagePage, ChannelThread } from '../rest/projects-client/channel-messages';
import type { RuntimeEventMessage } from '../runtime/runtime-rest-client';
import { applyChannelEventToPage, applyChannelEventToThread, openChannelStream, upsertChannelMessage, type ChannelStreamEvent } from './channel-stream';

interface FakeConnection {
  url: string;
  auth: string | null;
  push: (frame: Record<string, unknown>, id?: string) => void;
  end: () => void;
  fail: (status: number) => void;
}

let connections: FakeConnection[] = [];

function fakeTransport() {
  return async function* (request: { url: string; headers: Headers; signal: AbortSignal }) {
    const pending: Array<RuntimeEventMessage | 'end' | { status: number }> = [];
    let wake: () => void = () => {};
    const connection: FakeConnection = {
      url: request.url,
      auth: request.headers.get('authorization'),
      push: (frame, id) => {
        pending.push({ data: JSON.stringify(frame), ...(id ? { id } : {}) });
        wake();
      },
      end: () => {
        pending.push('end');
        wake();
      },
      fail: (status) => {
        pending.push({ status });
        wake();
      },
    };
    connections.push(connection);
    request.signal.addEventListener('abort', () => connection.end());
    while (true) {
      if (pending.length === 0) await new Promise<void>((resolve) => (wake = resolve));
      const next = pending.shift()!;
      if (next === 'end') return;
      if ('status' in next) throw Object.assign(new Error('refused'), { status: next.status });
      yield next;
    }
  };
}

const tick = (ms = 2) => new Promise((resolve) => setTimeout(resolve, ms));
const TIMING = { backoffMs: [5], livenessMs: 200 };

beforeEach(() => {
  connections = [];
  configureKortix({ backendUrl: 'http://backend.test/v1', getToken: async () => 'tok', eventStreamTransport: fakeTransport() });
});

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

const created = (m: ChannelMessage, id: number): ChannelStreamEvent => ({
  event_id: id,
  space_id: m.space_id,
  at: m.created_at,
  type: 'message.created',
  payload: { message: m },
});

test('connects with the cursor and the platform auth, delivers frames, and resumes at the last event id', async () => {
  const seen: ChannelStreamEvent[] = [];
  const states: boolean[] = [];
  const stream = openChannelStream({
    projectId: 'p1',
    cursor: 5,
    onEvent: (event) => seen.push(event),
    onConnectionChange: (connected) => states.push(connected),
    timing: TIMING,
  });
  await tick();
  expect(connections[0]!.url).toBe('http://backend.test/v1/workspaces/p1/channels/stream?cursor=5');
  expect(connections[0]!.auth).toBe('Bearer tok');

  connections[0]!.push({ event_id: null, space_id: null, at: 'x', type: 'ready', payload: { cursor: 5 } });
  connections[0]!.push(created(message(), 6) as unknown as Record<string, unknown>, '6');
  await tick();
  expect(seen.map((event) => event.type)).toEqual(['ready', 'message.created']);
  expect(stream.cursor()).toBe(6);
  expect(states).toEqual([true]);

  connections[0]!.end();
  await tick(20);
  expect(states).toEqual([true, false]);
  expect(connections[1]!.url).toBe('http://backend.test/v1/workspaces/p1/channels/stream?cursor=6');
  stream.close();
});

test('a resync frame moves the cursor to the server cursor and calls onResync', async () => {
  let resyncs = 0;
  const stream = openChannelStream({ projectId: 'p1', cursor: 1, onEvent: () => {}, onResync: () => resyncs++, timing: TIMING });
  await tick();
  connections[0]!.push({ event_id: null, space_id: null, at: 'x', type: 'resync', payload: { reason: 'cursor_expired', cursor: 90 } });
  await tick();
  expect(resyncs).toBe(1);
  expect(stream.cursor()).toBe(90);
  stream.close();
});

test('a 403 or 404 ends the stream for good', async () => {
  let ended = null as number | null;
  const stream = openChannelStream({ projectId: 'p1', onEvent: () => {}, onEnded: (status) => (ended = status), timing: TIMING });
  await tick();
  expect(connections[0]!.url).toBe('http://backend.test/v1/workspaces/p1/channels/stream');
  connections[0]!.fail(403);
  await tick(30);
  expect(ended).toBe(403);
  expect(connections).toHaveLength(1);
  stream.close();
});

test('upsert replaces by id, swaps an optimistic post by client_id, and keeps seq order', () => {
  const pending = message({ message_id: 'pending:c1', client_id: 'c1', seq: Number.MAX_SAFE_INTEGER, pending: true });
  const list = upsertChannelMessage([message({ seq: 1 }), pending], message({ message_id: 'm2', client_id: 'c1', seq: 2 }));
  expect(list.map((m) => m.message_id)).toEqual(['m1', 'm2']);
  expect(upsertChannelMessage(list, message({ message_id: 'm1', text: 'edited', seq: 1 }))[0]!.text).toBe('edited');
});

test('a page merges new top-level messages, ignores plain thread replies, applies reactions, thread summaries and deletes', () => {
  const page: ChannelMessagePage = { messages: [message()], has_more_before: false, has_more_after: false, last_seq: 1 };
  let next = applyChannelEventToPage(page, created(message({ message_id: 'm2', seq: 2 }), 2));
  expect(next.messages.map((m) => m.message_id)).toEqual(['m1', 'm2']);
  expect(next.last_seq).toBe(2);
  next = applyChannelEventToPage(next, created(message({ message_id: 'r1', seq: 3, thread_root_id: 'm1' }), 3));
  expect(next.messages.map((m) => m.message_id)).toEqual(['m1', 'm2']);
  expect(next.last_seq).toBe(3);
  next = applyChannelEventToPage(next, {
    event_id: 4,
    space_id: 's1',
    at: 'x',
    type: 'thread.updated',
    payload: { thread: { message_id: 'm1', space_id: 's1', reply_count: 1, last_reply_at: 'y', reply_participants: [{ kind: 'person', id: 'u2' }] } },
  });
  expect(next.messages[0]!.reply_count).toBe(1);
  next = applyChannelEventToPage(next, {
    event_id: 5,
    space_id: 's1',
    at: 'x',
    type: 'reaction.added',
    payload: { message_id: 'm2', emoji: '👍', user_id: 'u2', agent_name: null, reactions: [{ emoji: '👍', count: 1, user_ids: ['u2'], agent_names: [] }] },
  });
  expect(next.messages[1]!.reactions[0]!.count).toBe(1);
  next = applyChannelEventToPage(next, { event_id: 6, space_id: 's1', at: 'x', type: 'message.deleted', payload: { message_id: 'm2', thread_root_id: null, seq: 2 } });
  expect(next.messages.map((m) => m.message_id)).toEqual(['m1']);
  // Another space's event changes nothing.
  expect(applyChannelEventToPage(next, created(message({ message_id: 'x', space_id: 's2', seq: 9 }), 7))).toBe(next);
});

test('a thread merges its replies and its root, and drops a deleted reply', () => {
  const thread: ChannelThread = { root: message(), replies: [], has_more: false };
  let next = applyChannelEventToThread(thread, created(message({ message_id: 'r1', seq: 2, thread_root_id: 'm1' }), 2));
  expect(next.replies.map((m) => m.message_id)).toEqual(['r1']);
  expect(applyChannelEventToThread(next, created(message({ message_id: 'r9', seq: 3, thread_root_id: 'other' }), 3))).toBe(next);
  next = applyChannelEventToThread(next, { event_id: 4, space_id: 's1', at: 'x', type: 'message.deleted', payload: { message_id: 'r1', thread_root_id: 'm1', seq: 2 } });
  expect(next.replies).toEqual([]);
});
