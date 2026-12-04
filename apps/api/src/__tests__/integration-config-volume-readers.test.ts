/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from a local bare repository): with the flag `config_volume` on and a
 * volume head, the routes whose config reads moved onto the config source in
 * Config Volume Plan P3.7 read the config volume, and the API starts no git
 * process (`KORTIX_GIT_TRACE`). Flag off and no head:
 * `integration-config-volume-readers-git.test.ts`. The volume archive's
 * bounds (one per workspace, one per caller, two per process, each until its
 * body is sent) are tested here too.
 *
 * The fixtures are `helpers/config-volume-readers.ts`: each workspace's git
 * and config volume hold different config, so every answer names its store.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

const { READER_ROUTES, V1, answer, files, readerFixtures, sideOf } = await import('./helpers/config-volume-readers');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { buildConfigSummary, readConfigSummary } = await import('../projects/config-summary/service');
const { VOLUME_ARCHIVE_MAX_BUILDS, __setArchiveDeadlineForTests } = await import('../projects/lib/config-volume-files');

const fake = fakePlatinum();
const fx = readerFixtures(fake, 'kortix-cv-readers-');

/** Yields an immediate at a time (no clock) until the gate holds `n` Platinum calls, or a request answered without waiting. */
async function untilHeld(gate: { pending: () => number }, n: number, requests: Array<Promise<unknown>>): Promise<void> {
  let answered = false;
  const done = () => {
    answered = true;
  };
  for (const request of requests) void request.then(done, done);
  while (gate.pending() < n && !answered) await new Promise((resolve) => setImmediate(resolve));
  expect(gate.pending()).toBe(n);
}

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-volume-readers');
  fx.install();
});
afterAll(() => fx.remove());

