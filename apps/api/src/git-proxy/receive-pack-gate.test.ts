/**
 * End-to-end proof of the push gate, driven by a REAL `git push` process.
 *
 * The unit tests cover the parser and the policy in isolation. This one covers
 * what neither can: that the bytes the proxy writes back are bytes git accepts,
 * and that a refusal reaches the user as a git rejection rather than a broken
 * transport. Both protocol traps this file guards against were live bugs found
 * against git 2.39.1 — a missing sideband band byte (`bad band #117`) and a
 * pkt-line length counted in characters instead of bytes.
 *
 * The whole path runs for real: git's own wire protocol, the real Hono app, the
 * real parser, the real policy. Only the authorization verdict and the upstream
 * are stood in for, because neither is what this test is about.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { MAX_COMMAND_SECTION_BYTES } from './receive-pack';

const PROJECT_ID = 'b06a70f1-be0a-4fd0-b052-26fffb92713f';
const SESSION_ID = '9bf3acd4-85bc-46fe-a938-e61404e00270';
const DEFAULT_BRANCH = 'main';

/** Swapped per test to impersonate each class of credential. */
let principal: any = { kind: 'user', userId: 'user-1' };
/** The agent grant the scope resolver reads; null = an ungoverned project. */
let agentGrant: any = null;
/** Refs the fake upstream actually received — empty means nothing was forwarded. */
let upstreamReceived: string[] = [];
/** The body of the last push the fake upstream received. */
let lastUpstreamBody = '';
/** Every upstream request with the client port of the connection it rode. */
let upstreamConnections: Array<{ method: string; path: string; port: number }> = [];

/** What IAM answers for a human's ref-scope question; swapped per test. */
let iamAllowsHuman = true;
const realActor = await import('../iam/actor');
mock.module('../iam/actor', () => ({ ...realActor, actorForToken: async () => ({ userId: 'u1' }) }));
const realAuthorize = await import('../iam/authorize');
mock.module('../iam/authorize', () => ({
  ...realAuthorize,
  authorize: async () => ({ allowed: iamAllowsHuman }),
}));

// The transport fixture has no database. Writer serialization and stale
// authorization are exercised against PostgreSQL in git-migration-lock.integration.test.ts.
// Here the stand-in records whether the migration lock is held when the pack
// reaches the upstream, and can play a migration that holds it.
let migrating = false;
let lockHeld = false;
let lockHeldAtUpstream: boolean[] = [];
class GitMigrationBusyError extends Error {}
mock.module('../projects/lib/git-migration-lock', () => ({
  withProjectGitWrite: async (_projectId: string, action: () => Promise<unknown>) => {
    if (migrating) throw new GitMigrationBusyError('Repository migration in progress; retry later');
    lockHeld = true;
    try { return await action(); } finally { lockHeld = false; }
  },
  GitMigrationBusyError,
}));
const realDb = await import('../shared/db');
/** The repository the project row names now; a test moves it to play a cutover. */
let currentRepoUrl: string | undefined;
let cutoverDuringPush = false;
mock.module('../shared/db', () => ({ ...realDb, db: {
  select: () => ({ from: () => ({ where: async () => [{ repoUrl: currentRepoUrl, metadata: {} }] }) }),
} }));

const realProjects = await import('../projects');
mock.module('../projects', () => ({
  ...realProjects,
  authorizeGitProxy: async () => ({
    ok: true,
    principal,
    // The real `authorizeGitProxy` resolves the session's agent grant and
    // surfaces it here; the receive-pack route then places it on the request
    // context for the ref-scope resolver. The test must NOT inject the grant
    // through a host middleware, or it would mask the exact plumbing under test.
    agentGrant,
    project: {
      projectId: PROJECT_ID,
      accountId: 'acc-1',
      defaultBranch: DEFAULT_BRANCH,
      metadata: {},
    },
  }),
  resolveProjectUpstream: async () => ({ url: upstreamUrl, headers: {} }),
}));
// A push to another branch marks the session that owns it, a database write.
// This file has no database: the write is stood in for here and proven in
// integration-change-request-automerge-foreign-push-http.test.ts.
/** The pack each manifest check of a default-branch push received. */
let checkedPacks: Buffer[] = [];
const realSurface = await import('../projects/surface');
mock.module('../projects/surface', () => ({
  ...realSurface,
  markForeignSessionBranchPush: async () => 0,
  // The manifest check itself is proven in push-manifest-check.test.ts. Here
  // it records the pack the gate hands it, and finds no error.
  pushedManifestSyntaxError: async (_project: unknown, _update: unknown, pack: Uint8Array) => {
    checkedPacks.push(Buffer.from(pack));
    return null;
  },
}));
// The project row of this file has no repository, so the check's project is stood in for.
const realGit = await import('../projects/lib/git');
mock.module('../projects/lib/git', () => ({
  ...realGit,
  loadGitProject: async () => ({ projectId: PROJECT_ID, defaultBranch: DEFAULT_BRANCH }),
}));

