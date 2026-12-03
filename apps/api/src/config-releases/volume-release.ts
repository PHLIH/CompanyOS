/**
 * The release tree of one config volume version (Config Volume Plan P3.6).
 *
 * A workspace served from its config volume gets releases built from one
 * volume version, never from git. Everything here reads that version of the
 * project's own volume (`readConfigTree` and `readConfigFileBytes` with `at`,
 * the calls under the config seam's `readTree` and `readFileBytes`), never
 * the head, and never the text read: it replaces bytes that are not UTF-8, so
 * a binary file would get a wrong blob id.
 *
 * The ids of a volume release:
 * - A file's blob id is its SHA-256 git blob id (`sha256("blob <n>\0" + bytes)`,
 *   64 hex). kortixd verifies a file by the hash its id length names.
 * - `config_tree_id` is {@link volumeTreeId}: SHA-256 over the sorted file
 *   list. It is the archive's store key. Git's trees are 40 hex, so a volume
 *   archive never shares a key with a git archive (their tar bytes differ).
 * - `release_id` is {@link volumeReleaseId}: it names the version, so every
 *   new version is a new release, also when its bytes equal the previous one.
 * - `source_version` is the version id. `source_commit` is the version id
 *   inside the API (the ledger and `config_release_heads` store it, and a
 *   rebuild reads it back), and {@link volumeSourceCommit} on the wire.
 *
 * Left out, as git's release leaves them out: the leftover OpenCode config
 * files. A known difference: `.gitattributes` is not a config path, so the
 * volume holds none and no file is `export-ignore`d.
 *
 * Bounds: at most {@link MAX_CONFIG_TAR_BYTES} of files per version (from the
 * listing's sizes, before any content read) and 8 content reads at a time.
 * The archive is over the cap past {@link MAX_CONFIG_ARCHIVE_BYTES}: no
 * release, {@link VolumeReleaseTooLargeError}. A volume release has no other
 * source (no project snapshot, no git), so it never ships without its archive.
 * At most {@link MAX_VOLUME_BUILDS} reads of a version and archive builds run
 * at once in one process, one per project ({@link withVolumeBuildSlot}); past
 * its wait bounds a build fails with `TreeJobBusyError`, as a git build does
 * when the tree threads are busy. The gzip runs on the libuv thread pool.
 */
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { featureFlagDef, resolveFeatureFlag } from '../feature-flags/registry';
import { projectFeatureFlagEnabled } from '../feature-flags/for-project';
import { logger } from '../lib/logger';
import {
  ConfigVersionInvalidError,
  findConfigVolume,
  readConfigFileBytes,
  readConfigHead,
  readConfigTree,
  type ConfigStoreProject,
} from '../projects/surface';
import { mapWithConcurrency } from '../shared/map-with-concurrency';
import { TreeJobBusyError } from './tree-jobs';
import {
  LEFTOVER_OPENCODE_CONFIGS,
  MAX_CONFIG_ARCHIVE_BYTES,
  MAX_CONFIG_TAR_BYTES,
  type ConfigReleaseFile,
  type ListBudget,
  type ReleaseTreeView,
} from './release-tree';

/**
 * The config volume head a release of `project` is built from, or null when
 * the workspace is not served from its volume: the selector's rule
 * (`config-source/index.ts`), the flag `config_volume` on AND a volume head.
 * A branch name never selects anything else (P3.4 rule 4: until P4 nobody
 * writes git for such a workspace). The flag costs no query for a project
 * that carries `metadata`; the head costs one query, only with the flag on.
 */
export async function servedVolumeHead(project: { projectId: string; metadata?: unknown }): Promise<string | null> {
  let on: boolean;
  if ('metadata' in project) on = resolveFeatureFlag(project.metadata as Parameters<typeof resolveFeatureFlag>[0], 'config_volume');
  else on = featureFlagDef('config_volume').available() && (await projectFeatureFlagEnabled(project.projectId, 'config_volume'));
  return on ? readConfigHead(project.projectId) : null;
}

/** Content reads of one version at a time. */
export const VOLUME_READ_CONCURRENCY = 8;

/**
 * The bounds of volume builds in one process: the git build's tree-thread
 * rules (`tree-jobs.ts`), because a build holds the same kind of load: up to
 * {@link MAX_CONFIG_TAR_BYTES} of files and their archive in memory, and a
 * gzip on the thread pool.
 * - `builds`: at most 2 at once (git runs 2 tree threads).
 * - One build per project runs at a time, and a free slot goes to the waiting
 *   project served least recently: one project cannot hold every slot.
 * - A build waits at most `maxWaitMillis`; at most `maxWaitingPerProject`
 *   builds of one project and `maxWaiting` in all wait. Past any of them:
 *   `TreeJobBusyError`, and nothing is cached.
 */
