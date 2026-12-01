/**
 * Undo a merged change request, and merge it again (review system C2).
 *
 * Undo adds ONE commit to the base branch that takes back what the merge
 * landed (`git/revert.ts`); merge again takes back that commit. Neither
 * rewrites history or force-pushes. The row stays `merged`; the state lives in
 * `metadata.revert = { at, by, commit_sha, reapplied_at?, reapplied_by?,
 * reapply_commit_sha? }`, written by one compare-and-set claim
 * (`claimChangeRequestRevert`) so two clicks cannot both push.
 *
 * Refusals (409 unless noted): `CR_NOT_MERGED`, `CR_ALREADY_REVERTED`,
 * `CR_NOT_REVERTED`, `REVERT_IN_PROGRESS`, `REVERT_NOT_ATTRIBUTABLE`,
 * `REVERT_GOVERNED`, `REVERT_CONFLICT` (+`conflicts`), `REVERT_EMPTY`,
 * `CR_HEAD_MOVED`, `REVERT_FAILED`; a branch rule on the host and a host
 * outage come back with `rethrow` for the global typed errors.
 *
 * After the push: the base-moved hook and connector sync. No
 * `change_request` trigger fires, and no goal wakes.
 */
import type { ChangeRequest } from '@kortix/api-contract';
import type { changeRequests } from '@kortix/db';
import type { Actor } from '../iam/actor';
import { logger } from '../lib/logger';
import { notifyBaseMoved } from './change-request-merge';
import {
  activeRevertOf,
  claimChangeRequestRevert,
  changeRequestsCarriedBy,
  getCrById,
  pendingRevertOf,
  recordChangeRequestRevert,
  releaseChangeRequestRevert,
  serializeChangeRequest,
  setPendingRevertCommit,
  storedRevertOf,
  type RevertOperation,
} from './change-requests';
import { withProjectGitAuth } from './lib/git';
import type { ProjectRow } from './lib/serializers';
import { HeadMovedError } from './git/merge';
import { invalidateProjectMirror, isRemotePushPolicyRejection, transientGitMirrorCause } from './git/mirror';
import {
  commitOnBase,
  firstParentOf,
  mergeRangeIsAttributable,
  NothingToRevertError,
  RangeNotOnBaseError,
  rangeChangesManifest,
  RevertConflictError,
  revertRange,
} from './git/revert';
import type { GitBackedProject } from './git/types';

type ChangeRequestRow = typeof changeRequests.$inferSelect;

/** Attempts when only the base moved between reading its tip and pushing. */
const REVERT_ATTEMPTS = 3;

export type RevertChangeRequestResult =
  | { ok: true; body: { change_request: ChangeRequest; revert?: { commit_sha: string }; reapply?: { commit_sha: string } } }
  | { ok: false; status: 409 | 503; code: string; body: Record<string, unknown>; headers?: Record<string, string>; rethrow?: unknown };

type Refusal = Extract<RevertChangeRequestResult, { ok: false }>;

function refuse(code: string, error: string, extra: Record<string, unknown> = {}): Refusal {
  return { ok: false, status: 409, code, body: { error, code, ...extra } };
}

function typedGitRefusal(error: unknown): Refusal | null {
  if (isRemotePushPolicyRejection(error)) {
    return { ok: false, status: 409, code: 'repository_push_rejected', body: { code: 'repository_push_rejected' }, rethrow: error };
  }
  if (transientGitMirrorCause(error)) {
    return {
      ok: false,
      status: 503,
      code: 'git_mirror_unavailable',
      body: { code: 'git_mirror_unavailable' },
      headers: { 'Retry-After': '10' },
      rethrow: error,
    };
  }
  return null;
}

/** Why the row is not in the state `op` needs; null when it is. */
function stateRefusal(cr: ChangeRequestRow, op: RevertOperation): Refusal | null {
  if (cr.status !== 'merged') {
    return refuse('CR_NOT_MERGED', `Change request #${cr.number} is ${cr.status}, not merged.`, { status: cr.status });
  }
  const undone = activeRevertOf(cr.metadata) !== null;
  if (op === 'revert' && undone) return refuse('CR_ALREADY_REVERTED', `The merge of change request #${cr.number} is already undone.`);
  if (op === 'reapply' && !undone) return refuse('CR_NOT_REVERTED', `The merge of change request #${cr.number} is not undone.`);
  return null;
}

