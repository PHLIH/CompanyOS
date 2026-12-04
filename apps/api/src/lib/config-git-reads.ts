/**
 * A per-project count of the git reads the API makes, written to the log as
 * one line per project about once a minute (Config Volume Plan P3.11): the
 * proof that a project served from its config volume makes 0 git reads.
 *
 *   config git reads { project_id, reads, by_op: { fetch: 2, 'ls-tree': 9 }, window_s: 60 }
 *
 * One choke point counts every read: `traceGitCall` (`git-trace.ts`), which
 * every git process the API starts already calls. It knows the subcommand and
 * the directory. A project's store lives at `repoCachePath(project)`, which
 * registers that path here ({@link registerGitStore}), so a call whose
 * directory (or, for a clone, destination argument) is a registered store
 * counts for that project. A call that names no project store is not counted:
 * a scaffold or a public eval repository belongs to no project. A caller that
 * has the project but no store directory (`git ls-remote <url>`) passes
 * `projectId` itself.
 *
 * `op` is the git subcommand, so a line says `fetch` or `ls-tree`, never a
 * path, a ref or a URL: the line carries project ids only. Writes and
 * housekeeping ({@link NOT_READS}) are not reads and are not counted.
 *
 * A read adds to the open window. The window closes, and its lines are
 * written, on the first read after it is 60 s old; a one-shot timer closes it
 * at 60 s when no read follows. No loop runs: the timer exists while a window
 * holds reads. A failure in the counter never fails the read.
 */
import { logger } from './logger';
import { runOutsideRequestContext } from './request-context';

export const CONFIG_GIT_READS_WINDOW_MS = 60_000;

/** Git subcommands that write, or only set up a repository: not reads. */
const NOT_READS = new Set([
  '-',
  '--version',
  'add',
  'branch',
  'checkout',
  'commit',
  'commit-tree',
  'config',
  'gc',
  'hash-object',
  'init',
  'mktree',
  'prune',
  'push',
  'read-tree',
  'remote',
  'repack',
  'symbolic-ref',
  'tag',
  'update-ref',
  'write-tree',
]);

const MAX_STORES = 20_000;
// replica-local: the stores live on this replica's disk.
const storeProjects = new Map<string, string>();

/** Remember that the git store at `path` belongs to `projectId`. */
export function registerGitStore(path: string, projectId: string): void {
  if (storeProjects.get(path) === projectId) return;
  storeProjects.delete(path);
  storeProjects.set(path, projectId);
  if (storeProjects.size > MAX_STORES) storeProjects.delete(storeProjects.keys().next().value!);
}

// replica-local: reads this replica made in the open window, per project and op.
const reads = new Map<string, Map<string, number>>();
let windowStartedAt: number | undefined;
let windowTimer: ReturnType<typeof setTimeout> | undefined;

function storeOwner(cwd: string | undefined, args: readonly string[] | undefined): string | undefined {
  const direct = cwd === undefined ? undefined : storeProjects.get(cwd);
  if (direct !== undefined || !args) return direct;
  // A clone names its store as an argument and has no directory.
  for (const arg of args) {
    const projectId = storeProjects.get(arg);
    if (projectId !== undefined) return projectId;
  }
  return undefined;
}

/**
 * Write the open window's lines and start a new window. Called by the timer
 * and by the first read after the window is over.
 */
export function flushConfigGitReads(now = Date.now()): void {
  if (windowTimer !== undefined) clearTimeout(windowTimer);
  windowTimer = undefined;
  const closed = [...reads];
  reads.clear();
  const windowSeconds = Math.max(1, Math.round((now - (windowStartedAt ?? now)) / 1000));
  windowStartedAt = undefined;
  // The logger adds the fields of the request that happens to flush: this line belongs to none.
  runOutsideRequestContext(() => {
    for (const [projectId, byOp] of closed) {
      let total = 0;
      for (const count of byOp.values()) total += count;
      logger.info('config git reads', { project_id: projectId, reads: total, by_op: Object.fromEntries(byOp), window_s: windowSeconds });
    }
  });
}

/**
 * Count one git read. `op` is the git subcommand. The project is `projectId`
 * when the caller knows it, else the owner of the store named by `cwd` or
 * `args`. Never throws.
 */
export function recordConfigGitRead(input: { op: string; cwd?: string; args?: readonly string[]; projectId?: string }, now = Date.now()): void {
  try {
    if (NOT_READS.has(input.op)) return;
    const projectId = input.projectId ?? storeOwner(input.cwd, input.args);
    if (projectId === undefined) return;
    if (windowStartedAt !== undefined && now - windowStartedAt >= CONFIG_GIT_READS_WINDOW_MS) flushConfigGitReads(now);
    if (windowStartedAt === undefined) {
      windowStartedAt = now;
      windowTimer = setTimeout(() => {
        try {
          flushConfigGitReads();
        } catch {
          // A log that cannot be written changes nothing.
        }
      }, CONFIG_GIT_READS_WINDOW_MS);
      windowTimer.unref?.();
    }
    const byOp = reads.get(projectId) ?? new Map<string, number>();
    byOp.set(input.op, (byOp.get(input.op) ?? 0) + 1);
    reads.set(projectId, byOp);
  } catch {
    // A counter that fails changes nothing for the caller.
  }
}

/** For tests: drop the open window and every registered store, with no log line. */
export function resetConfigGitReads(): void {
  if (windowTimer !== undefined) clearTimeout(windowTimer);
  windowTimer = undefined;
  reads.clear();
  storeProjects.clear();
  windowStartedAt = undefined;
}