const { gitProxyApp, __resetGitProxyMemosForTests } = await import('./index');

const pkt = (s: string) => (Buffer.byteLength(s, 'utf8') + 4).toString(16).padStart(4, '0') + s;
/** Stand-in tip for every ref the fake upstream advertises. */
const REMOTE_SHA = 'c'.repeat(39) + '7';

let proxyServer: ReturnType<typeof Bun.serve>;
let upstreamServer: ReturnType<typeof Bun.serve>;
let upstreamUrl = '';
let proxyBase = '';
let workdir = '';

beforeAll(async () => {
  // Stands in for GitHub: advertises one ref, accepts any push, records it.
  upstreamServer = Bun.serve({
    port: 0,
    async fetch(req, server) {
      const url = new URL(req.url);
      upstreamConnections.push({ method: req.method, path: url.pathname, port: server.requestIP(req)?.port ?? -1 });
      if (url.pathname.endsWith('/info/refs')) {
        // Advertise the refs the tests operate on. An "empty repository"
        // advertisement would make git refuse a delete client-side ("remote ref
        // does not exist") and the push would never reach the gate under test.
        const advertised = [
          'refs/heads/main',
          'refs/heads/feature',
          `refs/heads/${SESSION_ID}`,
        ];
        // `delete-refs` is REQUIRED for the delete cases to reach the server at
        // all: without it git rejects a deletion client-side, and a test that
        // asserts only "[remote rejected]" would pass while exercising nothing.
        // `push-options` lets `git push -o` send an option section; git sends
        // none without `-o`.
        const caps =
          'report-status report-status-v2 delete-refs side-band-64k ofs-delta push-options object-format=sha1';
        const body =
          pkt('# service=git-receive-pack\n') +
          '0000' +
          advertised
            .map((ref, i) =>
              pkt(i === 0 ? `${REMOTE_SHA} ${ref}\0${caps}\n` : `${REMOTE_SHA} ${ref}\n`),
            )
            .join('') +
          '0000';
        return new Response(body, {
          headers: { 'content-type': 'application/x-git-receive-pack-advertisement' },
        });
      }
      lockHeldAtUpstream.push(lockHeld);
      if (cutoverDuringPush) currentRepoUrl = 'https://gitlab.com/synthetic/destination.git';
      const body = Buffer.from(await req.arrayBuffer()).toString('latin1');
      lastUpstreamBody = body;
      const refs = [...body.matchAll(/[0-9a-f]{40} [0-9a-f]{40} (refs\/[^\0\n]+)/g)].map(
        (m) => m[1]!,
      );
      upstreamReceived.push(...refs);
      const inner = pkt('unpack ok\n') + refs.map((r) => pkt(`ok ${r}\n`)).join('') + '0000';
      const framed = Buffer.concat([
        Buffer.from(
          (Buffer.byteLength(inner) + 5).toString(16).padStart(4, '0') + '\x01',
          'latin1',
        ),
        Buffer.from(inner, 'latin1'),
        Buffer.from('0000', 'latin1'),
      ]);
      return new Response(framed, {
        headers: { 'content-type': 'application/x-git-receive-pack-result' },
      });
    },
  });
  upstreamUrl = `http://127.0.0.1:${upstreamServer.port}/upstream.git`;

  // The receive-pack route must place the grant it got from `authorizeGitProxy`
  // onto the request context — the same contract the ordinary auth middleware
  // fulfills on every non-git route. A parent app that injected the grant here
  // would hide a missing `c.set('agentGrant', …)` in the route, so mount the
  // app without one and let the route under test do the work.
  const host = new Hono();
  host.route('/', gitProxyApp);
  proxyServer = Bun.serve({ port: 0, fetch: (req) => host.fetch(req) });
  proxyBase = `http://127.0.0.1:${proxyServer.port}/${PROJECT_ID}.git`;

  // A real local repo with real commits to push.
  workdir = mkdtempSync(join(tmpdir(), 'kortix-gate-'));
  await git(['init', '-q', '-b', DEFAULT_BRANCH, '.']);
  for (const n of [1, 2]) {
    await Bun.write(join(workdir, `f${n}.txt`), `line ${n}\n`);
    await git(['add', '-A']);
    await git(['-c', 'user.email=t@k.ai', '-c', 'user.name=t', 'commit', '-qm', `c${n}`]);
  }
  await git(['remote', 'add', 'origin', proxyBase]);
});