/**
 * The commits one inverse commit takes back. Undo: the merge's own range
 * (base before → merge commit), or the last merge-again commit. Merge again:
 * the undo commit.
 */
async function rangeFor(
  project: GitBackedProject,
  cr: ChangeRequestRow,
  op: RevertOperation,
): Promise<{ from: string; to: string } | Refusal> {
  const notOwn = refuse(
    'REVERT_NOT_ATTRIBUTABLE',
    `Change request #${cr.number} was not merged on its own, so its merge cannot be undone by itself.`,
  );
  const stored = storedRevertOf(cr.metadata);
  const inverseOf = async (sha: string) => {
    const parent = await firstParentOf(project, sha);
    return parent ? { from: parent, to: sha } : notOwn;
  };
  if (op === 'reapply') return stored ? inverseOf(stored.commit_sha) : notOwn;
  if (stored?.reapply_commit_sha) return inverseOf(stored.reapply_commit_sha);
  if (typeof cr.metadata?.landed_via === 'string') {
    return refuse(
      'REVERT_NOT_ATTRIBUTABLE',
      `Change request #${cr.number} was merged as part of another change. Undo that change instead.`,
      { landed_via: cr.metadata.landed_via },
    );
  }
  // Undoing this merge would also take back the changes it carried, which
  // stay marked merged. First release: refuse, and say how many.
  const carried = await changeRequestsCarriedBy(cr.projectId, cr.crId);
  if (carried.length > 0) {
    return refuse(
      'REVERT_NOT_ATTRIBUTABLE',
      `Merging change request #${cr.number} also merged ${carried.length} other change${carried.length === 1 ? '' : 's'} (${carried.map((n) => `#${n}`).join(', ')}). Its merge cannot be undone by itself.`,
      { carried },
    );
  }
  const { baseCommitSha, mergeCommitSha, headCommitSha } = cr;
  if (!baseCommitSha || !mergeCommitSha || !headCommitSha) return notOwn;
  const own = await mergeRangeIsAttributable(project, { baseSha: baseCommitSha, mergeSha: mergeCommitSha, headSha: headCommitSha });
  return own ? { from: baseCommitSha, to: mergeCommitSha } : notOwn;
}

/** Push the inverse commit, again while only the base moves. */
async function pushInverse(
  project: GitBackedProject,
  cr: ChangeRequestRow,
  op: RevertOperation,
  range: { from: string; to: string },
  onCommit: (commitSha: string) => Promise<void>,
): Promise<{ commitSha: string } | Refusal> {
  const message =
    op === 'revert' ? `Undo merge of CR #${cr.number}: ${cr.title}` : `Merge CR #${cr.number} again: ${cr.title}`;
  for (let attempt = 1; ; attempt += 1) {
    try {
      const result = await revertRange(project, cr.baseRef, range, { message, onCommit });
      return { commitSha: result.commit_sha };
    } catch (error) {
      if (error instanceof HeadMovedError) {
        if (attempt < REVERT_ATTEMPTS) continue;
        return refuse(error.code, 'The base branch kept moving. Nothing was undone. Retry it.');
      }
      if (error instanceof RevertConflictError) return refuse(error.code, error.message, { conflicts: error.conflicts });
      if (error instanceof NothingToRevertError || error instanceof RangeNotOnBaseError) return refuse(error.code, error.message);
      const typed = typedGitRefusal(error);
      if (typed) return typed;
      logger.warn('[cr-revert] the inverse commit failed', { cr: cr.number, op, error: error instanceof Error ? error.name : typeof error });
      return refuse('REVERT_FAILED', `Change request #${cr.number} could not be changed. Nothing was undone. Retry it.`, {
        detail: error instanceof Error ? error.message.slice(0, 500) : null,
      });
    }
  }
}

/**
 * Undo (`revert`) or merge again (`reapply`) `cr` as `actor`. The route has
 * asserted `project.gitops.merge` and refused every agent session: this is a
 * person's action.
 */
