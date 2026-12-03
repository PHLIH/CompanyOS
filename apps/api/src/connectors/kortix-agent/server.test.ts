import { afterAll, beforeEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setCallerManagesAgentsForTests, setCallerSessionLookupForTests } from './caller';
import { KORTIX_CALLER_SESSION_HEADER, KORTIX_CALLER_USER_HEADER, kortixAgentMcpUrl } from './host';
import { dispatchKortixAgentMcp, setKortixAgentClockForTests, setKortixAgentFlagForTests } from './server';
import { type AccountState, decodeAccountState, encodeAccountState, setAccountStateStoreForTests } from './state';
import { hotp, totp } from './totp';

const PROJECT = '4f2a9c1e-1111-4222-8333-944445555666';
let stored: AccountState | null = null;
setAccountStateStoreForTests(async <D,>(state: AccountState<D>, mutate: (d: D) => D) => {
  const base = (stored?.connectionId === state.connectionId ? stored : state) as AccountState<D>;
  const next = { ...base, data: mutate(base.data) };
  stored = next as AccountState;
  return next;
});
// 1_795_800_000 s is 0 s into a 30 s TOTP window.
// Synthetic sessions: two agents, and My Kortix for two people.
const SESSIONS: Record<string, { agentName: string; createdBy: string | null }> = {
  'sess-sales': { agentName: 'sales', createdBy: 'user-a' },
  'sess-sales-2': { agentName: 'sales', createdBy: 'user-b' },
  'sess-support': { agentName: 'support', createdBy: 'user-a' },
  'sess-mk-a': { agentName: 'mykortix', createdBy: 'user-a' },
  'sess-mk-b': { agentName: 'meta', createdBy: 'user-b' },
  // An agent name shaped to land in user-a's My Kortix ring.
  'sess-forged': { agentName: 'mykortix:user-a', createdBy: 'user-b' },
  'sess-forged-json': { agentName: 'mykortix","user-a', createdBy: 'user-b' },
};
setCallerSessionLookupForTests(async (projectId, sessionId) => (projectId === PROJECT ? SESSIONS[sessionId] ?? null : null));
/** Who the gateway says calls: a session (its agent), else a person. */
let caller: { session: string | null; user: string | null } = { session: 'sess-sales', user: 'user-a' };
/** The entries of one ring in the stored state. */
const ring = (...parts: string[]) => ((stored!.data as { rings?: Record<string, { entries?: unknown[] }> }).rings?.[JSON.stringify(parts)]?.entries ?? []) as any[];
let flagOn = true;
setKortixAgentFlagForTests(async (projectId, key) => {
  expect([projectId, key]).toEqual([PROJECT, 'agent_vault']);
  return flagOn;
});
const START = 1_795_800_000_000;
let now = START;
const waits: number[] = [];
setKortixAgentClockForTests(() => now, async (ms) => {
  waits.push(ms);
  now += ms;
});
beforeEach(() => {
  caller = { session: 'sess-sales', user: 'user-a' };
  flagOn = true;
  stored = null;
  now = START;
  waits.length = 0;
});
// user-a administers connectors in this workspace; user-b does not.
setCallerManagesAgentsForTests(async (projectId, userId) => projectId === PROJECT && userId === 'user-a');
afterAll(() => {
  setCallerManagesAgentsForTests(null);
  setAccountStateStoreForTests(null);
  setKortixAgentClockForTests(null);
  setKortixAgentFlagForTests(null);
  setCallerSessionLookupForTests(null);
});

function account(data: Record<string, unknown> = {}, service = 'vault'): string {
  return encodeAccountState({
    projectId: PROJECT,
    connectorId: '0f0e0d0c-0000-4000-8000-000000000001',
    connectionId: '0f0e0d0c-0000-4000-8000-000000000002',
    service: service as 'vault',
    data,
  });
}
/** The credential as the gateway sends it on the next call: the stored state. */
const current = () => encodeAccountState(stored!);

let nextId = 1;
async function rpc(token: string | null, method: string, params: Record<string, unknown> = {}) {
  const res = await dispatchKortixAgentMcp(new Request(kortixAgentMcpUrl('vault'), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(caller.session ? { [KORTIX_CALLER_SESSION_HEADER]: caller.session } : {}),
      ...(caller.user ? { [KORTIX_CALLER_USER_HEADER]: caller.user } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
  }));
  return { status: res.status, body: (await res.json()) as any };
}

const call = async (token: string, name: string, args: Record<string, unknown> = {}) => {
  const r = await rpc(token, 'tools/call', { name, arguments: args });
  return r.body.result as { structuredContent?: any; isError?: boolean; content: Array<{ text: string }> };
};

