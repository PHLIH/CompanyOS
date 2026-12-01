/**
 * The shared base-tip check against a real PostgreSQL: concurrent requests of
 * one `(project, ref)` ask the upstream once per interval, every other request
 * reads the stored tip, a base move expires the row, and a failed check does
 * not stand. The upstream is a recorded fake.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { accounts, baseTipChecks, projects } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { dbBaseTipStore, expireBaseTips, publishBaseTipProof, sharedBaseTip, storedBaseTipProof } from './base-tip';
import { loadProjectAgents } from '../projects/agents';
import { listRepoFiles } from '../projects/git/files';
import { loadRepoConfigSummary } from '../projects/git/config';
import { invalidateProjectMirror } from '../projects/git/mirror';
import { buildConfigRelease } from './builder';
import { MemoryConfigArchiveStore } from './__tests__/fakes';

const TIP_A = 'a'.repeat(40);
const TIP_B = 'b'.repeat(40);
const INTERVAL_MS = 60_000;

let accountId: string;
let projectId: string;
let upstream: string;
let asks: number;
let clock: Date;
/** Resolves when the fake upstream is asked: the check has claimed its row by then. */
let asked: () => void = () => {};

const project = () => ({ projectId, repoUrl: 'https://example.test/r.git', defaultBranch: 'main', manifestPath: 'kortix.yaml', gitAuthToken: null });
const deps = {
  store: dbBaseTipStore,
  ask: async () => {
    asks += 1;
    asked();
    // Long enough that the concurrent requests below all arrive while it runs.
    await Bun.sleep(50);
    if (upstream === 'down') throw new Error('upstream unreachable');
    return upstream;
  },
  now: () => clock,
  intervalMs: () => INTERVAL_MS,
};
const tip = (ref = 'main') => sharedBaseTip(project(), ref, deps);

beforeEach(async () => {
  accountId = randomUUID();
  projectId = randomUUID();
  upstream = TIP_A;
  asks = 0;
  clock = new Date();
  await db.insert(accounts).values({ accountId, name: 'base tip test' });
  await db.insert(projects).values({ projectId, accountId, name: 'base tip test', repoUrl: 'https://example.test/r.git' });
});

afterEach(async () => {
  await db.delete(projects).where(eq(projects.projectId, projectId));
  await db.delete(accounts).where(eq(accounts.accountId, accountId));
});

describe('sharedBaseTip', () => {
  test('one request asks the upstream; later requests in the interval read the stored tip', async () => {
    expect(await tip()).toBe(TIP_A);
    expect(asks).toBe(1);

    upstream = TIP_B;
    clock = new Date(clock.getTime() + INTERVAL_MS - 1);
    expect(await Promise.all([tip(), tip(), tip()])).toEqual([TIP_A, TIP_A, TIP_A]);
    expect(asks).toBe(1);

    // Past the interval exactly one of the concurrent requests asks again.
    clock = new Date(clock.getTime() + 2);
    await Promise.all([tip(), tip(), tip(), tip()]);
    expect(asks).toBe(2);
    expect(await tip()).toBe(TIP_B);
    expect(asks).toBe(2);
  });

  test('requests that arrive during the first check ask too: there is no tip to share yet', async () => {
    await Promise.all([tip(), tip()]);
    expect(asks).toBe(2);
    const [row] = await db.select().from(baseTipChecks).where(eq(baseTipChecks.projectId, projectId));
    expect(row!.tip).toBe(TIP_A);
  });

  test('each ref has its own row', async () => {
    await tip('main');
    await tip('release');
    expect(asks).toBe(2);
  });

  test('a base move expires every ref of the project: the next request asks', async () => {
    await tip('main');
    await tip('release');
    upstream = TIP_B;
    await expireBaseTips(projectId);
    expect(await tip('main')).toBe(TIP_B);
    expect(await tip('release')).toBe(TIP_B);
    expect(asks).toBe(4);
  });

  test('a move during a check keeps the row expired: the stale answer is not stored', async () => {
    // Expire while the check runs: after its claim, before its answer. A fixed
    // sleep raced the claim's write under load, and the move then landed first.
    const checking = new Promise<void>((resolve) => (asked = resolve));
    const first = tip();
    await checking;
    await expireBaseTips(projectId);
    expect(await first).toBe(TIP_A);
    upstream = TIP_B;
    expect(await tip()).toBe(TIP_B);
    expect(asks).toBe(2);
  });

  test('the stored proof carries when its check asked; a re-check in flight keeps the old time; a base move clears it', async () => {
    expect(await storedBaseTipProof(projectId, 'main')).toBeNull();
    const firstAsked = clock;
    await tip();
    expect(await storedBaseTipProof(projectId, 'main')).toEqual({ tip: TIP_A, provenAt: firstAsked.getTime() });

    // The re-check claims the row: `checked_at` moves, the stored tip and its
    // proof time stay those of the first check until the answer lands.
    clock = new Date(clock.getTime() + INTERVAL_MS + 1);
    upstream = TIP_B;
    const checking = new Promise<void>((resolve) => (asked = resolve));
    const recheck = tip();
    await checking;
    expect(await storedBaseTipProof(projectId, 'main')).toEqual({ tip: TIP_A, provenAt: firstAsked.getTime() });
    await recheck;
    expect(await storedBaseTipProof(projectId, 'main')).toEqual({ tip: TIP_B, provenAt: clock.getTime() });

    await expireBaseTips(projectId);
    expect(await storedBaseTipProof(projectId, 'main')).toBeNull();
  });

  test('a failed check does not stand for the interval', async () => {
    await tip();
    clock = new Date(clock.getTime() + INTERVAL_MS + 1);
    upstream = 'down';
    await expect(tip()).rejects.toThrow('upstream unreachable');
    upstream = TIP_B;
    expect(await tip()).toBe(TIP_B);
    expect(asks).toBe(3);
  });
});