describe('flag on and a volume head: the volume, and no git process', () => {
  for (const [name, path] of READER_ROUTES) {
    test(name, async () => {
      const w = await fx.workspace('on');
      const got = await fx.request(w, 'GET', path(w));
      expect(answer(got)).toEqual({ status: 200, side: 'volside' });
      expect(got.platinum).toBeGreaterThan(0);
      expect(fx.gitCalls()).toBe(0);
    });
  }

  test('GET /files/archive: a zip of the folder on the volume, with names relative to it', async () => {
    const w = await fx.workspace('on');
    const got = await fx.request(w, 'GET', `/v1/projects/${w.projectId}/files/archive?path=skills`);
    expect(got.status).toBe(200);
    expect(got.headers.get('Content-Type')).toBe('application/zip');
    expect(fx.unzipped(got.bytes)).toEqual({ 'volside-skill/SKILL.md': files('volside')['skills/volside-skill/SKILL.md']! });
    expect(fx.gitCalls()).toBe(0);
    const missing = await fx.request(w, 'GET', `/v1/projects/${w.projectId}/files/archive?path=gitside-only`);
    expect(missing.status).toBe(404);
  });

  test('GET /files/archive: one build per workspace at a time; another caller of it gets 429 with Retry-After and reads nothing, a retry after it 200', async () => {
    const w = await fx.workspace('on');
    const other = await fx.colleague(w);
    const path = `/v1/projects/${w.projectId}/files/archive?path=skills`;
    const gate = fake.gate();
    try {
      const first = fx.request(w, 'GET', path);
      await untilHeld(gate, 1, [first]);
      const second = await fx.request(other, 'GET', path);
      expect(second.status).toBe(429);
      expect(second.headers.get('Retry-After')).toBe('5');
      expect(JSON.parse(second.text).code).toBe('config_archive_busy');
      expect(second.platinum).toBe(0);
      gate.release();
      expect((await first).status).toBe(200);
      expect((await fx.request(other, 'GET', path)).status).toBe(200);
    } finally {
      gate.release();
    }
    expect(fx.gitCalls()).toBe(0);
  });

  test('GET /files/archive: one caller holds one slot; its next archive of another workspace answers 429, another caller still gets 200', async () => {
    const a = await fx.workspace('on');
    const b = await fx.workspace('on', { owner: a.userId });
    const c = await fx.workspace('on');
    const path = (w: typeof a) => `/v1/projects/${w.projectId}/files/archive?path=skills`;
    const held = await fx.open(a, 'GET', path(a));
    expect(held.status).toBe(200);
    try {
      const refused = await fx.request(b, 'GET', path(b));
      expect(refused.status).toBe(429);
      expect(refused.platinum).toBe(0);
      expect((await fx.request(c, 'GET', path(c))).status).toBe(200);
    } finally {
      await held.body!.cancel();
    }
    expect((await fx.request(b, 'GET', path(b))).status).toBe(200);
    expect(fx.gitCalls()).toBe(0);
  });

  test('GET /files/archive: the slot stays taken until the body is sent; a read, a hang-up or the deadline frees it', async () => {
    const w = await fx.workspace('on');
    const path = `/v1/projects/${w.projectId}/files/archive?path=skills`;
    const deadlines: Array<() => void> = [];
    __setArchiveDeadlineForTests((run) => {
      deadlines.push(run);
      return () => {};
    });
    try {
      const unread = await fx.open(w, 'GET', path);
      expect(unread.status).toBe(200);
      expect((await fx.request(w, 'GET', path)).status).toBe(429);
      expect(fx.unzipped(new Uint8Array(await unread.arrayBuffer()))).toEqual({ 'volside-skill/SKILL.md': files('volside')['skills/volside-skill/SKILL.md']! });
      expect((await fx.request(w, 'GET', path)).status).toBe(200);

      const hungUp = await fx.open(w, 'GET', path);
      expect((await fx.request(w, 'GET', path)).status).toBe(429);
      await hungUp.body!.cancel();
      expect((await fx.request(w, 'GET', path)).status).toBe(200);

      const stalled = await fx.open(w, 'GET', path);
      const deadline = deadlines.at(-1)!;
      expect((await fx.request(w, 'GET', path)).status).toBe(429);
      deadline();
      await expect(stalled.arrayBuffer()).rejects.toThrow('The archive took too long to download.');
      expect((await fx.request(w, 'GET', path)).status).toBe(200);
    } finally {
      __setArchiveDeadlineForTests();
    }
    expect(fx.gitCalls()).toBe(0);
  });

  test(`GET /files/archive: at most ${VOLUME_ARCHIVE_MAX_BUILDS} builds at once in one process; past it 429, and after them 200`, async () => {
    const ws: Array<Awaited<ReturnType<typeof fx.workspace>>> = [];
    for (let i = 0; i <= VOLUME_ARCHIVE_MAX_BUILDS; i++) ws.push(await fx.workspace('on'));
    const path = (w: (typeof ws)[number]) => `/v1/projects/${w.projectId}/files/archive?path=skills`;
    const last = ws.pop()!;
    const gate = fake.gate();
    try {
      const running = ws.map((w) => fx.request(w, 'GET', path(w)));
      await untilHeld(gate, VOLUME_ARCHIVE_MAX_BUILDS, running);
      const refused = await fx.request(last, 'GET', path(last));
      expect(refused.status).toBe(429);
      expect(refused.headers.get('Retry-After')).toBe('5');
      expect(refused.platinum).toBe(0);
      gate.release();
      expect((await Promise.all(running)).map((got) => got.status)).toEqual(ws.map(() => 200));
      expect((await fx.request(last, 'GET', path(last))).status).toBe(200);
    } finally {
      gate.release();
    }
    expect(fx.gitCalls()).toBe(0);
  });

  test('the saved summary is built at the volume head, and GET /detail serves it', async () => {
    const w = await fx.workspace('on');
    expect(await buildConfigSummary(await fx.rowOf(w), 'main')).toBe('built');
    expect((await readConfigSummary(w.projectId, 'main'))?.sourceCommit).toBe(V1);
    const got = await fx.request(w, 'GET', `/v1/projects/${w.projectId}/detail`);
    expect(answer(got)).toEqual({ status: 200, side: 'volside' });
    expect(got.headers.get('X-Kortix-Config-Source')).toBe(`snapshot; commit=${V1}`);
    expect(sideOf(JSON.stringify(await readConfigSummary(w.projectId, 'main')))).toBe('volside');
    expect(fx.gitCalls()).toBe(0);
  });
});