afterAll(() => {
  proxyServer?.stop(true);
  upstreamServer?.stop(true);
  if (workdir) rmSync(workdir, { recursive: true, force: true });
});

/**
 * Always ASYNC. `spawnSync` would block this thread, and `Bun.serve` answers on
 * the same event loop — a synchronous git process and the proxy it is talking
 * to deadlock each other instantly.
 */
async function git(args: string[]): Promise<{ code: number; output: string }> {
  const proc = Bun.spawn(['git', ...args], {
    cwd: workdir,
    stdout: 'pipe',
    stderr: 'pipe',
    // Never let git block on a credential prompt inside a test.
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'echo' },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, output: `${stdout}${stderr}` };
}

/**
 * Run a real `git push` and return what the user would see.
 *
 * The credential is a real Basic header in the shape the proxy parses (token in
 * the password slot); the VERDICT it produces is mocked, but the proxy's own
 * `authorize()` still refuses a request with no Authorization header at all, so
 * the header has to be here.
 */
async function push(...args: string[]): Promise<{ code: number; output: string }> {
  upstreamReceived = [];
  __resetGitProxyMemosForTests();
  const basic = Buffer.from('x-access-token:kortix_test_token').toString('base64');
  return git(['-c', `http.extraHeader=Authorization: Basic ${basic}`, 'push', ...args]);
}

