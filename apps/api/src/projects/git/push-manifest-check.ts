// The push gate's manifest check: does a push to the default branch land a
// kortix.yaml that is not YAML? Such a file turns the project to its last good
// version (`readManifest`), so the git proxy refuses it before it lands.
//
// The pack is indexed into a temporary bare repository whose
// `objects/info/alternates` names the project's mirror, then the new file is
// read from it. The pushed objects never enter the mirror. Every case the check cannot decide answers "no error": a push is never
// refused because the check failed.

import { isManifestSyntaxError, manifestCandidatePaths, parseManifestText, YAML_TEXT_MAX_CHARS, yamlTextTooLargeMessage } from '@kortix/manifest-schema';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { logger } from '../../lib/logger';
import { ensureCommitTrees, ensureStoreObjects, lsTreeBlobs, refreshMirror } from './mirror';
import { missingObjectIdsFromGitError } from './object-store';
import { refDeltaBases } from './pack-ref-deltas';
import type { GitBackedProject } from './types';
import { traceGitCall } from '../../lib/git-trace';

/** A push larger than this is not checked: it is forwarded as it is. */
export const MAX_CHECKED_PUSH_BYTES = 32 * 1024 * 1024;
/**
 * The whole check, indexing included: 15 s. Past it the check answers that it
 * cannot decide, and the git children it still runs are killed.
 */
const CHECK_TIMEOUT_MS = 15_000;
/** Rounds of fetching the bases a thin pack needs. */
const MAX_BASE_FETCH_ROUNDS = 3;
/**
 * The most bytes one git child of the check may write, stdout and stderr
 * together: 10 MiB, the API's default git read buffer (`runGitBuffer`). Past
 * it the child is killed and its read cannot decide.
 */
export const MAX_GIT_OUTPUT_BYTES = 10 * 1024 * 1024;
/**
 * A manifest larger than this holds more than `YAML_TEXT_MAX_CHARS`
 * characters (one takes at most 4 bytes), so the parser refuses it. The check
 * refuses it from its size and never reads it.
 */
export const MAX_MANIFEST_BYTES = 4 * YAML_TEXT_MAX_CHARS;

interface PushedManifestError {
  path: string;
  message: string;
  line?: number;
  column?: number;
}

const ZERO_SHA = /^0+$/;

function runGitWithInput(
  args: string[],
  cwd: string,
  input: Uint8Array | null,
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve({ stdout: '', stderr: 'aborted', exitCode: 1 });
    // The quarantine has no promisor remote: a missing object fails by name, never fetches.
    traceGitCall(args, cwd);
    // An aborted check kills the child (SIGKILL): its answer is no longer read.
    const child = spawn('git', args, { cwd, ...(signal ? { signal, killSignal: 'SIGKILL' as const } : {}) });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let written = 0;
    // A killed child can still write into the quarantine until it exits, and
    // the caller removes the quarantine next: a stopped read answers on `exit`.
    let stopped: string | null = null;
    let exited = false;
    const stop = (reason: string) => {
      if (stopped !== null) return;
      stopped = reason;
      out.length = 0;
      err.length = 0;
      if (exited) resolve({ stdout: '', stderr: reason, exitCode: 1 });
    };
    const keep = (into: Buffer[]) => (chunk: Buffer) => {
      if (stopped !== null) return;
      written += chunk.length;
      if (written <= MAX_GIT_OUTPUT_BYTES) return void into.push(chunk);
      // Past the bound nothing is read: the child is killed, and the read cannot decide.
      logger.warn('[git-proxy] push check: a git read passed the output bound and was stopped', { command: args.slice(0, 2).join(' ') });
      stop('git output passed the bound');
      child.kill('SIGKILL');
    };
    child.stdout.on('data', keep(out));
    child.stderr.on('data', keep(err));
    child.on('error', (error) => {
      // The abort has killed the child: the read answers when it exits.
      if (error.name === 'AbortError') return stop(error.message);
      resolve({ stdout: '', stderr: error.message, exitCode: 1 });
    });
    // `exit`, not `close`: a process the child started can hold its pipes open after it exits.
    child.on('exit', () => {
      exited = true;
      if (stopped !== null) resolve({ stdout: '', stderr: stopped, exitCode: 1 });
    });
    child.on('close', (code) => {
      if (stopped === null) {
        resolve({ stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), exitCode: code ?? 1 });
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? undefined);
  });
}

/**
 * Run a read in the quarantine. An object the mirror's partial store does not
 * hold yet is fetched into the mirror (a real upstream object), then the read
 * runs again.
 */