export const MAX_VOLUME_BUILDS = 2;
const VOLUME_BUILD_DEFAULTS = { builds: MAX_VOLUME_BUILDS, maxWaitMillis: 30_000, maxWaitingPerProject: 8, maxWaiting: 64 };
/** Projects whose last service the fair share remembers. A forgotten one counts as never served. */
const MAX_SERVED_VOLUME_PROJECTS = 1_000;
let volumeBuildBounds = { ...VOLUME_BUILD_DEFAULTS };
// replica-local: the projects with a volume build running in THIS process; the bound is per process.
const runningVolumeProjects = new Set<string>();
// replica-local: when each project's last volume build started here, for the fair share.
const servedVolumeProjects = new Map<string, number>();
let lastVolumeServed = 0;
// replica-local: the builds waiting for a slot in THIS process.
const waitingVolumeBuilds: Array<{ projectId: string; start: () => void }> = [];

/** For tests: other bounds (omitted fields keep the defaults), or the defaults. */
export function __setVolumeBuildBoundsForTests(bounds?: Partial<typeof VOLUME_BUILD_DEFAULTS>): void {
  volumeBuildBounds = { ...VOLUME_BUILD_DEFAULTS, ...bounds };
}

function startVolumeBuild(projectId: string): void {
  runningVolumeProjects.add(projectId);
  servedVolumeProjects.delete(projectId);
  servedVolumeProjects.set(projectId, (lastVolumeServed += 1));
  if (servedVolumeProjects.size > MAX_SERVED_VOLUME_PROJECTS) servedVolumeProjects.delete(servedVolumeProjects.keys().next().value!);
}

/** Start waiting builds while a slot is free: of a project with none running, the one served least recently; first come first within it. */
function pumpVolumeBuilds(): void {
  while (runningVolumeProjects.size < volumeBuildBounds.builds) {
    let best = -1;
    let bestServed = Infinity;
    for (let at = 0; at < waitingVolumeBuilds.length; at += 1) {
      const { projectId } = waitingVolumeBuilds[at]!;
      if (runningVolumeProjects.has(projectId)) continue;
      const served = servedVolumeProjects.get(projectId) ?? -1;
      if (served < bestServed) {
        best = at;
        bestServed = served;
      }
    }
    if (best < 0) return;
    const [job] = waitingVolumeBuilds.splice(best, 1);
    startVolumeBuild(job!.projectId);
    job!.start();
  }
}

/** Run `work` (a read of a version, an archive build) in one of the process's volume build slots. */
export async function withVolumeBuildSlot<T>(projectId: string, work: () => Promise<T>): Promise<T> {
  if (!runningVolumeProjects.has(projectId) && runningVolumeProjects.size < volumeBuildBounds.builds) {
    startVolumeBuild(projectId);
  } else {
    const ofProject = waitingVolumeBuilds.filter((job) => job.projectId === projectId).length;
    if (ofProject >= volumeBuildBounds.maxWaitingPerProject || waitingVolumeBuilds.length >= volumeBuildBounds.maxWaiting) {
      throw new TreeJobBusyError(projectId);
    }
    await new Promise<void>((resolve, reject) => {
      const job = { projectId, start: () => {} };
      const timer = setTimeout(() => {
        const at = waitingVolumeBuilds.indexOf(job);
        if (at >= 0) waitingVolumeBuilds.splice(at, 1);
        reject(new TreeJobBusyError(projectId));
      }, volumeBuildBounds.maxWaitMillis);
      job.start = () => {
        clearTimeout(timer);
        resolve();
      };
      waitingVolumeBuilds.push(job);
    });
  }
  try {
    return await work();
  } finally {
    runningVolumeProjects.delete(projectId);
    pumpVolumeBuilds();
  }
}

/** The files of a volume version, or one release's archive, exceed a cap. The release is not built. */
export class VolumeReleaseTooLargeError extends Error {
  constructor(
    readonly version: string,
    readonly limit: number,
    readonly actualBytes: number,
    what: 'files' | 'archive',
  ) {
    super(`The ${what} of config volume version ${version} take ${actualBytes} bytes, over the ${limit}-byte config archive limit`);
    this.name = 'VolumeReleaseTooLargeError';
  }
}

const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');

/**
 * `source_commit` on the wire for a volume release. Not a git object; plan
 * task P3.9 removes it. kortixd of today requires a hex object id there and
 * uses it only for its git fallback and its logs.
 */
export function volumeSourceCommit(version: string): string {
  return sha256(`config-volume-version:${version}`);
}

/** The release id of a volume release: `sha256(tree + ":" + etag + ":" + version)`, hex. */
export function volumeReleaseId(configTreeId: string, compiledGovernanceEtag: string | null, version: string): string {
  return sha256(`${configTreeId}:${compiledGovernanceEtag ?? ''}:${version}`);
}