describe('a session principal', () => {
  beforeAll(() => {
    principal = { kind: 'session', sessionId: SESSION_ID, branch: SESSION_ID, userId: 'user-1', tokenId: 'tok-1' };
  });

  test('is refused pushing the default branch, as a git rejection', async () => {
    const { code, output } = await push('--force', 'origin', `${DEFAULT_BRANCH}:refs/heads/main`);
    expect(code).not.toBe(0);
    // The native git rejection shape — not a transport error.
    expect(output).toContain('[remote rejected]');
    // git renders the SHORT ref name in this line, not the fully-qualified one.
    expect(output).toContain('main -> main');
    expect(output).toContain('own branch');
    // Neither of the protocol traps this guards against.
    expect(output).not.toContain('bad band');
    expect(output).not.toContain('bad line length');
    expect(output).not.toContain('hung up unexpectedly');
    // Nothing was forwarded: the pack never left the client.
    expect(upstreamReceived).toEqual([]);
  });

  test('is refused pushing another session branch', async () => {
    const { code, output } = await push('--force', 'origin', `HEAD:refs/heads/${'1'.repeat(8)}-other`);
    expect(code).not.toBe(0);
    expect(output).toContain('[remote rejected]');
    expect(upstreamReceived).toEqual([]);
  });

  test('is refused deleting another branch', async () => {
    const { code, output } = await push('origin', '--delete', 'refs/heads/feature');
    expect(code).not.toBe(0);
    expect(output).toContain('[remote rejected]');
    // The reason proves the refusal came from OUR gate. Without it, git's own
    // client-side refusal would satisfy `[remote rejected]` just as well.
    expect(output).toContain('own branch');
    expect(upstreamReceived).toEqual([]);
  });

  test('deleting the default branch hits the structural floor, not the session rule', async () => {
    const { code, output } = await push('origin', '--delete', 'refs/heads/main');
    expect(code).not.toBe(0);
    expect(output).toContain('[remote rejected]');
    expect(output).toContain('cannot be deleted');
    expect(upstreamReceived).toEqual([]);
  });

  test('the refusal names the branch it MAY push, so an agent can recover', async () => {
    const { output } = await push('--force', 'origin', `${DEFAULT_BRANCH}:refs/heads/main`);
    expect(output).toContain(SESSION_ID);
    expect(output).toContain('change request');
  });

  test('CAN push its own branch, and the pack reaches the upstream', async () => {
    const { code, output } = await push('--force', 'origin', `HEAD:refs/heads/${SESSION_ID}`);
    expect(output).not.toContain('[remote rejected]');
    expect(code).toBe(0);
    expect(upstreamReceived).toEqual([`refs/heads/${SESSION_ID}`]);
  });

  test('a mixed push is refused whole — no partial forward', async () => {
    const { code, output } = await push(
      '--force',
      'origin',
      `HEAD:refs/heads/${SESSION_ID}`,
      'HEAD:refs/heads/main',
    );
    expect(code).not.toBe(0);
    expect(output).toContain('[remote rejected]');
    // The allowed ref must NOT have been forwarded on its own: the pack is one
    // stream and cannot be split.
    expect(upstreamReceived).toEqual([]);
    // So git reports it rejected too, with how to land it: a report of `ok`
    // made git print it as pushed and move its remote-tracking ref.
    const lines = output.split('\n').filter((line) => line.includes(' -> '));
    expect(lines).toHaveLength(2);
    expect(lines.every((line) => line.includes('[remote rejected]'))).toBe(true);
    expect(output).toContain(`HEAD -> ${SESSION_ID} (not pushed: another ref in this push was refused; push this ref on its own)`);
  });

  test('a push of 300 refused refs gets one rejection line per ref, not a protocol error', async () => {
    // Each ref name is over 200 characters, so the report of 300 refused refs
    // is over 64 KiB whatever the reason: more than one sideband packet holds.
    const refs = Array.from({ length: 300 }, (_, i) => `refs/heads/refused-${String(i).padStart(3, '0')}-${'x'.repeat(190)}`);
    const { code, output } = await push('origin', ...refs.map((ref) => `HEAD:${ref}`));
    expect(code).not.toBe(0);
    expect(output).not.toContain('protocol error');
    const rejected = output.split('\n').filter((line) => line.includes('[remote rejected]'));
    // One line per ref, each naming its own ref and the gate's reason.
    expect(rejected).toHaveLength(300);
    expect(new Set(rejected.map((line) => line.match(/refused-(\d{3})-/)?.[1])).size).toBe(300);
    expect(rejected.every((line) => line.includes('own branch'))).toBe(true);
    expect(upstreamReceived).toEqual([]);
  }, 60_000);
});

describe('a user principal', () => {
  beforeAll(() => {
    principal = { kind: 'user', userId: 'user-1', tokenId: 'tok-1' };
    iamAllowsHuman = true;
  });

  test('CAN push the default branch — `kortix ship` on main still works', async () => {
    const { code } = await push('--force', 'origin', `${DEFAULT_BRANCH}:refs/heads/main`);
    expect(code).toBe(0);
    expect(upstreamReceived).toEqual(['refs/heads/main']);
  });

  test('CAN push and delete an ordinary branch', async () => {
    expect((await push('--force', 'origin', 'HEAD:refs/heads/feature')).code).toBe(0);
    const { code } = await push('origin', '--delete', 'refs/heads/feature');
    expect(code).toBe(0);
    expect(upstreamReceived).toEqual(['refs/heads/feature']);
  });

  test('WITHOUT project.gitops.ref.delete, cannot delete even an ordinary branch', async () => {
    // `project.gitops.push` authorizes a push, not a deletion: a branch is
    // frequently someone else's, and the delete is not recoverable from the
    // client that issued it. `manager` is seeded with the leaf, so a manager is
    // unaffected; this is a plain member with push rights.
    await push('--force', 'origin', 'HEAD:refs/heads/revokable');
    iamAllowsHuman = false;
    try {
      const { code, output } = await push('origin', '--delete', 'refs/heads/revokable');
      expect(code).not.toBe(0);
      expect(output).toContain('[remote rejected]');
      expect(upstreamReceived).toEqual([]);
    } finally {
      iamAllowsHuman = true;
    }
  });

  test('is refused deleting the default branch', async () => {
    const { code, output } = await push('origin', '--delete', 'refs/heads/main');
    expect(code).not.toBe(0);
    expect(output).toContain('[remote rejected]');
    expect(output).toContain('cannot be deleted');
    expect(upstreamReceived).toEqual([]);
  });
});