export async function revertChangeRequestAsActor(input: {
  actor: Actor;
  project: ProjectRow;
  cr: ChangeRequestRow;
  op: RevertOperation;
}): Promise<RevertChangeRequestResult> {
  const { actor, project, op } = input;
  let cr = input.cr;
  const projectForGit = await withProjectGitAuth(project);

  // An earlier undo or merge-again whose push landed but whose answer was
  // lost (a timeout, a crash) left its commit on the claim: record it first,
  // so the row tells the truth before any state check reads it.
  let recovered: Awaited<ReturnType<typeof recoverPendingRevert>>;
  try {
    recovered = await recoverPendingRevert(projectForGit, cr);
  } catch (error) {
    const typed = typedGitRefusal(error);
    if (typed) return typed;
    throw error;
  }
  if (recovered) {
    if (recovered.op === op) return success(recovered.row, op, recovered.commitSha);
    cr = recovered.row;
  }

  const early = stateRefusal(cr, op);
  if (early) return early;

  let range: { from: string; to: string };
  try {
    const found = await rangeFor(projectForGit, cr, op);
    if ('ok' in found) return found;
    range = found;
    // First release: a merge that changed the workspace manifest stays.
    if (await rangeChangesManifest(projectForGit, range.from, range.to)) {
      return refuse(
        'REVERT_GOVERNED',
        `Change request #${cr.number} changed the workspace configuration (kortix.yaml). Its merge cannot be undone here.`,
      );
    }
  } catch (error) {
    const typed = typedGitRefusal(error);
    if (typed) return typed;
    throw error;
  }

  const claimAt = new Date().toISOString();
  const claimed = await claimChangeRequestRevert(cr.crId, op, actor.userId, claimAt);
  if (!claimed) {
    const now = await getCrById(cr.crId, project.projectId);
    const moved = now ? stateRefusal(now, op) : null;
    return moved ?? refuse('REVERT_IN_PROGRESS', `Change request #${cr.number} is being changed by someone else. Try again in a moment.`);
  }

  const pushed = await pushInverse(projectForGit, cr, op, range, (sha) => setPendingRevertCommit(cr.crId, claimAt, sha)).catch((error: unknown) => {
    void releaseChangeRequestRevert(cr.crId, claimAt);
    throw error;
  });
  if (!('commitSha' in pushed)) {
    await releaseChangeRequestRevert(cr.crId, claimAt);
    return pushed;
  }

  invalidateProjectMirror(project.projectId);
  const row = await recordChangeRequestRevert(cr.crId, op, claimAt, { by: actor.userId, commitSha: pushed.commitSha });
  if (!row) {
    // The claim went stale while the push ran and another claim replaced it.
    // The commit is on the base; the row does not say so. Logged loudly.
    logger.error('[cr-revert] the inverse commit landed but the claim was lost', { cr: cr.number, op, commit: pushed.commitSha });
  }
  logger.info('[cr-revert] change request changed on its base branch', { projectId: project.projectId, cr: cr.number, op, commit: pushed.commitSha });
  notifyBaseMoved(projectForGit, project, cr.baseRef, 'change-request-revert');

  return success(row ?? (await getCrById(cr.crId, project.projectId)) ?? cr, op, pushed.commitSha);
}

function success(row: ChangeRequestRow, op: RevertOperation, commitSha: string): RevertChangeRequestResult {
  const detail = { commit_sha: commitSha };
  return {
    ok: true,
    body: { change_request: serializeChangeRequest(row), ...(op === 'revert' ? { revert: detail } : { reapply: detail }) },
  };
}

/**
 * Record the claim's inverse commit when it is already on the base. Null
 * when there is no named claim, its commit did not land, or another request
 * recorded it first.
 */
async function recoverPendingRevert(
  project: GitBackedProject,
  cr: ChangeRequestRow,
): Promise<{ op: RevertOperation; commitSha: string; row: ChangeRequestRow } | null> {
  const pending = pendingRevertOf(cr.metadata);
  if (!pending?.commit_sha || cr.status !== 'merged') return null;
  if (!(await commitOnBase(project, cr.baseRef, pending.commit_sha))) return null;
  const row = await recordChangeRequestRevert(cr.crId, pending.op, pending.at, { by: pending.by, commitSha: pending.commit_sha });
  if (!row) return null;
  logger.warn('[cr-revert] recorded an inverse commit whose answer was lost', { cr: cr.number, op: pending.op, commit: pending.commit_sha });
  return { op: pending.op, commitSha: pending.commit_sha, row };
}