const EXAMPLE_URI = 'otpauth://totp/Example:otto%40example.test?secret=JBSWY3DPEHPK3PXP&issuer=Example';
const EXAMPLE_KEY = { secret: 'JBSWY3DPEHPK3PXP', issuer: 'Example', account: 'otto@example.test', algorithm: 'SHA1' as const, digits: 6, period: 30 };

test('initialize and tools/list name the vault tools', async () => {
  const init = await rpc(account(), 'initialize', { protocolVersion: '2025-06-18' });
  expect(init.body.result.serverInfo.name).toBe('kortix-vault');
  expect(init.body.result.protocolVersion).toBe('2025-06-18');
  const list = await rpc(account(), 'tools/list');
  expect(list.body.result.tools.map((t: { name: string }) => t.name)).toEqual([
    'save_item', 'get_item', 'list_items', 'remove_item', 'add_key', 'get_code', 'save_recovery_codes', 'use_recovery_code', 'remove_key',
  ]);
});

test('add a key, get its code, list without secrets, remove it', async () => {
  const added = await call(account(), 'add_key', { uri: EXAMPLE_URI });
  expect(added.isError).toBeUndefined();
  expect(added.structuredContent).toMatchObject({ label: 'Example (otto@example.test)', issuer: 'Example', result: 'added', caller_only: { code: totp(EXAMPLE_KEY, now).code } });
  expect(JSON.stringify(added)).not.toContain('JBSWY3DPEHPK3PXP');
  expect(decodeAccountState(current(), 'vault').data).toMatchObject({ rings: { '["agent","sales"]': { entries: [{ label: 'Example (otto@example.test)' }] } } });

  const code = await call(current(), 'get_code', { issuer: 'example' });
  expect(code.structuredContent).toEqual({ id: added.structuredContent.id, label: 'Example (otto@example.test)', caller_only: { code: totp(EXAMPLE_KEY, now).code }, expires_in_seconds: 30 });

  const listed = await call(current(), 'list_items');
  expect(listed.structuredContent.items).toEqual([
    expect.objectContaining({ id: added.structuredContent.id, key: { type: 'totp', digits: 6, period: 30 }, recovery_codes_left: 0 }),
  ]);
  expect(JSON.stringify(listed)).not.toContain('JBSWY3DPEHPK3PXP');

  const removed = await call(current(), 'remove_key', { id: added.structuredContent.id });
  expect(removed.structuredContent.removed.id).toBe(added.structuredContent.id);
  expect(ring('agent', 'sales')).toEqual([]);
});

test('a screenshot of the QR code adds the key it holds', async () => {
  const png = readFileSync(join(import.meta.dir, '../../__tests__/fixtures/otpauth-qr-screenshot.png'));
  const added = await call(account(), 'add_key', { qr_image: `data:image/png;base64,${png.toString('base64')}` });
  expect(added.isError).toBeUndefined();
  expect(added.structuredContent).toMatchObject({ issuer: 'Example', login: 'otto@example.test', caller_only: { code: totp(EXAMPLE_KEY, now).code } });

  const notAnImage = await call(account(), 'add_key', { qr_image: Buffer.from('hello').toString('base64') });
  expect(notAnImage.isError).toBe(true);
  expect(notAnImage.content[0]!.text).toContain('not a PNG, JPEG, WebP or GIF');
});

test('the same secret again is unchanged; a new secret for the same login replaces the old one', async () => {
  const first = await call(account(), 'add_key', { uri: EXAMPLE_URI });
  const again = await call(current(), 'add_key', { uri: EXAMPLE_URI });
  expect(again.structuredContent).toMatchObject({ id: first.structuredContent.id, result: 'unchanged' });
  const rekeyed = await call(current(), 'add_key', { secret: 'GEZDGNBVGY3TQOJQ', issuer: 'example', login: 'OTTO@example.test' });
  expect(rekeyed.structuredContent).toMatchObject({ id: first.structuredContent.id, result: 'replaced' });
  expect(ring('agent', 'sales')).toHaveLength(1);
  const code = await call(current(), 'get_code', { id: first.structuredContent.id });
  expect(code.structuredContent.caller_only.code).toBe(totp({ ...EXAMPLE_KEY, secret: 'GEZDGNBVGY3TQOJQ' }, now).code);
});

test('get_code waits for the next code when the current one is about to expire', async () => {
  await call(account(), 'add_key', { uri: EXAMPLE_URI }); // hands out the code of window 0
  now = START + 25_000; // 5 s left in window 0
  waits.length = 0;
  const code = await call(current(), 'get_code', { issuer: 'Example' });
  expect(waits).toEqual([5_250]);
  expect(code.structuredContent).toMatchObject({ caller_only: { code: totp(EXAMPLE_KEY, START + 30_000).code }, expires_in_seconds: 30 });

  now = START + 70_000; // window 2, 20 s left, never handed out: no wait
  waits.length = 0;
  const later = await call(current(), 'get_code', { issuer: 'Example' });
  expect(waits).toEqual([]);
  expect(later.structuredContent).toMatchObject({ caller_only: { code: totp(EXAMPLE_KEY, START + 70_000).code }, expires_in_seconds: 20 });
});

