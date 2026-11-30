import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// `kortix messages`, black-box: a real CLI process against a recording API.
// Inside a session (KORTIX_SESSION_ID) every verb is the session's own channel
// route; outside, a person's routes with --channel. Every verb prints JSON.

const PROJECT = 'cccccccc-3333-4333-8333-333333333333';
const SESSION = 'dddddddd-4444-4444-8444-444444444444';
const LAUNCH = 'eeeeeeee-5555-4555-8555-555555555555';
const ROOT = 'ffffffff-6666-4666-8666-666666666666';
const MESSAGE = '11111111-1111-4111-8111-111111111111';

interface Call {
  method: string;
  path: string;
  body: unknown;
}
const calls: Call[] = [];
let refuseBinding = false;
let server: ReturnType<typeof Bun.serve>;
let dir = '';

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = req.method === 'GET' || req.method === 'DELETE' ? null : await req.json().catch(() => null);
      calls.push({ method: req.method, path: `${url.pathname}${url.search}`, body });
      const p = url.pathname.replace(/^\/v1/, '');
      const at = `/workspaces/${PROJECT}/sessions/${SESSION}/channel`;
      if (p === `/workspaces/${PROJECT}`) return Response.json({ project_id: PROJECT, experimental_features: [{ key: 'channels', enabled: true }] });
      if (p.startsWith(at) && refuseBinding) {
        return Response.json({ error: 'This session answers in no Kortix channel.', code: 'not_bound' }, { status: 403 });
      }
      if (p === at) return Response.json({ session_id: SESSION, agent: 'helper', conversations: [{ space_id: LAUNCH, kind: 'channel', name: '#launch', thread_root_id: ROOT }] });
      if (p === `${at}/messages` && req.method === 'POST') {
        return Response.json({ message: { message_id: MESSAGE, text: (body as { text: string }).text }, created: true, woke: [], skipped: [] }, { status: 201 });
      }
      if (p.startsWith(`${at}/`)) return Response.json({ ok: true, path: p });
      if (p === `/workspaces/${PROJECT}/spaces`) return Response.json({ spaces: [{ space_id: LAUNCH, kind: 'channel', slug: 'launch', name: 'Launch' }] });
      if (p.startsWith(`/workspaces/${PROJECT}/`)) return Response.json({ ok: true }, { status: req.method === 'POST' ? 201 : 200 });
      return Response.json({ error: 'not found' }, { status: 404 });
    },
  });
  dir = mkdtempSync(join(tmpdir(), 'kortix-messages-'));
});