// The gate reads a push to the default branch whole and walks past its
// push-option section to the pack the manifest check reads.
describe('the push-option section of a push to the default branch', () => {
  /** A pack header: signature, version 2, zero objects. */
  const PACK = 'PACK\x00\x00\x00\x02\x00\x00\x00\x00';

  beforeAll(() => {
    principal = { kind: 'user', userId: 'user-1', tokenId: 'tok-1' };
    agentGrant = null;
    iamAllowsHuman = true;
  });

  /** POST a push of main by hand with `afterCommands` after its command section: git never sends a malformed one. */
  async function postReceivePack(afterCommands: string): Promise<{ status: number; text: string }> {
    upstreamReceived = [];
    checkedPacks = [];
    __resetGitProxyMemosForTests();
    const command = `${REMOTE_SHA} ${'d'.repeat(40)} refs/heads/main\0 report-status-v2 side-band-64k push-options object-format=sha1\n`;
    const basic = Buffer.from('x-access-token:kortix_test_token').toString('base64');
    const res = await fetch(`${proxyBase}/git-receive-pack`, {
      method: 'POST',
      headers: { authorization: `Basic ${basic}`, 'content-type': 'application/x-git-receive-pack-request' },
      body: Buffer.from(pkt(command) + '0000' + afterCommands, 'latin1'),
    });
    return { status: res.status, text: await res.text() };
  }

  test('a real push with push options reaches the upstream, and the check gets the pack after the options', async () => {
    checkedPacks = [];
    const { code } = await push('-o', 'ci.skip', '--force', 'origin', `${DEFAULT_BRANCH}:refs/heads/main`);
    expect(code).toBe(0);
    expect(upstreamReceived).toEqual(['refs/heads/main']);
    expect(lastUpstreamBody).toContain('ci.skip');
    expect(checkedPacks).toHaveLength(1);
    const pack = checkedPacks[0]!.toString('latin1');
    expect(pack.startsWith('PACK')).toBe(true);
    // The pack is the tail of the forwarded body, which carries the option section unchanged.
    expect(lastUpstreamBody.endsWith(pack)).toBe(true);
  });

  test('a real push without push options hands the check its pack as before', async () => {
    checkedPacks = [];
    const { code } = await push('--force', 'origin', `${DEFAULT_BRANCH}:refs/heads/main`);
    expect(code).toBe(0);
    expect(checkedPacks).toHaveLength(1);
    const pack = checkedPacks[0]!.toString('latin1');
    expect(pack.startsWith('PACK')).toBe(true);
    expect(lastUpstreamBody.endsWith(pack)).toBe(true);
  });

  test('a hand-written push with a valid option section reaches the upstream', async () => {
    const res = await postReceivePack(pkt('ci.skip') + '0000' + PACK);
    expect(res.status).toBe(200);
    expect(upstreamReceived).toEqual(['refs/heads/main']);
    expect(checkedPacks.map((p) => p.toString('latin1'))).toEqual([PACK]);
  });

  for (const [rule, afterCommands] of [
    ['a push-option header that is not four hex digits', '04zz' + '0000' + PACK],
    ['a push-option length below 4', '0003' + '0000' + PACK],
    ['a signed push-option length', '-004' + '0000' + PACK],
    ['an invalid push-option header after a valid one', '0004' + '-004' + '0000' + PACK],
  ] as const) {
    test(`refuses ${rule} with 400; nothing is checked or forwarded`, async () => {
      const res = await postReceivePack(afterCommands);
      expect(res).toEqual({ status: 400, text: 'malformed pkt-line length' });
      expect(checkedPacks).toEqual([]);
      expect(upstreamReceived).toEqual([]);
    });
  }

  test('refuses a body that ends inside the push-option section with 400', async () => {
    const res = await postReceivePack(pkt('ci.skip'));
    expect(res).toEqual({ status: 400, text: 'truncated push-option section' });
    expect(upstreamReceived).toEqual([]);
  });
});