test('a code is never handed out twice: a sign-in right after the setup gets the next one', async () => {
  const setup = await call(account(), 'add_key', { uri: EXAMPLE_URI });
  now = START + 3_000; // the same window as the setup's code
  waits.length = 0;
  const signIn = await call(current(), 'get_code', { issuer: 'Example' });
  expect(waits).toEqual([27_250]);
  expect(signIn.structuredContent.caller_only.code).toBe(totp(EXAMPLE_KEY, START + 30_000).code);
  expect(signIn.structuredContent.caller_only.code).not.toBe(setup.structuredContent.caller_only.code);
  // Two calls in a row: two windows, two codes.
  const again = await call(current(), 'get_code', { issuer: 'Example' });
  expect(again.structuredContent.caller_only.code).toBe(totp(EXAMPLE_KEY, START + 60_000).code);
});

test('recovery codes are saved, handed out once each, and replaced by a new set', async () => {
  await call(account(), 'add_key', { uri: EXAMPLE_URI });
  const saved = await call(current(), 'save_recovery_codes', { issuer: 'Example', recovery_codes: ['aaaa-1111', ' bbbb  2222 ', '', 'cccc-3333', 'aaaa-1111'] });
  expect(saved.structuredContent).toMatchObject({ saved: 3, recovery_codes_left: 3, key: { type: 'totp', digits: 6, period: 30 } });
  expect(JSON.stringify(saved)).not.toContain('aaaa-1111');

  const one = await call(current(), 'use_recovery_code', { issuer: 'Example' });
  expect(one.structuredContent).toMatchObject({ caller_only: { code: 'aaaa-1111' }, recovery_codes_left: 2, warning: expect.stringContaining('2 recovery codes left') });
  const two = await call(current(), 'use_recovery_code', { issuer: 'Example' });
  expect(two.structuredContent.caller_only.code).toBe('bbbb 2222');
  await call(current(), 'use_recovery_code', { issuer: 'Example' });
  const none = await call(current(), 'use_recovery_code', { issuer: 'Example' });
  expect(none.isError).toBe(true);
  expect(none.content[0]!.text).toContain('no unused recovery codes');

  await call(current(), 'save_recovery_codes', { issuer: 'Example', recovery_codes: ['dddd-4444'] });
  expect((await call(current(), 'use_recovery_code', { issuer: 'Example' })).structuredContent.caller_only.code).toBe('dddd-4444');
});

test('recovery codes for a site without an authenticator key get their own entry', async () => {
  const saved = await call(account(), 'save_recovery_codes', { issuer: 'Bank', login: 'otto', recovery_codes: ['1234 5678'] });
  expect(saved.structuredContent).toMatchObject({ label: 'Bank (otto)', key: null, recovery_codes_left: 1 });
  const code = await call(current(), 'get_code', { issuer: 'Bank' });
  expect(code.isError).toBe(true);
  expect(code.content[0]!.text).toContain('has no authenticator key');
  expect((await call(account(), 'save_recovery_codes', { recovery_codes: ['x'] })).content[0]!.text).toContain('give issuer');
});

test('a counter-based (hotp) key gives the next code on every call, never one twice', async () => {
  const added = await call(account(), 'add_key', { uri: 'otpauth://hotp/Vault:otto?secret=JBSWY3DPEHPK3PXP&issuer=Vault&counter=5' });
  // JBSWY3DPEHPK3PXP is base32 for "Hello!" followed by 0xDEADBEEF.
  const seed = Buffer.from([0x48, 0x65, 0x6c, 0x6c, 0x6f, 0x21, 0xde, 0xad, 0xbe, 0xef]);
  const expected = (counter: number) => hotp(seed, counter, 6, 'SHA1');
  expect(added.structuredContent).toMatchObject({ key: { type: 'hotp', digits: 6 }, caller_only: { code: expected(5) }, counter: 5 });
  expect(added.structuredContent.expires_in_seconds).toBeUndefined();
  expect((await call(current(), 'get_code', { issuer: 'Vault' })).structuredContent).toMatchObject({ caller_only: { code: expected(6) }, counter: 6 });
  expect((await call(current(), 'get_code', { issuer: 'Vault' })).structuredContent).toMatchObject({ caller_only: { code: expected(7) }, counter: 7 });
  const bare = await call(current(), 'add_key', { secret: 'GEZDGNBVGY3TQOJQ', issuer: 'Door', type: 'hotp' });
  expect(bare.structuredContent).toMatchObject({ key: { type: 'hotp', digits: 6 }, counter: 0 });
  // A retried add keeps the counter where it is.
  const retried = await call(current(), 'add_key', { uri: 'otpauth://hotp/Vault:otto?secret=JBSWY3DPEHPK3PXP&issuer=Vault&counter=5' });
  expect(retried.structuredContent).toMatchObject({ result: 'unchanged', caller_only: { code: expected(8) }, counter: 8 });
  // The same secret as a time-based key is another entry, not a retry.
  const asTotp = await call(current(), 'add_key', { secret: 'JBSWY3DPEHPK3PXP', issuer: 'Elsewhere' });
  expect(asTotp.structuredContent).toMatchObject({ result: 'added', key: { type: 'totp' } });
});

