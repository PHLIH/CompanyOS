/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from a local bare repository): with the flag `config_volume` off, or on
 * with no volume head, the routes whose config reads moved onto the config
 * source in Config Volume Plan P3.7 read git, as before. Flag on and a head:
 * `integration-config-volume-readers.test.ts`.
 *
 * The fixtures are `helpers/config-volume-readers.ts`: each workspace's git
 * and config volume hold different config, so every answer names its store.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

const { READER_ROUTES, answer, readerFixtures } = await import('./helpers/config-volume-readers');
const { fakePlatinum } = await import('./helpers/fake-config-volume');

const fake = fakePlatinum();
const fx = readerFixtures(fake, 'kortix-cv-readers-git-');

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-volume-readers-git');
  fx.install();
});
afterAll(() => fx.remove());

describe('flag off with a volume head, and flag on with none: git', () => {
  for (const [name, path] of READER_ROUTES) {
    test(name, async () => {
      for (const mode of ['off', 'nohead'] as const) {
        const w = await fx.workspace(mode);
        const got = await fx.request(w, 'GET', path(w));
        expect({ mode, ...answer(got) }).toEqual({ mode, status: 200, side: 'gitside' });
        expect(got.git).toBeGreaterThan(0);
      }
    });
  }
});