/** A file's SHA-256 git blob id. */
export function volumeBlobId(bytes: Uint8Array): string {
  return createHash('sha256').update(`blob ${bytes.byteLength}\0`).update(bytes).digest('hex');
}

/** SHA-256 over the file list sorted by path, one record `mode SP blob TAB path NUL` per file. */
export function volumeTreeId(files: readonly ConfigReleaseFile[]): string {
  const hash = createHash('sha256');
  for (const [path, mode, blob] of [...files].sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)))) {
    hash.update(`${mode} ${blob}\t${path}\0`);
  }
  return hash.digest('hex');
}

/** One version's files, by path in byte order, with their bytes. */
export interface VolumeTree {
  version: string;
  files: Map<string, { file: ConfigReleaseFile; bytes: Buffer }>;
}

const MAX_MEMO_TREES = 8;
/** A tree that retains more than this is read again on its next build rather than kept. */
const MAX_MEMO_TREE_BYTES = 16 * 1024 * 1024;
let memoTreeBudget = MAX_MEMO_TREE_BYTES;
/**
 * What one file retains past its content: the map entry, the path, the blob
 * id, the tuple and the Buffer (measured: about 455 bytes for a one-byte file
 * in Bun 1.4.3), charged at about twice that. With it the budget also caps
 * the files of a kept tree at 16,384, and 8 kept trees at 128 MiB in all.
 */
const MEMO_FILE_CHARGE = 1024;

/** The bytes `tree` keeps in memory: its contents plus {@link MEMO_FILE_CHARGE} per file. */
function volumeTreeMemoCharge(tree: VolumeTree): number {
  let charge = 0;
  for (const { bytes } of tree.files.values()) charge += bytes.length + MEMO_FILE_CHARGE;
  return charge;
}

/** For tests: another memo budget, or the default. */
export function __setVolumeTreeMemoBudgetForTests(bytes?: number): void {
  memoTreeBudget = bytes ?? MAX_MEMO_TREE_BYTES;
}
// replica-local: the trees of the last versions this process read; a version never changes, so a miss only reads it again.
const trees = new Map<string, Promise<VolumeTree>>();

/** For tests: forget every tree this process read. */
export function __clearVolumeTreesForTests(): void {
  trees.clear();
}

/** Read every file of `version` (exact bytes and mode) from the project's config volume. */
async function readTree(project: ConfigStoreProject, version: string): Promise<VolumeTree> {
  // One row read; then the listing and every file at `version` of THIS project's volume.
  const cv = await findConfigVolume(project.projectId);
  if (!cv) throw new ConfigVersionInvalidError(version, 'this workspace has no config volume');
  const leftover = new Set(LEFTOVER_OPENCODE_CONFIGS);
  const entries = (await readConfigTree(cv, { at: version })).filter((entry) => !leftover.has(entry.path));
  const listed = entries.reduce((sum, entry) => sum + (entry.size ?? 0), 0);
  if (listed > MAX_CONFIG_TAR_BYTES) throw new VolumeReleaseTooLargeError(version, MAX_CONFIG_TAR_BYTES, listed, 'files');
  const read = await mapWithConcurrency(entries, VOLUME_READ_CONCURRENCY, async (entry) => {
    const bytes = Buffer.from(await readConfigFileBytes(cv, entry.path, { at: version }));
    const mode = entry.mode !== undefined && (entry.mode & 0o111) !== 0 ? '100755' : '100644';
    return { file: [entry.path, mode, volumeBlobId(bytes)] as ConfigReleaseFile, bytes };
  });
  const files = new Map<string, { file: ConfigReleaseFile; bytes: Buffer }>();
  for (const item of read.sort((a, b) => Buffer.compare(Buffer.from(a.file[0]), Buffer.from(b.file[0])))) files.set(item.file[0], item);
  return { version, files };
}

/**
 * The tree of `version` in the project's config volume. Throws
 * `ConfigVersionInvalidError` for a version this workspace's volume does not
 * hold (also another workspace's), and {@link VolumeReleaseTooLargeError}.
 */
export function readVolumeTree(project: ConfigStoreProject, version: string): Promise<VolumeTree> {
  const key = `${project.projectId}\0${version}`;
  const known = trees.get(key);
  if (known) return known;
  const pending = readTree(project, version).then(
    (tree) => {
      if (volumeTreeMemoCharge(tree) > memoTreeBudget) trees.delete(key);
      return tree;
    },
    (error: unknown) => {
      trees.delete(key);
      throw error;
    },
  );
  trees.set(key, pending);
  while (trees.size > MAX_MEMO_TREES) trees.delete(trees.keys().next().value!);
  return pending;
}