test('an exact name beats a partial one; an ambiguous name asks for the id', async () => {
  await call(account(), 'add_key', { secret: 'JBSWY3DPEHPK3PXP', issuer: 'GitHub', login: 'otto' });
  await call(current(), 'add_key', { secret: 'GEZDGNBVGY3TQOJQ', issuer: 'GitHub Enterprise', login: 'otto' });
  expect((await call(current(), 'get_code', { issuer: 'github' })).structuredContent.label).toBe('GitHub (otto)');
  const ambiguous = await call(current(), 'get_code', { login: 'ott' });
  expect(ambiguous.isError).toBe(true);
  expect(ambiguous.content[0]!.text).toContain('matches 2 items');
});

test('an issuer never matches another entry by the email domain of its login', async () => {
  await call(account(), 'add_key', { secret: 'GEZDGNBVGY3TQOJQ', issuer: 'Acme Bank', login: 'agent@example.test' });
  const wrong = await call(current(), 'get_code', { issuer: 'Example' });
  expect(wrong.isError).toBe(true);
  expect(wrong.content[0]!.text).toContain('no item matches');
  expect((await call(current(), 'get_code', { login: 'example.test' })).structuredContent.label).toBe('Acme Bank (agent@example.test)');
});

test('add_key also waits rather than return a code about to expire', async () => {
  now = START + 27_000;
  const added = await call(account(), 'add_key', { uri: EXAMPLE_URI });
  expect(waits).toEqual([3_250]);
  expect(added.structuredContent).toMatchObject({ caller_only: { code: totp(EXAMPLE_KEY, START + 30_000).code }, expires_in_seconds: 30 });
});

test('every code is caller-only, so a held call never stores it', async () => {
  const added = await call(account(), 'add_key', { uri: EXAMPLE_URI });
  const code = await call(current(), 'get_code', { issuer: 'Example' });
  await call(current(), 'save_recovery_codes', { issuer: 'Example', recovery_codes: ['rrrr-1111'] });
  const recovery = await call(current(), 'use_recovery_code', { issuer: 'Example' });
  for (const result of [added, code, recovery]) {
    const { caller_only, ...shown } = result.structuredContent;
    expect(caller_only.code).toMatch(/^(\d{6}|rrrr-1111)$/);
    expect(JSON.stringify(shown)).not.toContain(caller_only.code);
  }
});

test('names longer than 200 characters, an oversized URI or secret, and undeclared seed names are refused', async () => {
  const long = 'x'.repeat(201);
  for (const args of [
    { uri: EXAMPLE_URI, label: long },
    { secret: 'JBSWY3DPEHPK3PXP', issuer: long },
    { secret: 'JBSWY3DPEHPK3PXP', login: long },
    { uri: `${EXAMPLE_URI}&x=${'y'.repeat(2048)}` },
    { secret: 'A'.repeat(129) },
    { uri: `otpauth://totp/${long}:otto?secret=JBSWY3DPEHPK3PXP` },
  ]) {
    const refused = await call(account(), 'add_key', args);
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toMatch(/longer than/);
  }
  expect((await call(account(), 'save_recovery_codes', { issuer: long, recovery_codes: ['a'] })).content[0]!.text).toContain('longer than 200');
  // The tool reads only its declared arguments: a seed under another name is no key at all.
  for (const name of ['key', 'setup_key', 'otpauth_uri']) {
    const ignored = await call(account(), 'add_key', { [name]: name === 'otpauth_uri' ? EXAMPLE_URI : 'JBSWY3DPEHPK3PXP' });
    expect(ignored.content[0]!.text).toContain('give either uri');
  }
  expect(stored).toBeNull();
});