describe('a push and a Git migration (KRTX-5409)', () => {
  beforeAll(() => {
    principal = { kind: 'user', userId: 'user-1' };
  });

  test('the pack streams to the upstream after the migration lock is released', async () => {
    lockHeldAtUpstream = [];
    expect((await push('--force', 'origin', 'HEAD:refs/heads/feature')).code).toBe(0);
    expect(upstreamReceived).toEqual(['refs/heads/feature']);
    expect(lockHeldAtUpstream).toEqual([false]);
  });

  test('a cutover that commits while the push is in flight reports the push as failed', async () => {
    cutoverDuringPush = true;
    try {
      const { code, output } = await push('--force', 'origin', 'HEAD:refs/heads/feature');
      // The pack reached the retained source, but the client must push again to the new remote.
      expect(upstreamReceived).toEqual(['refs/heads/feature']);
      expect(code).not.toBe(0);
      expect(output).toContain('409');
    } finally {
      cutoverDuringPush = false;
      currentRepoUrl = undefined;
    }
  });

  test('while a migration holds the lock, the push is refused and nothing is forwarded', async () => {
    migrating = true;
    try {
      const { code, output } = await push('--force', 'origin', 'HEAD:refs/heads/feature');
      expect(code).not.toBe(0);
      expect(output).toContain('409');
      expect(upstreamReceived).toEqual([]);
    } finally { migrating = false; }
  });
});

describe('a session GRANTED project.gitops.ref.any', () => {
  beforeAll(() => {
    principal = { kind: 'session', sessionId: SESSION_ID, branch: SESSION_ID, userId: 'user-1', tokenId: 'tok-1' };
    agentGrant = { agent: 'main', permissions: ['project.gitops.ref.any'] };
  });
  afterAll(() => {
    agentGrant = null;
  });

  test('cannot push another branch when IAM denies the granted scope', async () => {
    iamAllowsHuman = false;
    try {
      const { code, output } = await push('--force', 'origin', 'HEAD:refs/heads/shared');
      expect(code).not.toBe(0);
      expect(output).toContain('[remote rejected]');
      expect(upstreamReceived).toEqual([]);
    } finally {
      iamAllowsHuman = true;
    }
  });

  test('CAN push another branch — the scope is what makes it deliberate', async () => {
    const { code, output } = await push('--force', 'origin', 'HEAD:refs/heads/shared');
    expect(output).not.toContain('[remote rejected]');
    expect(code).toBe(0);
    expect(upstreamReceived).toEqual(['refs/heads/shared']);
  });

  test('is STILL refused deleting the default branch — a floor no grant lifts', async () => {
    const { code, output } = await push('origin', '--delete', 'refs/heads/main');
    expect(code).not.toBe(0);
    expect(output).toContain('cannot be deleted');
    expect(upstreamReceived).toEqual([]);
  });

  test('is STILL refused deleting another branch — that needs the delete scope', async () => {
    const { code, output } = await push('origin', '--delete', 'refs/heads/feature');
    expect(code).not.toBe(0);
    expect(output).toContain('[remote rejected]');
    expect(upstreamReceived).toEqual([]);
  });
});