async function quarantineGit(
  quarantine: Quarantine,
  args: string[],
  input: Uint8Array | null = null,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  for (let round = 0; ; round += 1) {
    const result = await runGitWithInput(args, quarantine.path, input, quarantine.signal);
    if (result.exitCode === 0 || round >= MAX_BASE_FETCH_ROUNDS || quarantine.signal?.aborted) return result;
    const missing = missingObjectIdsFromGitError(result.stderr);
    if (missing.length === 0 || quarantine.signal?.aborted) return result;
    await ensureStoreObjects(quarantine.mirror, missing);
  }
}

/** The blob id of the first manifest candidate in `commit`'s tree, or null. */
async function manifestBlob(
  quarantine: Quarantine,
  commit: string,
  candidates: string[],
): Promise<{ path: string; blob: string } | null | 'unknown'> {
  // `-z` and literal: the workspace's `manifest_path` is read as named, never quoted, never a pathspec.
  const listed = await quarantineGit(quarantine, ['--literal-pathspecs', 'ls-tree', '-z', commit, '--', ...candidates]);
  if (listed.exitCode !== 0) return 'unknown';
  const blobs = new Map(lsTreeBlobs(listed.stdout).map((entry) => [entry.path, entry.revision]));
  const path = candidates.find((candidate) => blobs.has(candidate));
  return path ? { path, blob: blobs.get(path)! } : null;
}

/** A temporary bare repository over the mirror; `signal` aborts the check (its git children are killed). */
type Quarantine = { path: string; mirror: string; signal?: AbortSignal };

/**
 * Index `pack` into a temporary bare repository over the project's mirror,
 * run `read` there, and remove it. `undecided` when an entry of the pack
 * inflates past its declared size (it is never indexed), the pack does not
 * index, or `opts.signal` aborts before `read` runs. A pack does not index
 * when its walk stopped before a delta whose base the mirror lacks
 * (`refDeltaBases`). Without a pack (a push of commits the upstream already
 * holds) the new tip's trees are fetched into the mirror instead.
 */
async function inQuarantine<T>(
  project: GitBackedProject,
  update: { oldSha: string; newSha: string },
  pack: Uint8Array | null,
  undecided: T,
  read: (quarantine: Quarantine) => Promise<T>,
  opts: { signal?: AbortSignal } = {},
): Promise<T> {
  // The thin pack's bases, fetched into the mirror by id below, so the pack indexes.
  const bases = pack ? refDeltaBases(pack) : null;
  if (bases === 'over-cap') {
    logger.warn('[git-proxy] push check skipped: a pack entry inflates past its declared size', { projectId: project.projectId });
    return undecided;
  }
  const aborted = () => opts.signal?.aborted === true;
  const repoPath = await refreshMirror(project);
  if (aborted()) return undecided;
  const path = await mkdtemp(join(tmpdir(), 'kortix-push-check-'));
  const quarantine: Quarantine = { path, mirror: repoPath, ...(opts.signal ? { signal: opts.signal } : {}) };
  try {
    const init = await runGitWithInput(['init', '--bare', '--quiet', path], tmpdir(), null, opts.signal);
    if (init.exitCode !== 0) return undecided;
    await writeFile(join(path, 'objects', 'info', 'alternates'), `${join(repoPath, 'objects')}\n`);
    // A thin pack's deltas name bases the client knew the server has: the old tip's trees and files.
    // Each mirror fetch takes no signal: none starts after the abort.
    if (!ZERO_SHA.test(update.oldSha)) await ensureCommitTrees(repoPath, [update.oldSha]).catch(() => {});
    if (aborted()) return undecided;
    if (!pack) {
      await ensureCommitTrees(repoPath, [update.newSha]).catch(() => {});
      return await read(quarantine);
    }
    if (bases && bases.length > 0) await ensureStoreObjects(repoPath, bases).catch(() => {});
    if (aborted()) return undecided;
    const indexed = await quarantineGit(quarantine, ['index-pack', '--stdin', '--fix-thin'], pack);
    if (indexed.exitCode !== 0) {
      logger.warn('[git-proxy] push check skipped: the pack did not index', {
        projectId: project.projectId,
        stderr: indexed.stderr.slice(0, 300),
      });
      return undecided;
    }
    return await read(quarantine);
  } finally {
    await rm(path, { recursive: true, force: true }).catch(() => {});
  }
}