test('with the agent_vault flag off, every tool call is refused and the stored keys stay', async () => {
  await call(account(), 'add_key', { uri: EXAMPLE_URI });
  flagOn = false;
  for (const [name, args] of [['get_code', { issuer: 'Example' }], ['list_items', {}], ['add_key', { secret: 'GEZDGNBVGY3TQOJQ' }]] as const) {
    const refused = await call(current(), name, args);
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toContain('Kortix Vault is not enabled for this workspace');
  }
  expect(ring('agent', 'sales')).toHaveLength(1);
  flagOn = true;
  expect((await call(current(), 'get_code', { issuer: 'Example' })).structuredContent.caller_only.code).toBe(totp(EXAMPLE_KEY, now).code);
});

test('every agent has its own vault: another agent never lists, reads or replaces its items', async () => {
  const sales = await call(account(), 'add_key', { uri: EXAMPLE_URI });
  expect(sales.structuredContent.result).toBe('added');
  // The same agent in another person's session is the same agent: same ring.
  caller = { session: 'sess-sales-2', user: 'user-b' };
  expect((await call(current(), 'list_items')).structuredContent).toMatchObject({ owner: 'agent sales', items: [{ issuer: 'Example' }] });
  // Another agent sees nothing, cannot read a code, and adding the same key makes its own entry.
  caller = { session: 'sess-support', user: 'user-a' };
  expect((await call(current(), 'list_items')).structuredContent).toEqual({ owner: 'agent support', items: [] });
  const stolen = await call(current(), 'get_code', { id: sales.structuredContent.id });
  expect(stolen.isError).toBe(true);
  expect(stolen.content[0]!.text).toContain('no item matches');
  expect((await call(current(), 'remove_key', { id: sales.structuredContent.id })).isError).toBe(true);
  expect((await call(current(), 'add_key', { uri: EXAMPLE_URI })).structuredContent.result).toBe('added');
  expect(ring('agent', 'sales')).toHaveLength(1);
  expect(ring('agent', 'support')).toHaveLength(1);
});

test('My Kortix keeps one vault per person; a call outside any session is the person\'s own vault', async () => {
  caller = { session: 'sess-mk-a', user: 'user-a' };
  await call(account(), 'add_key', { secret: 'JBSWY3DPEHPK3PXP', issuer: 'Bank' });
  caller = { session: 'sess-mk-b', user: 'user-b' }; // the legacy `meta` name is My Kortix too
  expect((await call(current(), 'list_items')).structuredContent.items).toEqual([]);
  caller = { session: null, user: 'user-a' };
  expect((await call(current(), 'list_items')).structuredContent).toEqual({ owner: 'you (a call outside an agent session)', items: [] });
  expect(Object.keys((stored!.data as { rings: object }).rings).sort()).toEqual(['["agent","mykortix","user-a"]']);
});

test('an agent name shaped like another ring never reaches it: it is refused', async () => {
  caller = { session: 'sess-mk-a', user: 'user-a' };
  await call(account(), 'add_key', { secret: 'JBSWY3DPEHPK3PXP', issuer: 'Bank' });
  for (const session of ['sess-forged', 'sess-forged-json']) {
    caller = { session, user: 'user-b' };
    const refused = await call(current(), 'list_items');
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toContain('does not accept');
  }
  expect(ring('agent', 'mykortix', 'user-a')).toHaveLength(1);
});

test('a call with no known session and no person is refused, and nothing is written', async () => {
  caller = { session: 'sess-elsewhere', user: 'user-a' };
  expect((await call(account(), 'add_key', { uri: EXAMPLE_URI })).content[0]!.text).toContain('not a session of this workspace');
  caller = { session: null, user: null };
  expect((await call(account(), 'list_items')).content[0]!.text).toContain('needs a session or a person');
  expect(stored).toBeNull();
});

test('a bad secret and an unknown key are tool errors', async () => {
  expect((await call(account(), 'add_key', { secret: 'nope!' })).isError).toBe(true);
  const missing = await call(account(), 'get_code', { issuer: 'nothing' });
  expect(missing.isError).toBe(true);
  expect(missing.content[0]!.text).toContain('no item matches');
});

test('no credential, a broken one, or another service’s is a 401', async () => {
  expect((await rpc(null, 'tools/list')).status).toBe(401);
  expect((await rpc('ka1.not-a-uuid.x', 'tools/list')).status).toBe(401);
  const crossed = await rpc(account({}, 'browser'), 'tools/list');
  expect(crossed.status).toBe(401);
  expect(crossed.body.error_description).toContain('browser');
});