describe('publishBaseTipProof (a mirror fetch shares the tip it saw)', () => {
  const at = (offsetMs: number) => Date.now() + offsetMs;

  test('a first proof creates the row; the shared check in the interval then reads it without asking', async () => {
    const askedAt = at(-1_000);
    clock = new Date(askedAt + 5_000);
    await publishBaseTipProof(projectId, 'main', TIP_A, askedAt);

    expect(await storedBaseTipProof(projectId, 'main')).toEqual({ tip: TIP_A, provenAt: askedAt });
    expect(await tip()).toBe(TIP_A);
    expect(asks).toBe(0);
  });

  test('a newer proof replaces an older one; an older one never replaces a newer one', async () => {
    await publishBaseTipProof(projectId, 'main', TIP_A, at(-10_000));
    await publishBaseTipProof(projectId, 'main', TIP_B, at(-5_000));
    expect((await storedBaseTipProof(projectId, 'main'))?.tip).toBe(TIP_B);

    await publishBaseTipProof(projectId, 'main', TIP_A, at(-8_000));
    expect((await storedBaseTipProof(projectId, 'main'))?.tip).toBe(TIP_B);
  });

  test('an expired row stays expired: a base move still makes the next check ask', async () => {
    await publishBaseTipProof(projectId, 'main', TIP_A, at(-10_000));
    await expireBaseTips(projectId);
    // A fetch that started before the move lands after it.
    await publishBaseTipProof(projectId, 'main', TIP_A, at(-5_000));

    expect(await storedBaseTipProof(projectId, 'main')).toBeNull();
    upstream = TIP_B;
    expect(await tip()).toBe(TIP_B);
    expect(asks).toBe(1);
  });
});

