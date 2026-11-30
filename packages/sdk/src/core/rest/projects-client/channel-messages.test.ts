import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { ApiError } from '../../http/api-client';
import { configureKortix } from '../../http/config';
import {
  addChannelReaction,
  deleteChannelMessage,
  editChannelMessage,
  getChannelInbox,
  getChannelOverview,
  getChannelThread,
  listChannelMessages,
  markAllChannelsRead,
  markChannelRead,
  newChannelClientId,
  openDirectMessage,
  postChannelMessage,
  removeChannelReaction,
  searchChannels,
  sendChannelTyping,
  type ChannelMessage,
} from './channel-messages';

configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });

type Call = { method: string; key: string; body: unknown };

function serve(routes: Record<string, { status: number; body: unknown }>, calls: Call[]) {
  globalThis.fetch = mock(async (input: unknown, init: RequestInit = {}) => {
    const request = input instanceof Request ? input : null;
    const url = new URL(request ? request.url : String(input));
    const method = (init.method ?? request?.method ?? 'GET').toUpperCase();
    const key = `${method} ${url.pathname}${url.search}`;
    const raw = init.body != null ? await new Response(init.body as BodyInit).text() : '';
    calls.push({ method, key, body: raw ? JSON.parse(raw) : null });
    const route = routes[key] ?? { status: 404, body: { error: 'Channel not found.', code: 'space_not_found' } };
    return new Response(JSON.stringify(route.body), { status: route.status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
}

const MESSAGE: ChannelMessage = {
  message_id: 'm1',
  space_id: 's1',
  seq: 7,
  thread_root_id: null,
  author_kind: 'person',
  author_user_id: 'u1',
  author_agent_name: null,
  session_id: null,
  request_message_id: null,
  text: 'hello <@agent:researcher>',
  mentions: { users: [], agents: ['researcher'], spaces: [] },
  attachments: [],
  also_in_channel: false,
  reply_count: 0,
  last_reply_at: null,
  reply_participants: [],
  reactions: [],
  client_id: 'c1',
  edited_at: null,
  deleted_at: null,
  created_at: '2026-11-30T10:00:00.000Z',
};
const ws = '/workspaces/p1';

describe('channel messages client', () => {
  let calls: Call[] = [];
  const routes: Record<string, { status: number; body: unknown }> = {};
  beforeEach(() => {
    calls = [];
    for (const key of Object.keys(routes)) delete routes[key];
    serve(routes, calls);
  });

  test('the page read sends before_seq, after_seq (0 included) and limit only when given', async () => {
    const page = { messages: [MESSAGE], has_more_before: false, has_more_after: false, last_seq: 7 };
    routes[`GET ${ws}/spaces/s1/messages`] = { status: 200, body: page };
    routes[`GET ${ws}/spaces/s1/messages?before_seq=7&limit=20`] = { status: 200, body: page };
    routes[`GET ${ws}/spaces/s1/messages?after_seq=0`] = { status: 200, body: page };

    expect(await listChannelMessages('p1', 's1')).toEqual(page);
    await listChannelMessages('p1', 's1', { beforeSeq: 7, limit: 20 });
    await listChannelMessages('p1', 's1', { afterSeq: 0 });
    expect(calls.map((c) => c.key)).toEqual([
      `GET ${ws}/spaces/s1/messages`,
      `GET ${ws}/spaces/s1/messages?before_seq=7&limit=20`,
      `GET ${ws}/spaces/s1/messages?after_seq=0`,
    ]);
  });

  test('post, edit, delete, react and unreact write their routes with the body as given', async () => {
    routes[`POST ${ws}/spaces/s1/messages`] = { status: 201, body: { message: MESSAGE, created: true } };
    routes[`PATCH ${ws}/channel-messages/m1`] = { status: 200, body: { ...MESSAGE, text: 'edited', edited_at: '2026-11-30T10:01:00.000Z' } };
    routes[`DELETE ${ws}/channel-messages/m1`] = { status: 200, body: { ok: true } };
    routes[`PUT ${ws}/channel-messages/m1/reactions/%F0%9F%91%8D`] = {
      status: 200,
      body: { message_id: 'm1', reactions: [{ emoji: '👍', count: 1, user_ids: ['u1'], agent_names: [] }], changed: true },
    };
    routes[`DELETE ${ws}/channel-messages/m1/reactions/%F0%9F%91%8D`] = { status: 200, body: { message_id: 'm1', reactions: [], changed: true } };

    const posted = await postChannelMessage('p1', 's1', { text: 'hello <@agent:researcher>', client_id: 'c1', thread_root_id: 'r1' });
    expect(posted).toEqual({ message: MESSAGE, created: true });
    expect((await editChannelMessage('p1', 'm1', 'edited')).text).toBe('edited');
    await deleteChannelMessage('p1', 'm1');
    expect((await addChannelReaction('p1', 'm1', '👍')).reactions[0]!.count).toBe(1);
    expect((await removeChannelReaction('p1', 'm1', '👍')).reactions).toEqual([]);

    expect(calls.map((c) => [c.key, c.body])).toEqual([
      [`POST ${ws}/spaces/s1/messages`, { text: 'hello <@agent:researcher>', client_id: 'c1', thread_root_id: 'r1' }],
      [`PATCH ${ws}/channel-messages/m1`, { text: 'edited' }],
      [`DELETE ${ws}/channel-messages/m1`, null],
      [`PUT ${ws}/channel-messages/m1/reactions/%F0%9F%91%8D`, null],
      [`DELETE ${ws}/channel-messages/m1/reactions/%F0%9F%91%8D`, null],
    ]);
  });

  test('thread, read state, typing, overview, inbox, search and person DM reach their routes', async () => {
    routes[`GET ${ws}/spaces/s1/messages/m1/thread`] = { status: 200, body: { root: MESSAGE, replies: [], has_more: false } };
    routes[`POST ${ws}/spaces/s1/read`] = { status: 200, body: { space_id: 's1', thread_root_id: null, last_read_seq: 7, muted: false } };
    routes[`POST ${ws}/channels/read-all`] = { status: 200, body: { spaces: 3 } };
    routes[`POST ${ws}/spaces/s1/typing`] = { status: 200, body: { ok: true } };
    routes[`GET ${ws}/channels/overview`] = { status: 200, body: { spaces: [], inbox_unread: 0, cursor: 42 } };
    routes[`GET ${ws}/channels/inbox?tab=mentions&unread=1`] = { status: 200, body: { tab: 'mentions', items: [] } };
    routes[`GET ${ws}/channels/inbox?tab=all`] = { status: 200, body: { tab: 'all', items: [] } };
    routes[`GET ${ws}/channels/search?q=a+b%26c`] = { status: 200, body: { query: 'a b&c', messages: [], spaces: [], people: [], agents: [] } };
    routes[`POST ${ws}/spaces/direct`] = {
      status: 201,
      body: { space_id: 'd1', kind: 'direct', name: 'Direct message', participant_ids: ['u1', 'u2'], agents: [], created: true },
    };

    expect((await getChannelThread('p1', 's1', 'm1')).root).toEqual(MESSAGE);
    expect((await markChannelRead('p1', 's1', { seq: 7 })).last_read_seq).toBe(7);
    expect(await markAllChannelsRead('p1')).toEqual({ spaces: 3 });
    await sendChannelTyping('p1', 's1');
    expect((await getChannelOverview('p1')).cursor).toBe(42);
    await getChannelInbox('p1', { tab: 'mentions', unread: true });
    await getChannelInbox('p1');
    expect((await searchChannels('p1', 'a b&c')).query).toBe('a b&c');
    expect((await openDirectMessage('p1', { user_ids: ['u2'] })).space_id).toBe('d1');

    expect(calls.map((c) => [c.key, c.body])).toEqual([
      [`GET ${ws}/spaces/s1/messages/m1/thread`, null],
      [`POST ${ws}/spaces/s1/read`, { seq: 7 }],
      [`POST ${ws}/channels/read-all`, {}],
      [`POST ${ws}/spaces/s1/typing`, {}],
      [`GET ${ws}/channels/overview`, null],
      [`GET ${ws}/channels/inbox?tab=mentions&unread=1`, null],
      [`GET ${ws}/channels/inbox?tab=all`, null],
      [`GET ${ws}/channels/search?q=a+b%26c`, null],
      [`POST ${ws}/spaces/direct`, { user_ids: ['u2'] }],
    ]);
  });

  test('a refusal throws ApiError with the status', async () => {
    const refused = await listChannelMessages('p1', 'nope').catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ApiError);
    expect((refused as ApiError).status).toBe(404);
  });

  test('newChannelClientId returns a fresh id each call', () => {
    const a = newChannelClientId();
    const b = newChannelClientId();
    expect(a).not.toBe(b);
    expect(a.length).toBeGreaterThan(8);
  });
});