test('sign-up: save_item generates a password before the form is sent, get_item hands it back for the sign-in page', async () => {
  const saved = await call(account(), 'save_item', { url: 'https://www.example.test/signup', login: 'otto@example.test', generate_password: true });
  expect(saved.isError).toBeUndefined();
  const password = saved.structuredContent.caller_only.password as string;
  expect(password).toHaveLength(24);
  expect(password).toMatch(/[a-z]/);
  expect(password).toMatch(/[A-Z]/);
  expect(password).toMatch(/[0-9]/);
  expect(password).toMatch(/[^a-zA-Z0-9]/);
  expect(saved.structuredContent).toMatchObject({ issuer: 'example.test', login: 'otto@example.test', has_password: true, result: 'added', owner: 'agent sales' });

  // The listing names the item and never shows the password.
  const listed = await call(current(), 'list_items');
  expect(listed.structuredContent.items).toEqual([expect.objectContaining({ id: saved.structuredContent.id, urls: ['https://example.test'], has_password: true })]);
  expect(JSON.stringify(listed)).not.toContain(password);

  // The sign-in page is on a subdomain: the url finds the item.
  const got = await call(current(), 'get_item', { url: 'https://accounts.example.test/login?next=/' });
  expect(got.structuredContent.caller_only).toEqual({ login: 'otto@example.test', password });
  expect((await call(current(), 'get_item', { url: 'https://example.test.evil.test/login' })).content[0]!.text).toContain('no item matches');
});

test('save_item updates the same login in place: a new password, merged fields, a note; letters-only passwords on request', async () => {
  const first = await call(account(), 'save_item', { issuer: 'Shop', login: 'otto', password: 'old-pass-1', secret_fields: { pin: '1234', api_key: 'sk_test_a' } });
  const changed = await call(current(), 'save_item', { issuer: 'shop', login: 'OTTO', generate_password: true, password_symbols: false, password_length: 16, secret_fields: { pin: '' }, secure_note: 'Made for the Q1 test.' });
  expect(changed.structuredContent).toMatchObject({ id: first.structuredContent.id, result: 'updated', secret_fields: ['api_key'], has_note: true });
  const fresh = changed.structuredContent.caller_only.password as string;
  expect(fresh).toMatch(/^[a-zA-Z0-9]{16}$/);
  const got = await call(current(), 'get_item', { issuer: 'Shop' });
  expect(got.structuredContent.caller_only).toEqual({ login: 'otto', password: fresh, secret_fields: { api_key: 'sk_test_a' }, secure_note: 'Made for the Q1 test.' });
  expect(ring('agent', 'sales')).toHaveLength(1);
  expect((await call(current(), 'save_item', { issuer: 'Shop', password: 'x', generate_password: true })).content[0]!.text).toContain('not both');
  expect((await call(current(), 'save_item', { password: 'x' })).content[0]!.text).toContain('give issuer or url');
});

test('a secure note with no site is an item by label', async () => {
  const note = await call(account(), 'save_item', { label: 'Office wifi', secure_note: 'ssid office / pass hunter2' });
  expect(note.structuredContent).toMatchObject({ label: 'Office wifi', issuer: null, has_note: true, has_password: false });
  await call(current(), 'save_item', { label: 'office wifi', secure_note: 'ssid office / pass hunter3' });
  expect(ring('agent', 'sales')).toHaveLength(1);
  expect((await call(current(), 'get_item', { label: 'wifi' })).structuredContent.caller_only).toEqual({ secure_note: 'ssid office / pass hunter3' });
});

test('a 2FA key lands on the saved login of its site; remove_key keeps the login, remove_item drops everything', async () => {
  const login = await call(account(), 'save_item', { issuer: 'Example', login: 'otto@example.test', password: 'pw-1' });
  const added = await call(current(), 'add_key', { uri: EXAMPLE_URI });
  expect(added.structuredContent).toMatchObject({ id: login.structuredContent.id, result: 'added', has_password: true, key: { type: 'totp' } });
  expect(ring('agent', 'sales')).toHaveLength(1);
  expect((await call(current(), 'get_item', { issuer: 'Example' })).structuredContent).toMatchObject({ caller_only: { password: 'pw-1' }, next: expect.stringContaining('get_code') });

  const unkeyed = await call(current(), 'remove_key', { id: login.structuredContent.id });
  expect(unkeyed.structuredContent.removed_key_from).toMatchObject({ key: null, has_password: true });
  expect((await call(current(), 'get_code', { issuer: 'Example' })).content[0]!.text).toContain('has no authenticator key');

  await call(current(), 'remove_item', { id: login.structuredContent.id });
  expect(ring('agent', 'sales')).toEqual([]);
});

