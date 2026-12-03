/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from a local bare repository): with the flag `config_volume` on and a
 * volume head, the routes whose config reads moved onto the config source in
 * Config Volume Plan P3.7 read the config volume, and the API starts no git
 * process (`KORTIX_GIT_TRACE`). Flag off and no head:
 * `integration-config-volume-readers-git.test.ts`.
 *
 * The fixtures are `helpers/config-volume-readers.ts`: each workspace's git
 * and config volume hold different config, so every answer names its store.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

const { READER_ROUTES, V1, answer, files, readerFixtures, sideOf } = await import('./helpers/config-volume-readers');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { buildConfigSummary, readConfigSummary } = await import('../projects/config-summary/service');

const fake = fakePlatinum();
const fx = readerFixtures(fake, 'kortix-cv-readers-');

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
