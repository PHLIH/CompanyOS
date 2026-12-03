/**
 * A fake Platinum for the config volume's read routes, served at `fetch`:
 * files per version (`GET …/files/content?path&at`) and listings
 * (`GET …/files?path&recursive&at`). For database integration tests of the
 * compiled config cache: no network, no key, no real sleep.
 *
 * Answers as Platinum does: `404 volume_not_found`, `404 commit_not_found`,
 * `404 path_not_found` (a missing file, or a listing of a missing folder),
 * `409 not_a_directory` (a listing of a file), `400 bad_request` (its path
 * rule: a NUL byte, a path over 4,096 bytes, a name over 255 bytes).
 * `inject` answers a matching call instead (a fault); `gate` holds every call
 * until the test releases it.
 */
import { config } from '../../config';

const PT = 'https://api.platinum.test';

export interface FakePlatinum {
  /** Volume id → version id → path (no leading `/`) → content. */
  volumes: Map<string, Map<string, Map<string, string | Uint8Array>>>;
  /** Every call, as `<route> <path>` (`content /kortix.yaml`, `list /`). */
  calls: string[];
  /** Answer the first call that matches, `times` times, with `status` and `code`. */
  inject(match: RegExp, status: number, code: string, times?: number): void;
  /** Drop every injected fault. */
  clearFaults(): void;
  /** Hold every call until `release()`; `pending()` counts the held ones. */
  gate(): { pending: () => number; release: () => void };
  install(): void;
  uninstall(): void;
}

export function fakePlatinum(): FakePlatinum {
  const volumes = new Map<string, Map<string, Map<string, string | Uint8Array>>>();
  const calls: string[] = [];
  let faults: Array<{ match: RegExp; status: number; code: string; times: number }> = [];
  let held: Array<() => void> | null = null;
  const realFetch = globalThis.fetch;
  const original = { PLATINUM_API_URL: config.PLATINUM_API_URL, PLATINUM_API_KEY: config.PLATINUM_API_KEY };
  const refuse = (status: number, code: string) => Response.json({ error: code, code }, { status });
  const size = (body: string | Uint8Array) => (typeof body === 'string' ? Buffer.byteLength(body) : body.byteLength);

  async function handle(url: URL, method: string): Promise<Response> {
    const [, , , volumeId, ...rest] = url.pathname.split('/').map(decodeURIComponent); // /v1/volumes/<id>/…
    const route = rest.join('/') === 'files/content' ? 'content' : rest.join('/') === 'files' ? 'list' : 'other';
    const path = url.searchParams.get('path') ?? '/';
    const call = `${route} ${path}`;
    calls.push(call);
    if (held) await new Promise<void>((resolve) => held!.push(resolve));
    const fault = faults.find((f) => f.times > 0 && f.match.test(call));
    if (fault) {
      fault.times--;
      return refuse(fault.status, fault.code);
    }
    const versions = volumes.get(volumeId ?? '');
    if (!versions) return refuse(404, 'volume_not_found');
    const files = versions.get(url.searchParams.get('at') ?? '');
    if (!files) return refuse(404, 'commit_not_found');
    if (method !== 'GET') return refuse(400, 'unhandled');
    if (path.includes('\0') || Buffer.byteLength(path) > 4096 || path.split('/').some((name) => Buffer.byteLength(name) > 255)) return refuse(400, 'bad_request');
    if (route === 'content') {
      const body = files.get(path.replace(/^\//, ''));
      return body === undefined ? refuse(404, 'path_not_found') : new Response(body as BodyInit);
    }
    if (route === 'list') {
      const folder = path.replace(/^\/+|\/+$/g, '');
      if (files.has(folder)) return refuse(409, 'not_a_directory');
      const under = folder ? `${folder}/` : '';
      const recursive = url.searchParams.get('recursive') === 'true';
      const inside = [...files].filter(([p]) => p.startsWith(under));
      if (folder && inside.length === 0) return refuse(404, 'path_not_found');
      const entries = inside
        .filter(([p]) => recursive || !p.slice(under.length).includes('/'))
        .map(([p, body]) => ({ path: `/${p}`, type: 'file', size: size(body), mtime: 0 }));
      return Response.json({ entries, next_cursor: null });
    }
    return refuse(400, 'unhandled');
  }

  return {
    volumes,
    calls,
    inject(match, status, code, times = 1) {
      faults.push({ match, status, code, times });
    },
    clearFaults() {
      faults = [];
    },
    gate() {
      held = [];
      const queue = held;
      return {
        pending: () => queue.length,
        release: () => {
          held = null;
          for (const go of queue.splice(0)) go();
        },
      };
    },
    install() {
      config.PLATINUM_API_URL = PT;
      config.PLATINUM_API_KEY = 'pt_synthetic_config_compiled';
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        if (url.origin !== PT) return realFetch(input, init);
        return handle(url, (init?.method ?? 'GET').toUpperCase());
      }) as typeof fetch;
    },
    uninstall() {
      globalThis.fetch = realFetch;
      config.PLATINUM_API_URL = original.PLATINUM_API_URL;
      config.PLATINUM_API_KEY = original.PLATINUM_API_KEY;
      faults = [];
    },
  };
}

/**
 * A synthetic workspace whose config volume holds `versions` (version id →
 * path → content) in `fake`; its head is the last version.
 */
export async function workspaceWithVolume(
  fake: FakePlatinum,
  label: string,
  versions: Record<string, Record<string, string | Uint8Array>>,
) {
  const { seedProject } = await import('./integration-fixtures');
  const { insertConfigVolumeRow } = await import('../../projects/config-volume/rows');
  const { findConfigVolume } = await import('../../projects/config-volume');
  const p = await seedProject(label);
  const volumeId = `vol_${label.replace(/[^a-z0-9]/g, '')}`;
  fake.volumes.set(volumeId, new Map(Object.entries(versions).map(([id, files]) => [id, new Map(Object.entries(files))])));
  await insertConfigVolumeRow({ projectId: p.project_id, volumeId, headVersionId: Object.keys(versions).at(-1) ?? null, region: null });
  const cv = (await findConfigVolume(p.project_id))!;
  return { projectId: p.project_id, cv };
}