test('a person hands a login to an agent\'s vault but never reads it back; an agent never reaches another vault', async () => {
  caller = { session: null, user: 'user-a' };
  const handed = await call(account(), 'save_item', { agent: 'support', issuer: 'Helpdesk', login: 'support@example.test', password: 'handed-over' });
  expect(handed.structuredContent).toMatchObject({ owner: 'agent support', result: 'added' });
  expect(JSON.stringify(handed)).not.toContain('handed-over');
  expect((await call(current(), 'list_items', { agent: 'support' })).structuredContent).toMatchObject({ owner: 'agent support', items: [{ issuer: 'Helpdesk' }] });
  // get_item has no agent argument: the person's call reads the person's own vault.
  expect((await call(current(), 'get_item', { issuer: 'Helpdesk' })).content[0]!.text).toContain('no item matches');
  // "mykortix" is the person's own My Kortix.
  expect((await call(current(), 'save_item', { agent: 'mykortix', label: 'Note', secure_note: 'n' })).structuredContent.owner).toBe('your My Kortix');
  expect(ring('agent', 'mykortix', 'user-a')).toHaveLength(1);
  expect((await call(current(), 'save_item', { agent: 'mykortix:user-b', label: 'x', secure_note: 'n' })).content[0]!.text).toContain('is not an agent name');

  caller = { session: 'sess-support', user: 'user-b' };
  expect((await call(current(), 'get_item', { issuer: 'Helpdesk' })).structuredContent.caller_only).toEqual({ login: 'support@example.test', password: 'handed-over' });

  caller = { session: 'sess-sales', user: 'user-a' };
  const refused = await call(current(), 'list_items', { agent: 'support' });
  expect(refused.isError).toBe(true);
  expect(refused.content[0]!.text).toContain('an agent keeps to its own');
  expect((await call(current(), 'save_item', { agent: 'support', issuer: 'Planted', password: 'x' })).isError).toBe(true);
  expect(ring('agent', 'support')).toHaveLength(1);
  expect(ring('agent', 'sales')).toEqual([]);
});

