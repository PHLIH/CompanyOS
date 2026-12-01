// Undo a merged change request: one inverse commit on the base branch (review
// system C2). The commit takes back what `from..to` changed, applied three-way
// on the base tip, so later work on other files stays. It moves the base the
// way a merge does (`moveBaseBranch`): compare-and-set, plain push, no force.

import { validateRef, validateSha } from '../git-ref';
import { resolveBranchTip } from './commits';
import { readManifestFromRepo } from './files';
import { ensureMergeObjects, HeadMovedError, moveBaseBranch, parseMergeTreeConflictPaths } from './merge';
import { hostFromRepoUrl, refreshMirror, runGit, runGitCapture } from './mirror';
import type { GitBackedProject } from './types';

/** Later work on the base changed the same lines: the undo does not apply cleanly. */
export class RevertConflictError extends Error {
  readonly code = 'REVERT_CONFLICT';

  constructor(readonly conflicts: string[]) {
    super('Newer changes edit the same files. Nothing was undone.');
    this.name = 'RevertConflictError';
  }
}

/** Taking the range back leaves the base exactly as it is: there is nothing to undo. */
export class NothingToRevertError extends Error {
  readonly code = 'REVERT_EMPTY';

  constructor() {
    super('The files this change wrote are already back to how they were. Nothing was undone.');
    this.name = 'NothingToRevertError';
  }
}

/** The range is no longer part of the base branch (its history was rewritten). */
export class RangeNotOnBaseError extends Error {
  readonly code = 'REVERT_NOT_ATTRIBUTABLE';

  constructor() {
    super('This change is no longer part of its base branch. Nothing was undone.');
    this.name = 'RangeNotOnBaseError';
  }
}

export interface RevertRangeResult {
  commit_sha: string;
  base_sha_before: string;
  base_sha_after: string;
}

/** `git merge-base --is-ancestor`: exit 0 yes, 1 no, anything else is a failure. */
async function isAncestor(repoPath: string, ancestor: string, descendant: string): Promise<boolean> {
  const result = await runGitCapture(['merge-base', '--is-ancestor', ancestor, descendant], repoPath);
  if (result.exitCode === 0) return true;
  if (result.exitCode === 1) return false;
  throw new Error(`git merge-base --is-ancestor failed (exit ${result.exitCode})`);
}

async function parentsOf(repoPath: string, sha: string): Promise<string[]> {
  const line = (await runGit(['rev-list', '--parents', '-n', '1', sha], repoPath, false)).stdout.trim();
  return line.split(/\s+/).slice(1);
}

/** The first parent of `sha`, or null for a root commit. */
export async function firstParentOf(project: GitBackedProject, sha: string): Promise<string | null> {
  validateSha(sha);
  const repoPath = await refreshMirror(project);
  return (await parentsOf(repoPath, sha))[0] ?? null;
}

/**
 * Do the SHAs a merge recorded bound exactly that change's own commits? True
 * for the two shapes `mergeBranches` lands:
 *  - a fast-forward: the merge commit is the head, and the base before it is
 *    a strict ancestor of the head;
 *  - a merge commit whose parents are exactly [base before, head], and whose
 *    head was not already in the base.
 * A request carried by another one's merge records that merge's SHAs: its
 * head is neither the merge commit nor its second parent, so it is false.
 */
export async function mergeRangeIsAttributable(
  project: GitBackedProject,
  shas: { baseSha: string; mergeSha: string; headSha: string },
): Promise<boolean> {
  const { baseSha, mergeSha, headSha } = shas;
  validateSha(baseSha);
  validateSha(mergeSha);
  validateSha(headSha);
  if (baseSha === mergeSha) return false;
  const repoPath = await refreshMirror(project);
  if (mergeSha === headSha) return isAncestor(repoPath, baseSha, mergeSha);
  const parents = await parentsOf(repoPath, mergeSha);
  if (parents.length !== 2 || parents[0] !== baseSha || parents[1] !== headSha) return false;
  return !(await isAncestor(repoPath, headSha, baseSha));
}

/**
 * Does `from..to` change the workspace manifest (`kortix.yaml`, `kortix.yml`,
 * or anything it `imports:`)? Compared as the platform reads it: the resolved
 * document at each commit.
 */