/** The tree as a one-agent file list reads it (`agentReleaseFilesFrom`): no git. */
export function volumeTreeView(tree: VolumeTree): ReleaseTreeView {
  const byBlob = new Map<string, Buffer>();
  for (const { file, bytes } of tree.files.values()) byBlob.set(file[2], bytes);
  return {
    files: async () => new Map([...tree.files].map(([path, { file }]) => [path, file])),
    read: async (blobs: readonly string[], maxBlobBytes: number, budget: ListBudget) => {
      const out = new Map<string, Buffer>();
      for (const blob of new Set(blobs)) {
        const bytes = byBlob.get(blob);
        if (!bytes || bytes.length > maxBlobBytes) continue;
        budget.spend('readBytes', bytes.length);
        out.set(blob, bytes);
      }
      return out;
    },
  };
}

// ── The archive ────────────────────────────────────────────────────────────

const BLOCK = 512;
const ENCODER = new TextEncoder();

/** `value` as a NUL-terminated octal field of `width` bytes. */
function octal(header: Buffer, offset: number, width: number, value: number): void {
  header.write(`${value.toString(8).padStart(width - 1, '0')}\0`, offset, width, 'ascii');
}

/** One ustar header: a regular file (`0`) or a pax extended header (`x`). */
function ustarHeader(name: string, mode: number, size: number, type: '0' | 'x'): Buffer {
  const header = Buffer.alloc(BLOCK);
  header.write(name, 0, 100, 'utf8');
  octal(header, 100, 8, mode);
  octal(header, 108, 8, 0);
  octal(header, 116, 8, 0);
  octal(header, 124, 12, size);
  octal(header, 136, 12, 0);
  header.write('        ', 148, 8, 'ascii');
  header.write(type, 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return header;
}

/** A pax record `<length> path=<path>\n`, where `<length>` counts the whole record. */
function paxPathRecord(path: string): Buffer {
  const body = `path=${path}\n`;
  const bodyBytes = ENCODER.encode(body).length;
  let length = bodyBytes + 2;
  while (String(length).length + 1 + bodyBytes !== length) length = String(length).length + 1 + bodyBytes;
  return Buffer.from(`${length} ${body}`, 'utf8');
}

const pad = (size: number) => Buffer.alloc((BLOCK - (size % BLOCK)) % BLOCK);
/** zlib's gzip on the libuv thread pool: the same bytes as `gzipSync` with the same options. */
const gzipAsync = promisify(gzip);

/**
 * The release archive of `files`: a `tar.gz` that kortixd reads like a
 * `git archive` (regular files with their mode, paths at the repository
 * root). Deterministic: entries in path byte order, uid, gid and mtime 0, no
 * owner names, gzip with mtime 0 and the OS byte fixed, so one file list
 * gives the same bytes on every replica. A path over 100 bytes or not ASCII
 * rides in a pax `path` record. Throws {@link VolumeReleaseTooLargeError}
 * past `limit` compressed or {@link MAX_CONFIG_TAR_BYTES} uncompressed.
 */
export async function buildVolumeArchive(
  version: string,
  files: ReadonlyArray<{ file: ConfigReleaseFile; bytes: Buffer }>,
  limit = MAX_CONFIG_ARCHIVE_BYTES,
): Promise<Buffer> {
  const parts: Buffer[] = [];
  let tarBytes = 0;
  const push = (part: Buffer) => {
    parts.push(part);
    tarBytes += part.length;
    if (tarBytes > MAX_CONFIG_TAR_BYTES) throw new VolumeReleaseTooLargeError(version, MAX_CONFIG_TAR_BYTES, tarBytes, 'archive');
  };
  const sorted = [...files].sort((a, b) => Buffer.compare(Buffer.from(a.file[0]), Buffer.from(b.file[0])));
  for (const { file, bytes } of sorted) {
    const [path, mode] = file;
    const plain = /^[\x20-\x7e]*$/.test(path) && Buffer.byteLength(path) <= 100;
    if (!plain) {
      const record = paxPathRecord(path);
      push(ustarHeader('PaxHeader', 0o644, record.length, 'x'));
      push(record);
      push(pad(record.length));
    }
    push(ustarHeader(plain ? path : path.replace(/[^\x20-\x7e]/g, '_').slice(0, 100), mode === '100755' ? 0o755 : 0o644, bytes.length, '0'));
    push(bytes);
    push(pad(bytes.length));
  }
  push(Buffer.alloc(BLOCK * 2));
  const gz = await gzipAsync(Buffer.concat(parts), { level: 6 });
  // The gzip header's OS byte depends on the platform zlib was built for: fix it to "unknown".
  gz[9] = 0xff;
  if (gz.length > limit) {
    logger.warn('[config-releases] a config volume release is over the archive limit', { version, bytes: gz.length, limit });
    throw new VolumeReleaseTooLargeError(version, limit, gz.length, 'archive');
  }
  return gz;
}