/** The paths the push changes on the branch: old tip to new tip, or every path of a new branch. Null when git cannot list them. */
async function changedPaths(quarantine: Quarantine, update: { oldSha: string; newSha: string }): Promise<string[] | null> {
  const listed = ZERO_SHA.test(update.oldSha)
    ? await quarantineGit(quarantine, ['ls-tree', '-r', '-z', '--name-only', update.newSha])
    : await quarantineGit(quarantine, ['diff-tree', '-r', '-z', '--no-renames', '--name-only', update.oldSha, update.newSha]);
  return listed.exitCode === 0 ? listed.stdout.split('\0').filter(Boolean) : null;
}

async function check(
  project: GitBackedProject,
  update: { oldSha: string; newSha: string },
  pack: Uint8Array,
  signal: AbortSignal,
): Promise<PushedManifestError | null> {
  const candidates = manifestCandidatePaths(project.manifestPath);
  return inQuarantine(project, update, pack, null, async (quarantine) => {
    const pushed = await manifestBlob(quarantine, update.newSha, candidates);
    if (pushed === null || pushed === 'unknown') return null;
    if (!ZERO_SHA.test(update.oldSha)) {
      const before = await manifestBlob(quarantine, update.oldSha, candidates);
      // The push does not change the file: nothing to check.
      if (before !== 'unknown' && before?.blob === pushed.blob) return null;
    }
    // The size first: a manifest too large to parse is refused unread, with the parser's own error.
    const size = await quarantineGit(quarantine, ['cat-file', '-s', pushed.blob]);
    if (size.exitCode !== 0) return null;
    if (Number(size.stdout.trim()) > MAX_MANIFEST_BYTES) {
      return { path: pushed.path, message: yamlTextTooLargeMessage(YAML_TEXT_MAX_CHARS), line: 1, column: 1 };
    }
    const shown = await quarantineGit(quarantine, ['cat-file', 'blob', pushed.blob]);
    if (shown.exitCode !== 0) return null;
    try {
      parseManifestText(shown.stdout);
      return null;
    } catch (err) {
      if (!isManifestSyntaxError(err)) return null;
      const error: PushedManifestError = { path: pushed.path, message: err.message };
      if (err.line !== undefined) error.line = err.line;
      if (err.column !== undefined) error.column = err.column;
      return error;
    }
  }, { signal });
}

/**
 * The paths a push to a branch changes, read from its pack, or null when the
 * check cannot decide: the pack is not indexed (`inQuarantine`), a git read
 * fails or passes `MAX_GIT_OUTPUT_BYTES`, or `CHECK_TIMEOUT_MS` passes. A new
 * branch lists every path of its tree, so one whose paths take more than
 * `MAX_GIT_OUTPUT_BYTES` (about 100,000 paths of 100 bytes) is null too. A
 * caller that refuses on a path refuses on null too.
 */
export async function pushedChangedPaths(
  project: GitBackedProject,
  update: { oldSha: string; newSha: string },
  pack: Uint8Array | null,
): Promise<string[] | null> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, CHECK_TIMEOUT_MS);
  });
  try {
    return await Promise.race([
      inQuarantine(project, update, pack, null, (quarantine) => changedPaths(quarantine, update), { signal: controller.signal }).catch((error) => {
        logger.warn('[git-proxy] push path check failed', {
          projectId: project.projectId,
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      }),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The syntax error of the manifest a push to the default branch would land,
 * or null: the file parses, the push does not change it, or the check could
 * not decide (it never blocks on its own failure). It cannot decide in the
 * cases `pushedChangedPaths` names, and when a read of the file fails.
 */
export async function pushedManifestSyntaxError(
  project: GitBackedProject,
  update: { oldSha: string; newSha: string },
  pack: Uint8Array,
): Promise<PushedManifestError | null> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      logger.warn('[git-proxy] push manifest check timed out; the push is forwarded', { projectId: project.projectId });
      controller.abort();
      resolve(null);
    }, CHECK_TIMEOUT_MS);
  });
  try {
    return await Promise.race([
      check(project, update, pack, controller.signal).catch((error) => {
        logger.warn('[git-proxy] push manifest check failed; the push is forwarded', {
          projectId: project.projectId,
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      }),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** The one-line reason git prints after `! [remote rejected]`. */
export function pushedManifestRefusal(error: PushedManifestError): string {
  const at = error.line ? `${error.path}:${error.line}${error.column ? `:${error.column}` : ''}` : error.path;
  return `${at} is not valid YAML (${error.message}). Fix it, check with \`kortix validate\`, and push again`;
}