export async function rangeChangesManifest(project: GitBackedProject, from: string, to: string): Promise<boolean> {
  validateSha(from);
  validateSha(to);
  const { manifestCandidatePaths } = await import('@kortix/manifest-schema');
  const candidates = manifestCandidatePaths(project.manifestPath);
  const read = (ref: string) =>
    readManifestFromRepo(project, candidates, ref, { strictRef: true }).then(
      (found) => (found ? `${found.path}\n${found.content}` : ''),
      // An unreadable manifest counts as changed: the undo is refused, never guessed.
      () => null,
    );
  const [before, after] = await Promise.all([read(from), read(to)]);
  return before === null || after === null || before !== after;
}

/**
 * Add one commit to `baseRef` that takes back what `from..to` changed, and
 * push it. `to` must be in the base's history and `from` an ancestor of `to`.
 * The inverse is a three-way merge with `to` as the merge base, the base tip
 * as ours and `from` as theirs: a fast-forward merge and a merge commit undo
 * the same way, and work the base gained since stays.
 *
 * Throws `RevertConflictError` (with paths), `NothingToRevertError`,
 * `RangeNotOnBaseError`, `HeadMovedError` (the base moved: from
 * `expectedBaseSha`, or during the push), or the push error.
 */
export async function revertRange(
  project: GitBackedProject,
  baseRef: string,
  range: { from: string; to: string },
  options: {
    message: string;
    expectedBaseSha?: string;
    authorName?: string;
    authorEmail?: string;
    /** Runs with the new commit before it is pushed: the caller stores it to recover a lost answer. */
    onCommit?: (commitSha: string) => Promise<void>;
  },
): Promise<RevertRangeResult> {
  validateRef(baseRef);
  validateSha(range.from);
  validateSha(range.to);
  const repoPath = await refreshMirror(project, true);
  const tip = await resolveBranchTip(project, baseRef);
  if (options.expectedBaseSha && options.expectedBaseSha !== tip) {
    throw new HeadMovedError(options.expectedBaseSha, tip);
  }
  if (!(await isAncestor(repoPath, range.to, tip)) || !(await isAncestor(repoPath, range.from, range.to))) {
    throw new RangeNotOnBaseError();
  }

  await ensureMergeObjects(repoPath, range.to, tip, range.from);
  const merged = await runGitCapture(
    ['merge-tree', '--write-tree', '--name-only', `--merge-base=${range.to}`, tip, range.from],
    repoPath,
    project.gitAuthToken,
    undefined,
    hostFromRepoUrl(project.repoUrl),
    project.gitAuthHeaders,
  );
  if (merged.exitCode === 1) throw new RevertConflictError(parseMergeTreeConflictPaths(merged.stdout));
  if (merged.exitCode !== 0) {
    throw new Error(`git merge-tree failed (exit ${merged.exitCode}): ${merged.stderr.trim().slice(0, 500)}`);
  }
  const treeSha = merged.stdout.split('\n')[0]?.trim();
  if (!treeSha || !/^[0-9a-f]{40}$/.test(treeSha)) throw new Error('merge-tree did not return a valid tree SHA');
  const tipTree = (await runGit(['rev-parse', `${tip}^{tree}`], repoPath, false)).stdout.trim();
  if (treeSha === tipTree) throw new NothingToRevertError();

  const authorName = options.authorName || 'Kortix';
  const authorEmail = options.authorEmail || 'noreply@kortix.ai';
  const commitSha = (
    await runGit(['commit-tree', treeSha, '-p', tip, '-m', options.message], repoPath, false, null, {
      GIT_AUTHOR_NAME: authorName,
      GIT_AUTHOR_EMAIL: authorEmail,
      GIT_COMMITTER_NAME: authorName,
      GIT_COMMITTER_EMAIL: authorEmail,
    })
  ).stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(commitSha)) throw new Error('commit-tree did not return a valid commit SHA');

  if (options.onCommit) await options.onCommit(commitSha);
  await moveBaseBranch(project, repoPath, baseRef, tip, commitSha);
  return { commit_sha: commitSha, base_sha_before: tip, base_sha_after: commitSha };
}

/**
 * Is `commitSha` part of the host's `baseRef` now? Recovers an undo whose
 * push landed while its answer was lost (a timeout, a crash before the row
 * was written): the commit named on the claim is on the base.
 */
export async function commitOnBase(project: GitBackedProject, baseRef: string, commitSha: string): Promise<boolean> {
  validateRef(baseRef);
  validateSha(commitSha);
  const repoPath = await refreshMirror(project, true, { freshRef: baseRef });
  const tip = await resolveBranchTip(project, baseRef);
  const known = await runGitCapture(['cat-file', '-e', `${commitSha}^{commit}`], repoPath);
  if (known.exitCode !== 0) return false;
  return isAncestor(repoPath, commitSha, tip);
}