afterAll(() => {
  server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

async function kortix(args: string[], opts: { session?: boolean; stdin?: string } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const config = join(dir, 'config.json');
  writeFileSync(config, JSON.stringify({ active: 'test', hosts: { test: { url: `http://127.0.0.1:${server.port}`, token: 'synthetic', account_id: 'account-test' } } }));
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: dir,
    KORTIX_CONFIG_FILE: config,
    KORTIX_DISABLE_SANDBOX_ENV_FILE: '1',
    KORTIX_NO_UPDATE_CHECK: '1',
  };
  for (const key of ['KORTIX_API_URL', 'KORTIX_TOKEN', 'KORTIX_PROJECT_ID', 'KORTIX_SESSION_ID', 'BASH_ENV']) delete env[key];
  if (opts.session !== false) env.KORTIX_SESSION_ID = SESSION;
  const proc = Bun.spawn([process.execPath, resolve(import.meta.dir, '../index.ts'), 'messages', ...args, '--workspace', PROJECT], {
    cwd: dir,
    env,
    stdin: opts.stdin === undefined ? 'ignore' : new Blob([opts.stdin]),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code, stdout, stderr };
}

const channelCalls = () => calls.filter((c) => c.path.includes('/channel') || c.path.includes('/spaces/') || c.path.includes('/channel-messages/'));
const S = `/v1/workspaces/${PROJECT}/sessions/${SESSION}/channel`;

test('in a session, send posts in the bound thread and prints the JSON answer', async () => {
  calls.length = 0;
  const out = await kortix(['send', '2 + 2 = 4.']);
  expect(out.code).toBe(0);
  expect(JSON.parse(out.stdout)).toMatchObject({ message: { message_id: MESSAGE, text: '2 + 2 = 4.' }, created: true });
  expect(channelCalls()).toEqual([{ method: 'POST', path: `${S}/messages`, body: { text: '2 + 2 = 4.' } }]);
});

test('send --to-channel posts at the top level; --thread names another thread; --text-file - reads stdin', async () => {
  calls.length = 0;
  expect((await kortix(['send', 'Shipped.', '--to-channel'])).code).toBe(0);
  expect((await kortix(['send', 'See above.', '--thread', ROOT])).code).toBe(0);
  expect((await kortix(['send', '--text-file', '-'], { stdin: 'line one\nline two\n' })).code).toBe(0);
  expect(channelCalls().map((c) => c.body)).toEqual([
    { text: 'Shipped.', to_channel: true },
    { text: 'See above.', thread_root_id: ROOT },
    { text: 'line one\nline two\n' },
  ]);
});

test('send --channel #slug resolves through the session’s own conversations', async () => {
  calls.length = 0;
  expect((await kortix(['send', 'Hi', '--channel', '#launch'])).code).toBe(0);
  expect(channelCalls().at(-1)).toEqual({ method: 'POST', path: `${S}/messages`, body: { text: 'Hi', space_id: LAUNCH } });
  const missingChannel = await kortix(['send', 'Hi', '--channel', '#elsewhere']);
  expect(missingChannel.code).toBe(2);
  expect(missingChannel.stderr).toContain('You do not answer in #elsewhere');
});

test('step, react, unreact, edit, delete, read, thread, search and channels each call their session route', async () => {
  calls.length = 0;
  for (const args of [
    ['step', 'Reading', 'the', 'logs'],
    ['react', MESSAGE, '👍'],
    ['unreact', MESSAGE, '👍'],
    ['edit', MESSAGE, 'fixed', 'text'],
    ['delete', MESSAGE],
    ['read', '--limit', '5'],
    ['thread'],
    ['search', 'launch', 'date'],
    ['channels'],
  ]) {
    const out = await kortix(args);
    expect(out.code).toBe(0);
    expect(() => JSON.parse(out.stdout)).not.toThrow();
  }
  expect(channelCalls()).toEqual([
    { method: 'PUT', path: `${S}/step`, body: { step: 'Reading the logs' } },
    { method: 'PUT', path: `${S}/reactions`, body: { message_id: MESSAGE, emoji: '👍' } },
    { method: 'PUT', path: `${S}/reactions`, body: { message_id: MESSAGE, emoji: '👍', remove: true } },
    { method: 'PATCH', path: `${S}/messages/${MESSAGE}`, body: { text: 'fixed text' } },
    { method: 'DELETE', path: `${S}/messages/${MESSAGE}`, body: null },
    { method: 'GET', path: `${S}/history?limit=5`, body: null },
    { method: 'GET', path: `${S}/thread`, body: null },
    { method: 'GET', path: `${S}/search?q=launch+date`, body: null },
    { method: 'GET', path: S, body: null },
  ]);
});

test('a session no channel message started gets the API’s refusal and a non-zero exit', async () => {
  refuseBinding = true;
  try {
    const out = await kortix(['send', 'hello']);
    expect(out.code).toBe(1);
    expect(out.stderr).toContain('This session answers in no Kortix channel.');
    expect(out.stdout).toBe('');
  } finally {
    refuseBinding = false;
  }
});

test('outside a session, send needs --channel and posts as the person with a client id', async () => {
  calls.length = 0;
  const bare = await kortix(['send', 'Ready for review'], { session: false });
  expect(bare.code).toBe(2);
  expect(bare.stderr).toContain('Name the channel');
  expect((await kortix(['send', 'Ready for review', '--channel', '#launch', '--thread', ROOT], { session: false })).code).toBe(0);
  const post = channelCalls().find((c) => c.method === 'POST')!;
  expect(post.path).toBe(`/v1/workspaces/${PROJECT}/spaces/${LAUNCH}/messages`);
  expect(post.body).toMatchObject({ text: 'Ready for review', thread_root_id: ROOT });
  expect((post.body as { client_id: string }).client_id).toMatch(/^cli-[0-9a-f-]{36}$/);
});

test('outside a session, react and read use the person’s routes; step is refused', async () => {
  calls.length = 0;
  expect((await kortix(['react', MESSAGE, '🎉'], { session: false })).code).toBe(0);
  expect((await kortix(['read', '--channel', 'launch', '--limit', '3'], { session: false })).code).toBe(0);
  expect(channelCalls()).toEqual([
    { method: 'PUT', path: `/v1/workspaces/${PROJECT}/channel-messages/${MESSAGE}/reactions/${encodeURIComponent('🎉')}`, body: {} },
    { method: 'GET', path: `/v1/workspaces/${PROJECT}/spaces/${LAUNCH}/messages?limit=3`, body: null },
  ]);
  const step = await kortix(['step', 'x'], { session: false });
  expect(step.code).toBe(2);
});

test('an unknown verb is refused before any request', async () => {
  calls.length = 0;
  const out = await kortix(['shout', 'hi']);
  expect(out.code).toBe(2);
  expect(out.stderr).toContain('Unknown verb "shout"');
  expect(channelCalls()).toEqual([]);
});