// An upstream may answer a push before it has read the whole body (a
// rejection, a size limit). Bun's fetch then pools the socket while the body is
// still in flight, and the next request to that host (any project's) is written
// onto it and fails to parse: the local-git fixture showed exactly this as a
// bare 400 (GH-17 / AGP-10, 2026-09-23). A push therefore never shares its
// upstream connection with a later request.
describe('the upstream connection of a push', () => {
  beforeAll(() => {
    principal = { kind: 'user', userId: 'user-1', tokenId: 'tok-1' };
    agentGrant = null;
    iamAllowsHuman = true;
  });

  test('is never reused by the next upstream request', async () => {
    upstreamConnections = [];
    const pushed = await push('--force', 'origin', 'HEAD:refs/heads/feature');
    expect(pushed.code).toBe(0);
    expect(upstreamReceived).toEqual(['refs/heads/feature']);
    // This fake upstream advertises receive-pack only: a second push's ref
    // discovery is the next upstream request.
    const again = await push('origin', '--delete', 'refs/heads/feature');
    expect(again.code).toBe(0);

    const pushIndex = upstreamConnections.findIndex(
      (c) => c.method === 'POST' && c.path.endsWith('/git-receive-pack'),
    );
    expect(pushIndex).toBeGreaterThanOrEqual(0);
    const pushPort = upstreamConnections[pushIndex]!.port;
    const later = upstreamConnections.slice(pushIndex + 1);
    expect(later.length).toBeGreaterThan(0);
    expect(later.filter((c) => c.port === pushPort)).toEqual([]);
  });
});

// The client decides how small the chunks of its body are, down to one byte.
// The gate parses each chunk once, so its work grows with the length of the
// command section, not with the number of chunks.
describe('a command section sent in small chunks', () => {
  /** The CPU the gate may spend on one such request. */
  const CPU_BUDGET_SECONDS = 1;

  beforeAll(() => {
    principal = { kind: 'user', userId: 'user-1', tokenId: 'tok-1' };
    agentGrant = null;
    iamAllowsHuman = true;
  });

  /** `size` bytes of valid ref commands with no flush-pkt. */
  function commandsWithoutFlush(size: number): Uint8Array {
    const line = pkt(`${REMOTE_SHA} ${'d'.repeat(40)} refs/heads/feature\n`);
    return Buffer.from(line.repeat(Math.ceil(size / line.length)), 'latin1').subarray(0, size);
  }

  function cpuSecondsSince(start: NodeJS.CpuUsage): number {
    const used = process.cpuUsage(start);
    return (used.user + used.system) / 1e6;
  }

  /** POST `body` to the gate in `chunk`-byte chunks: the answer, and the CPU seconds this process spent on it. */
  async function postInChunks(body: Uint8Array, chunk: number) {
    upstreamReceived = [];
    const cpu = process.cpuUsage();
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        // Past the budget the gate has failed already: stop sending, do not wait it out.
        if (sent % (1024 * chunk) === 0 && cpuSecondsSince(cpu) > CPU_BUDGET_SECONDS) {
          return controller.error(new Error('the gate spent its CPU budget'));
        }
        if (sent >= body.length) return controller.close();
        controller.enqueue(body.subarray(sent, sent + chunk));
        sent += chunk;
      },
    });
    const basic = Buffer.from('x-access-token:kortix_test_token').toString('base64');
    const res = await gitProxyApp.fetch(
      new Request(`http://gate.test/${PROJECT_ID}.git/git-receive-pack`, {
        method: 'POST',
        headers: { authorization: `Basic ${basic}`, 'content-type': 'application/x-git-receive-pack-request' },
        body: stream,
        duplex: 'half',
      } as RequestInit),
    );
    return { status: res.status, text: await res.text(), cpuSeconds: cpuSecondsSince(cpu) };
  }

  for (const [label, size, chunk, answer] of [
    ['64 KiB in 1-byte chunks, then the end of the body', 64 * 1024, 1, 'truncated receive-pack request'],
    ['1 MiB in 4-byte chunks, past the bound', MAX_COMMAND_SECTION_BYTES + 1024, 4, 'receive-pack command section is implausibly large'],
  ] as const) {
    test(`${label}: 400 as for one chunk, within the CPU budget`, async () => {
      const body = commandsWithoutFlush(size);
      expect(await postInChunks(body, body.length)).toMatchObject({ status: 400, text: answer });
      const small = await postInChunks(body, chunk);
      expect(small.cpuSeconds).toBeLessThan(CPU_BUDGET_SECONDS);
      expect(small).toMatchObject({ status: 400, text: answer });
      expect(upstreamReceived).toEqual([]);
    });
  }
});