// The real desired-release check, not the injected upstream used above. A
// synthetic Git remote plus trace2 counts network commands without GitHub.
test('checking an unchanged base tip never downloads the repository', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kortix-base-tip-fetches-'));
  const previousTrace = process.env.GIT_TRACE2_EVENT;
  const previousCache = process.env.KORTIX_GIT_CACHE_DIR;
  const trace = join(root, 'git-trace.jsonl');
  const exec = promisify(execFile);
  const git = (...args: string[]) => exec('git', args);
  try {
    const remote = join(root, 'remote.git');
    const work = join(root, 'work');
    await git('init', '--bare', '--initial-branch=main', remote);
    await git('init', '--initial-branch=main', work);
    await writeFile(join(work, 'kortix.yaml'), 'default_agent: worker\nagents:\n  worker:\n    prompt: Work.\n');
    await git('-C', work, 'add', 'kortix.yaml');
    await git('-C', work, '-c', 'user.name=Fixture', '-c', 'user.email=agent@kortix.ai', 'commit', '-m', 'seed');
    await git('-C', work, 'push', remote, 'main');
    const first = (await git('-C', work, 'rev-parse', 'HEAD')).stdout.trim();
    const repo = { ...project(), repoUrl: remote, gitAuthToken: 'synthetic' };
    process.env.KORTIX_GIT_CACHE_DIR = join(root, 'cache');
    process.env.GIT_TRACE2_EVENT = trace;

    // Compare the actual Git-facing adapters used by session create, project
    // detail and release builds. Keep fixture pushes outside the trace window.
    const counts = async () => {
      const events = (await readFile(trace, 'utf8').catch(() => '')).split('\n').filter(Boolean)
        .map((line: string) => JSON.parse(line)).filter((event) => event.event === 'start');
      return Object.fromEntries(['clone', 'fetch', 'ls-remote'].map((command) => [
        command, events.filter((event) => event.argv.includes(command)).length,
      ]));
    };
    const measure = async <T>(operation: string, action: () => Promise<T>) => {
      await writeFile(trace, '');
      const result = await action();
      console.info(`git-operation ${operation} ${JSON.stringify(await counts())}`);
      return result;
    };
    const agents = await measure('session-agent-read-cold', () => loadProjectAgents(repo, {
      forceRefresh: 'tip-proof', rethrowReadErrors: true,
    }));
    expect(agents.defaultAgent).toBe('worker');
    expect((await measure('session-agent-read-warm', () => loadProjectAgents(repo, {
      forceRefresh: 'tip-proof', rethrowReadErrors: true,
    }))).defaultAgent).toBe('worker');
    // Expire the replica's proof as an upstream notification does. No content
    // moved: a refresh must still return exactly the same project config.
    invalidateProjectMirror(projectId);
    const summary = await measure('project-refresh-expired', async () => {
      const files = await listRepoFiles(repo, 'main');
      return loadRepoConfigSummary(repo, files);
    });
    expect(summary.agents.map((agent) => agent.name)).toContain('worker');
    const release = await measure('release-build-warm-mirror', () => buildConfigRelease(repo, first, 'project', {
      store: new MemoryConfigArchiveStore(), noCache: true,
    }));
    expect(release.source_commit).toBe(first);
    expect(release.reason).toBeNull();
    const rebuilt = await measure('release-rebuild-unchanged', () => buildConfigRelease(repo, first, 'project', {
      store: new MemoryConfigArchiveStore(), noCache: true,
    }));
    expect(rebuilt.release_id).toBe(release.release_id);
    await writeFile(trace, '');
    expect(await sharedBaseTip(repo, 'main')).toBe(first);
    // A new interval must ask upstream, but unchanged content needs no fetch.
    await expireBaseTips(projectId);
    expect(await sharedBaseTip(repo, 'main')).toBe(first);
    const commands = (await readFile(trace, 'utf8')).split('\n').filter(Boolean)
      .map((line) => JSON.parse(line)).filter((event) => event.event === 'start')
      .map((event) => event.argv.slice(1));
    const downloads = commands.filter((args) => args[0] === 'fetch' || args[0] === 'clone');
    expect(downloads).toEqual([]);
    expect(commands.filter((args) => args[0] === 'ls-remote')).toHaveLength(2);

    await git('-C', work, '-c', 'user.name=Fixture', '-c', 'user.email=agent@kortix.ai', 'commit', '--allow-empty', '-m', 'moved');
    await git('-C', work, 'push', remote, 'main');
    const second = (await git('-C', work, 'rev-parse', 'HEAD')).stdout.trim();
    await expireBaseTips(projectId);
    expect(await sharedBaseTip(repo, 'refs/heads/main')).toBe(second);
    await expect(sharedBaseTip(repo, 'missing')).rejects.toThrow();
    await expect(sharedBaseTip(repo, '--upload-pack=unsafe')).rejects.toThrow();
  } finally {
    if (previousTrace === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = previousTrace;
    if (previousCache === undefined) delete process.env.KORTIX_GIT_CACHE_DIR;
    else process.env.KORTIX_GIT_CACHE_DIR = previousCache;
    await rm(root, { recursive: true, force: true });
  }
});