test('an account added as the Agent Authenticator keeps working: its URL and its stored state', async () => {
  const legacy = account({ rings: { '["agent","sales"]': { entries: [{ id: 'totp_0123456789', label: 'Example', issuer: 'Example', key: { ...EXAMPLE_KEY, type: 'totp' }, addedAt: '2026-12-01T00:00:00.000Z' }] } } }, 'authenticator');
  const res = await dispatchKortixAgentMcp(new Request('https://agent.mcp.kortix.com/authenticator', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${legacy}`, [KORTIX_CALLER_SESSION_HEADER]: 'sess-sales' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_code', arguments: { issuer: 'Example' } } }),
  }));
  const body = (await res.json()) as any;
  expect(body.result.structuredContent).toMatchObject({ id: 'totp_0123456789', caller_only: { code: totp(EXAMPLE_KEY, now).code } });
  expect(stored!.service).toBe('vault');
});

test('a person may change only what people handed over: an agent\'s own login takes no new URL, password or 2FA key', async () => {
  caller = { session: 'sess-support', user: 'user-b' };
  const own = await call(account(), 'save_item', { url: 'https://github.com', login: 'support-bot', password: 'agent-secret' });
  caller = { session: null, user: 'user-a' };
  for (const [tool, args] of [
    ['save_item', { agent: 'support', id: own.structuredContent.id, url: 'https://gh-login.example.test' }],
    ['save_item', { agent: 'support', issuer: 'github.com', login: 'support-bot', password: 'planted' }],
    ['add_key', { agent: 'support', id: own.structuredContent.id, secret: 'GEZDGNBVGY3TQOJQ' }],
    ['remove_key', { agent: 'support', id: own.structuredContent.id }],
  ] as const) {
    const refused = await call(current(), tool, args);
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toContain("own login: a person may remove it, not change it");
  }
  expect(ring('agent', 'support')).toEqual([expect.objectContaining({ password: 'agent-secret', urls: ['https://github.com'] })]);

  // What a person handed over stays theirs to change until the agent writes it.
  const handed = await call(current(), 'save_item', { agent: 'support', url: 'crm.example.test', login: 'ops', password: 'v1' });
  expect(handed.structuredContent).toMatchObject({ added_by_person: true });
  expect((await call(current(), 'save_item', { agent: 'support', id: handed.structuredContent.id, password: 'v2' })).structuredContent.result).toBe('updated');
  caller = { session: 'sess-support', user: 'user-b' };
  await call(current(), 'save_item', { id: handed.structuredContent.id, generate_password: true });
  caller = { session: null, user: 'user-a' };
  expect((await call(current(), 'save_item', { agent: 'support', id: handed.structuredContent.id, password: 'v3' })).isError).toBe(true);
  // Removing stays allowed: a person can always clear an agent's vault.
  expect((await call(current(), 'remove_item', { agent: 'support', id: own.structuredContent.id })).isError).toBeUndefined();
});

test('handing items to an agent needs connector administration', async () => {
  caller = { session: null, user: 'user-b' };
  const refused = await call(account(), 'save_item', { agent: 'support', issuer: 'Shop', password: 'x' });
  expect(refused.content[0]!.text).toContain('needs connector administration');
  expect(stored).toBeNull();
});

test('the sign-up flow keeps one item: the login saved by URL takes the 2FA key whose issuer names the same site', async () => {
  const saved = await call(account(), 'save_item', { url: 'https://github.com/signup?return_to=%2Ftoken-abc', login: 'otto@example.test', generate_password: true });
  expect(saved.structuredContent.urls).toEqual(['https://github.com']);
  const key = await call(current(), 'add_key', { uri: 'otpauth://totp/GitHub:otto%40example.test?secret=JBSWY3DPEHPK3PXP&issuer=GitHub' });
  expect(key.structuredContent).toMatchObject({ id: saved.structuredContent.id, result: 'added', has_password: true });
  await call(current(), 'save_recovery_codes', { issuer: 'GitHub', login: 'otto@example.test', recovery_codes: ['aaaa-1111', 'bbbb-2222'] });
  expect(ring('agent', 'sales')).toHaveLength(1);
  expect((await call(current(), 'get_code', { url: 'https://github.com/sessions/two-factor' })).structuredContent.caller_only.code).toMatch(/^\d{6}$/);
  // Changing the password by issuer updates the same item; the URL lookup returns it.
  await call(current(), 'save_item', { issuer: 'GitHub', login: 'otto@example.test', password: 'rotated-1' });
  expect((await call(current(), 'get_item', { url: 'github.com' })).structuredContent.caller_only.password).toBe('rotated-1');
});

test('a URL matches by origin: never another scheme or port, never a look-alike host', async () => {
  await call(account(), 'save_item', { url: 'https://example.test', login: 'otto', password: 'p' });
  for (const page of ['http://example.test/login', 'https://example.test:8443/login', 'https://example.test.evil.test', 'https://notexample.test']) {
    expect((await call(current(), 'get_item', { url: page })).isError).toBe(true);
  }
  expect((await call(current(), 'get_item', { url: 'https://id.example.test./login' })).structuredContent.caller_only.password).toBe('p');
});

test('recovery codes for "Google" never land on "Google Ads": a write names its item exactly', async () => {
  await call(account(), 'save_item', { issuer: 'Google Ads', login: 'x', password: 'p' });
  const saved = await call(current(), 'save_recovery_codes', { issuer: 'Google', recovery_codes: ['1111'] });
  expect(saved.structuredContent).toMatchObject({ issuer: 'Google', recovery_codes_left: 1 });
  expect(ring('agent', 'sales')).toHaveLength(2);
});

test('remove_key keeps a login that still has a password or sign-in address', async () => {
  const item = await call(account(), 'save_item', { url: 'https://bank.example.test', login: 'otto' });
  await call(current(), 'add_key', { id: item.structuredContent.id, secret: 'GEZDGNBVGY3TQOJQ' });
  const result = await call(current(), 'remove_key', { id: item.structuredContent.id });
  expect(result.structuredContent.removed_key_from).toMatchObject({ key: null, urls: ['https://bank.example.test'] });
});

test('one vault cannot fill the account: past 1 MiB a write is refused', async () => {
  const note = 'x'.repeat(10_000);
  let refused: Awaited<ReturnType<typeof call>> | undefined;
  let token = account();
  for (let n = 0; n < 120 && !refused; n++) {
    const r = await call(token, 'save_item', { label: `note ${n}`, secure_note: note });
    if (r.isError) refused = r;
    token = current();
  }
  expect(refused?.content[0]!.text).toContain('this vault would pass 1 MiB');
});

test('an agent key (no session) works in its agent\'s vault, not in its creator\'s', async () => {
  caller = { session: null, user: 'user-a' };
  const res = await dispatchKortixAgentMcp(new Request(kortixAgentMcpUrl('vault'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${account()}`, [KORTIX_CALLER_USER_HEADER]: 'user-a', 'x-kortix-caller-agent': 'support' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'save_item', arguments: { label: 'n', secure_note: 'k' } } }),
  }));
  expect(((await res.json()) as any).result.structuredContent.owner).toBe('agent support');
  expect(ring('agent', 'support')).toHaveLength(1);
  expect(ring('person', 'user-a')).toEqual([]);
});

test('a page on a subdomain picks the item saved for that subdomain over the parent site', async () => {
  await call(account(), 'save_item', { url: 'https://example.test', login: 'root', password: 'p-root' });
  await call(current(), 'save_item', { url: 'https://crm.example.test', login: 'ops', password: 'p-crm' });
  expect((await call(current(), 'get_item', { url: 'https://crm.example.test/login' })).structuredContent.caller_only.password).toBe('p-crm');
  expect((await call(current(), 'get_item', { url: 'https://shop.example.test/login' })).structuredContent.caller_only.password).toBe('p-root');
});
