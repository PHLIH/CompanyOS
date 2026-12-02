/**
 * Merge one change request as an actor: every gate, the git merge, the row
 * write and what follows a merge. The HTTP route (`routes/change-request-actions.ts`)
 * and the auto-merge job both call `mergeChangeRequestAsActor`; neither reads
 * the other's context. A refusal is a result with an HTTP status and a body,
 * never a thrown error, so a job can record it and a route can answer it.
 *
 * Refusal codes (review system contract C1): `CR_NOT_OPEN`, `CR_SELF_MERGE_REFUSED`,
 * `CR_GOVERNANCE_UNVERIFIED`, `CR_HEAD_GONE`, `CR_HEAD_MOVED`, `CR_RISK_NOT_LOW`,
 * `CR_SECRET_DETECTED` (and the other secret refusals), `MANIFEST_INVALID`,
 * `MERGE_CONFLICT`, `CR_NOTHING_TO_MERGE`, `CR_MERGE_FAILED`. A denied
 * permission, a branch rule on the host (`repository_push_rejected`) and a
 * host outage (`git_mirror_unavailable`) come back with `rethrow`: the route
 * throws it and `http-errors.ts` answers the typed global error.
 */
import type { AgentGrant } from '@kortix/db';
import { HTTPException } from 'hono/http-exception';
import { PROJECT_ACTIONS } from '../iam/actions';
import type { Actor } from '../iam/actor';
import { assertAuthorized } from '../iam/authorize';
import { agentMayPerform } from '../iam/agent-scope';
import { assertNoGrantEscalationBy } from '../iam/agent-grant-ceiling';
import { actsAsFullIdentity } from '../iam/person-credential';
import { logger } from '../lib/logger';
import { boundedIssues } from '../openapi';
import { kickProjectTemplatePrebuilds } from '../snapshots/builder';
import { kickPiPackageBundle } from '../pi-packages/bundle';
import { enqueueProjectSnapshot } from '../git-proxy/project-snapshot';
import { rethrowDatabaseError } from '../shared/database-errors';
import { refusesSelfMerge, secretMergeRefusal } from './change-request-policy';
// Its own module, not the `./git` barrel: several route suites replace the
// barrel wholesale with `mock.module`.
import { classifyMerge, type MergeClassification } from './change-request-governance';
import { rateClassifiedChange } from './change-request-risk-compute';
import {
  getCrById,
  markChangeRequestsLanded,
  recordChangeRequestMerge,
  serializeChangeRequest,
  type ChangeRequestRef,
} from './change-requests';
import { resolveManifestPiPackageLists } from './lib/compile-agent-config';
import { wakeGoalForMergedChangeRequest } from './lib/goal-wake';
import { withProjectGitAuth } from './lib/git';
import type { ProjectRow } from './lib/serializers';
import {
  HeadMovedError,
  headRefsLandedIn,
  invalidateProjectMirror,
  MergeConflictError,
  mergeBranches,
  readManifestFromRepo,
} from './git';
import { NothingToMergeError } from './git/merge';
import { isRemotePushPolicyRejection, mirrorHoldsBranch, transientGitMirrorCause } from './git/mirror';
import type { GitBackedProject, MergeResult } from './git/types';
import type { ChangeRequest } from '@kortix/api-contract';
import type { changeRequests } from '@kortix/db';

type ChangeRequestRow = typeof changeRequests.$inferSelect;

/** Checks and merges one request runs when only its base branch moves meanwhile. */
const CR_MERGE_ATTEMPTS = 3;
/** No new attempt starts this late: the API answers every request within 25 s. */
const CR_MERGE_RETRY_WINDOW_MS = 12_000;

/** What only the HTTP request knows about its caller. A job passes none. */
export interface MergeRequestFacts {
  /** `c.get('authType')`: decides whether the caller is the person (secret override). */
  authType?: string;
  /** A project session token (`isProjectSessionPrincipal`). */
  isSessionPrincipal: boolean;
  /** The session the token belongs to, for the self-merge rule. */
  actingSessionId: string | null;
  /** The agent grant the auth middleware read (`getAgentGrant`). */
  agentGrant: AgentGrant | null;
}

export interface MergeChangeRequestOptions {
  /** The merge commit message; default `Merge CR #<n>: <title>`. */
  message?: string | null;
  /** A person merges past the secret check. Ignored for anything but a person. */
  allowSecrets?: boolean;
  /** `'low'`: merge only when the change rates low risk for the commits it lands. */
  maxRisk?: 'low';
  /** Merge only this head commit; any other answers `CR_HEAD_MOVED`. */
  expectedHeadSha?: string;
  /**
   * A merge no person clicked (the auto-merge job). The self-merge rule does
   * not apply (the risk rules replace it), the secret check has no override,
   * and `merged_by` stays null.
   */
  automated?: boolean;
  /** Stored as `metadata.auto` with the merge (`{enabled_by, enabled_by_name, ...}`). */
  auto?: Record<string, unknown>;
}

export interface MergeChangeRequestInput extends MergeChangeRequestOptions {
  actor: Actor;
  project: ProjectRow;
  cr: ChangeRequestRow;
  facts?: MergeRequestFacts;
}

export interface MergeSuccessBody {
  change_request: ChangeRequest;
  merge: MergeResult;
  also_merged: ChangeRequestRef[];
}

export type MergeChangeRequestResult =
  | { ok: true; body: MergeSuccessBody }
  | {
      ok: false;
      status: 403 | 409 | 422 | 502 | 503;
      /** The error code; `forbidden` for a thrown permission denial. */
      code: string;
      body: Record<string, unknown>;
      headers?: Record<string, string>;
      /** Throw this instead of answering `body`: the global error handler types it. */
      rethrow?: unknown;
    };

type Refusal = Extract<MergeChangeRequestResult, { ok: false }>;

const NO_FACTS: MergeRequestFacts = { isSessionPrincipal: false, actingSessionId: null, agentGrant: null };

function refuse(status: Refusal['status'], code: string, error: string, extra: Record<string, unknown> = {}): Refusal {
  return { ok: false, status, code, body: { error, code, ...extra } };
}

/** A permission denial thrown by an IAM gate, as a refusal the route rethrows. */
function denialRefusal(error: unknown): Refusal | null {
  if (!(error instanceof HTTPException) || error.status !== 403) return null;
  return { ok: false, status: 403, code: 'forbidden', body: { error: error.message, code: 'forbidden' }, rethrow: error };
}

/** The global typed git errors: a branch rule on the host, a host outage. Null for any other error. */
export function typedGitRefusal(error: unknown): Refusal | null {
  if (isRemotePushPolicyRejection(error)) {
    return {
      ok: false,
      status: 409,
      code: 'repository_push_rejected',
      body: { error: 'The repository refused the change because of a rule set there. Nothing was merged.', code: 'repository_push_rejected' },
      rethrow: error,
    };
  }
  if (transientGitMirrorCause(error)) {
    return {
      ok: false,
      status: 503,
      code: 'git_mirror_unavailable',
      body: { error: 'The repository did not answer. Nothing was merged.', code: 'git_mirror_unavailable' },
      headers: { 'Retry-After': '10' },
      rethrow: error,
    };
  }
  return null;
}

/** False only when the host answered and the head branch is not there. */
async function headBranchExists(project: GitBackedProject, headRef: string): Promise<boolean> {
  return mirrorHoldsBranch(project, headRef).catch(() => true);
}

function headGoneRefusal(cr: ChangeRequestRow): Refusal {
  return refuse(409, 'CR_HEAD_GONE', `The branch of change request #${cr.number} (${cr.headRef}) no longer exists. Nothing was merged.`);
}

/** The would-be-merged manifest must validate; null when it does or when there is none. */
async function manifestRefusal(project: GitBackedProject, change: MergeClassification): Promise<Refusal | null> {
  try {
    const { validateManifest, manifestCandidatePaths, ManifestImportError } = await import('@kortix/manifest-schema');
    // `found.content` is the MERGED document when the head declares `imports:`,
    // so the gate validates what the platform will actually run. A broken
    // import blocks the merge with the same 422 a schema violation gets.
    const found = await readManifestFromRepo(project, manifestCandidatePaths(project.manifestPath), change.manifestRef).catch(
      (err: unknown) => {
        if (err instanceof ManifestImportError) return { importError: err.message } as const;
        throw err;
      },
    );
    if (found && 'importError' in found) {
      return refuse(422, 'MANIFEST_INVALID', 'Manifest validation failed — merge blocked.', {
        ...boundedIssues([{ path: 'imports', message: found.importError, severity: 'error' }]),
      });
    }
    if (found && found.content.trim()) {
      // The root text carries line numbers; a merged `imports:` document has none to give.
      const verdict = validateManifest(found.imports ? found.imports.raw : found.content);
      if (!verdict.valid) {
        return refuse(422, 'MANIFEST_INVALID', 'Manifest validation failed — merge blocked.', { ...boundedIssues(verdict.issues) });
      }
    }
    return null;
  } catch (err) {
    // A manifest absent on this branch (404 in the mirror) is fine; anything
    // else is a 502 so the person knows something else is broken.
    const msg = err instanceof Error ? err.message : String(err);
    if (/(not found|enoent|404)/i.test(msg)) return null;
    return {
      ok: false,
      status: 502,
      code: 'MANIFEST_UNREADABLE',
      body: { error: `Failed to read the manifest from head branch: ${msg}`, code: 'MANIFEST_UNREADABLE' },
    };
  }
}

interface MergeContext {
  input: MergeChangeRequestInput;
  facts: MergeRequestFacts;
  projectForGit: Awaited<ReturnType<typeof withProjectGitAuth>>;
}

/**
 * Every gate that reads what the change does, for one attempt's head and
 * base commits: classification, per-section permissions, the grant ceiling,
 * the expected head, the risk ceiling, the secret check and the manifest.
 */
async function gateAttempt(ctx: MergeContext): Promise<{ change: MergeClassification } | Refusal> {
  const { input, facts, projectForGit } = ctx;
  const { cr, actor } = input;
  let change: MergeClassification;
  try {
    change = await classifyMerge(projectForGit, cr);
  } catch (err) {
    // The error's name and code only: a manifest parse error quotes the line
    // it failed on, and that line can hold a key.
    logger.warn('[cr-merge] could not read the change to classify the merge; refusing it', {
      cr: cr.number,
      error: err instanceof Error ? err.name : typeof err,
      code: (err as { code?: unknown } | null)?.code ?? null,
    });
    if (!(await headBranchExists(projectForGit, cr.headRef))) return headGoneRefusal(cr);
    return {
      ...refuse(
        503,
        'CR_GOVERNANCE_UNVERIFIED',
        `Could not read change request #${cr.number} to check what it changes. The merge was not applied. Retry it.`,
        { action: PROJECT_ACTIONS.PROJECT_GITOPS_MERGE },
      ),
      headers: { 'Retry-After': '5' },
    };
  }
  // A change to `agents`, `default_agent`, `triggers`, `connectors`,
  // `policies` or `policy` needs the permission the direct route for that
  // change asserts: a merge never does what its merger could not do directly.
  try {
    for (const action of change.required) {
      await assertAuthorized(actor, action, { type: 'project', id: input.project.projectId });
    }
    // And a merging governed agent grants only what it holds (iam/agent-grant-ceiling.ts).
    const governed =
      actor.credential.kind === 'agent_session' && actor.credential.agentPrincipal === true && facts.agentGrant
        ? { actor, grant: facts.agentGrant }
        : null;
    await assertNoGrantEscalationBy(governed, input.project.projectId, change.grantsBefore, change.grantsAfter);
  } catch (error) {
    const denied = denialRefusal(error);
    if (denied) return denied;
    throw error;
  }
  if (input.expectedHeadSha && input.expectedHeadSha !== change.headSha) {
    return refuse(409, 'CR_HEAD_MOVED', new HeadMovedError(input.expectedHeadSha, change.headSha).message);
  }
  // Rated on the commits this attempt lands, not on a list that may be stale.
  if (input.maxRisk === 'low') {
    const rated = await rateClassifiedChange(projectForGit, change);
    if (rated.level !== 'low') {
      return refuse(409, 'CR_RISK_NOT_LOW', `Change request #${cr.number} is no longer low risk. Nothing was merged.`, {
        level: rated.level,
        reasons: rated.reasons,
      });
    }
  }
  // Only the person's full identity overrides the secret check: a browser
  // session or a personal key bound to no workspace (iam/person-credential.ts).
  const actorIsPerson = !input.automated && !facts.isSessionPrincipal && actsAsFullIdentity(facts.authType, actor);
  const secrets = secretMergeRefusal({
    crNumber: cr.number,
    baseRef: cr.baseRef,
    scan: change.secrets,
    actorIsPerson,
    allowSecrets: input.allowSecrets === true,
  });
  if (secrets) return { ok: false, status: secrets.status, code: String(secrets.body.code ?? 'CR_SECRET_DETECTED'), body: { ...secrets.body } };
  const manifest = await manifestRefusal(projectForGit, change);
  if (manifest) return manifest;
  return { change };
}

/**
 * The gates and the merge, again while only the base moves: agents push to
 * the base all the time, so a moved base runs the whole check against the new
 * tip, while the request deadline leaves room. A moved head still refuses:
 * the person checked a different push.
 */
async function landMerge(
  ctx: MergeContext,
): Promise<{ change: MergeClassification; result: MergeResult } | { alreadyMerged: ChangeRequestRow } | Refusal> {
  const { cr } = ctx.input;
  const startedAt = Date.now();
  for (let attempt = 1; ; attempt += 1) {
    // A refusal is a result: an error a gate throws (the risk rating, a
    // manifest read) becomes a typed refusal, never an escaped throw.
    const gated = await gateAttempt(ctx).catch((error: unknown): Refusal => {
      rethrowDatabaseError(error);
      return (
        denialRefusal(error) ??
        typedGitRefusal(error) ?? {
          ...refuse(409, 'CR_MERGE_FAILED', `Change request #${cr.number} could not be checked. Nothing was merged. Retry it.`, {
            detail: error instanceof Error ? error.message.slice(0, 500) : null,
          }),
        }
      );
    });
    if (!('change' in gated)) return gated;
    const { change } = gated;
    try {
      const result = await mergeBranches(ctx.projectForGit, cr.baseRef, cr.headRef, {
        message: ctx.input.message ?? `Merge CR #${cr.number}: ${cr.title}`,
        authorName: 'Kortix',
        authorEmail: 'noreply@kortix.ai',
        expectedHeadSha: change.headSha,
        expectedBaseSha: change.baseSha,
      });
      return { change, result };
    } catch (error) {
      if (error instanceof HeadMovedError) {
        if (error.expected === change.baseSha && attempt < CR_MERGE_ATTEMPTS && Date.now() - startedAt < CR_MERGE_RETRY_WINDOW_MS) {
          logger.info('[cr-merge] the base branch moved during the check; checking again', { cr: cr.number, attempt });
          continue;
        }
        return refuse(409, error.code, error.message);
      }
      if (error instanceof MergeConflictError) return refuse(409, error.code, error.message, { conflicts: error.conflicts });
      if (error instanceof NothingToMergeError) {
        // A second click whose twin merged first: answer the merge that landed.
        const now = await getCrById(cr.crId, ctx.input.project.projectId);
        if (now?.status === 'merged') return { alreadyMerged: now };
        return refuse(409, error.code, error.message);
      }
      rethrowDatabaseError(error);
      const typed = typedGitRefusal(error);
      if (typed) return typed;
      if (!(await headBranchExists(ctx.projectForGit, cr.headRef))) return headGoneRefusal(cr);
      logger.warn('[cr-merge] the merge failed', {
        cr: cr.number,
        error: error instanceof Error ? error.name : typeof error,
      });
      return refuse(409, 'CR_MERGE_FAILED', `Change request #${cr.number} could not be merged. Nothing was merged. Retry it.`, {
        detail: error instanceof Error ? error.message.slice(0, 500) : null,
      });
    }
  }
}

/** What lets a merge past the secret check, recorded on the row. Never a value. */
function secretMetadata(change: MergeClassification, by: string | null, at: string): Record<string, unknown> | undefined {
  const secretOverride =
    change.secrets.total > 0
      ? {
          by,
          at,
          findings: change.secrets.findings.map(({ commit, file, line, rule }) => ({ commit, file, line, rule })),
          findings_total: change.secrets.total,
          ...(change.secrets.unscanned ? { unscanned: change.secrets.unscanned } : {}),
        }
      : null;
  const secretScanSkipped = !secretOverride && change.secrets.unscanned ? { reason: change.secrets.unscanned, by, at } : null;
  if (secretOverride) {
    logger.warn('[cr-merge] a person merged past the secret check', {
      by,
      rules: [...new Set(secretOverride.findings.map((f) => f.rule))],
      findings: secretOverride.findings_total,
      unscanned: change.secrets.unscanned ?? null,
    });
  }
  if (secretScanSkipped) logger.warn('[cr-merge] a merge landed a change the secret check could not read', { by, reason: secretScanSkipped.reason });
  if (!secretOverride && !secretScanSkipped) return undefined;
  return {
    ...(secretOverride ? { secret_override: secretOverride } : {}),
    ...(secretScanSkipped ? { secret_scan_skipped: secretScanSkipped } : {}),
  };
}

/**
 * The session told that the change merged: the one that opened it, for a
 * person's merge. An automatic merge tells no session: the notice wakes a
 * stopped box and starts a turn, and that turn's end pushes "finished" to the
 * person, so the rule's up to 20 merges a day would be 20 wake-ups and 20
 * pushes. Review lists each one in Done as merged automatically.
 */
export function mergeNoticeSessionOf(input: { automated?: boolean; cr: Pick<ChangeRequestRow, 'originSessionId'> }): string | null {
  if (input.automated) return null;
  return input.cr.originSessionId ?? null;
}

/** Best-effort work after a durable merge: snapshots, goal wake, triggers, convergence, builds, connectors. */
function afterMerge(ctx: MergeContext, result: MergeResult, alsoMerged: ChangeRequestRef[]): void {
  const { project, cr } = ctx.input;
  const projectId = project.projectId;
  const warn = (what: string) => (error: unknown) =>
    logger.warn(`[cr-merge] ${what} failed`, { projectId, error: error instanceof Error ? error.message : String(error) });
  // The base tip moved server-side (no proxy push saw it): queue the project
  // snapshot archive for the exact merged SHA so the next fresh session boots from S3.
  void enqueueProjectSnapshot({ projectId, ref: cr.baseRef, commitSha: result.base_sha_after, repoUrl: project.repoUrl }).catch(
    warn('project snapshot enqueue'),
  );
  // SEAM (Triggers, "change request merged" source): a merge wakes the goal
  // the CR's origin session works on (lib/goal-wake.ts).
  void wakeGoalForMergedChangeRequest({ project, changeRequest: cr }).catch(warn('goal wake'));
  // The `change_request` trigger source: every trigger this merge matches
  // fires, and the CR's origin session gets its one merge notice unless the
  // merge was automatic (lib/change-request-triggers.ts). Not awaited: the
  // merge is durable.
  void import('./lib/change-request-triggers')
    .then(({ fireChangeRequestMergedTriggers }) =>
      fireChangeRequestMergedTriggers(project, [
        { cr_id: cr.crId, number: cr.number, title: cr.title, base_ref: cr.baseRef, head_ref: cr.headRef, merge_commit_sha: result.merge_commit_sha },
        ...alsoMerged.map((other) => ({ cr_id: other.cr_id, number: other.number, base_ref: cr.baseRef, merge_commit_sha: result.merge_commit_sha })),
      ], mergeNoticeSessionOf(ctx.input)),
    )
    .catch(() => {});
  notifyBaseMoved(ctx.projectForGit, project, cr.baseRef, 'change-request-merge');
}

/**
 * What follows any server-side move of a base branch (a merge, an undo, a
 * merge again): sessions on it converge, templates and pi bundles rebuild,
 * and the connector cache reconciles from the new manifest. Best-effort.
 */
export function notifyBaseMoved(
  projectForGit: Awaited<ReturnType<typeof withProjectGitAuth>>,
  project: ProjectRow,
  baseRef: string,
  source: 'change-request-merge' | 'change-request-revert',
): void {
  const projectId = project.projectId;
  void import('./lib/config-convergence-triggers')
    .then((triggers) => triggers.notifyBaseBranchMoved(projectId, baseRef, source))
    .catch(() => {});
  kickProjectTemplatePrebuilds(projectForGit, { accountId: project.accountId, source: 'cr-merge' });
  void resolveManifestPiPackageLists(projectForGit, baseRef)
    .then((lists) => {
      for (const packages of lists) kickPiPackageBundle(packages, { projectId, source: 'cr-merge' });
    })
    .catch(() => {});
  // The connector DB cache is derived from the manifest: reconcile it from the
  // new tip. The periodic sweep is the backstop if this call fails.
  void import('../connectors/sync')
    .then(({ syncProjectConnectors }) => syncProjectConnectors(projectId, project.accountId))
    .then((res) => {
      if (res.errors.length) logger.warn('[change-requests] connector reconcile had errors', { projectId, errors: res.errors });
    })
    .catch((err: unknown) =>
      logger.warn('[change-requests] connector reconcile failed', { projectId, error: err instanceof Error ? err.message : String(err) }),
    );
}

/**
 * Merge `input.cr` into its base branch as `input.actor`. The caller has
 * already asserted `project.gitops.merge` for the actor (the route reads the
 * request's repository gate too); this asserts the per-section permissions
 * the change itself needs.
 */
export async function mergeChangeRequestAsActor(input: MergeChangeRequestInput): Promise<MergeChangeRequestResult> {
  const { cr, actor } = input;
  const facts = input.facts ?? NO_FACTS;
  if (cr.status !== 'open') {
    return refuse(409, 'CR_NOT_OPEN', `Change request #${cr.number} is ${cr.status}. Nothing was merged.`, { status: cr.status });
  }
  // An explicit agent grant permits self merge. An automated merge is not a
  // session merging its own work: the risk rules replace the rule there.
  if (
    !input.automated &&
    refusesSelfMerge({
      actingSessionId: facts.actingSessionId,
      originSessionId: cr.originSessionId ?? null,
      hasExplicitMergeGrant: facts.agentGrant !== null && agentMayPerform(facts.agentGrant, PROJECT_ACTIONS.PROJECT_GITOPS_MERGE),
    })
  ) {
    return {
      ...refuse(
        403,
        'CR_SELF_MERGE_REFUSED',
        `Change request #${cr.number} was opened by this session. Self merge requires an explicit project.gitops.merge grant in kortix.yaml.`,
      ),
    };
  }

  // The auto-merge job read the row earlier: a person may have dismissed it
  // since. Read it again right before git; the record below also requires `open`.
  if (input.automated) {
    const fresh = await getCrById(cr.crId, input.project.projectId);
    if (!fresh || fresh.status !== 'open') {
      return refuse(409, 'CR_NOT_OPEN', `Change request #${cr.number} is ${fresh?.status ?? 'gone'}. Nothing was merged.`, { status: fresh?.status ?? null });
    }
  }

  const ctx: MergeContext = { input, facts, projectForGit: await withProjectGitAuth(input.project) };
  const landed = await landMerge(ctx);
  if ('alreadyMerged' in landed) {
    const row = landed.alreadyMerged;
    const tip = row.mergeCommitSha ?? '';
    return {
      ok: true,
      body: {
        change_request: serializeChangeRequest(row),
        merge: { merge_commit_sha: tip, fast_forward: tip === row.headCommitSha, base_sha_before: row.baseCommitSha ?? '', base_sha_after: tip },
        also_merged: [],
      },
    };
  }
  if (!('result' in landed)) return landed;
  const { change, result } = landed;

  const mergedBy = input.automated ? null : actor.userId;
  const at = new Date().toISOString();
  const metadataPatch = { ...secretMetadata(change, mergedBy, at), ...(input.auto ? { auto: input.auto } : {}) };
  // Bind the write to the RESOLVED row's canonical id. A close that raced
  // this merge loses to it (the code is on the base branch).
  const merged = await recordChangeRequestMerge(
    cr.crId,
    {
      mergedAt: new Date(),
      mergedBy,
      mergeCommitSha: result.merge_commit_sha,
      // The head commit the merge landed (mergeBranches refuses any other),
      // not the row's cached tip, which can lag a late push.
      headCommitSha: change.headSha,
      baseCommitSha: result.base_sha_before,
    },
    Object.keys(metadataPatch).length > 0 ? metadataPatch : undefined,
    input.automated === true,
  );
  invalidateProjectMirror(input.project.projectId);
  if (!merged.applied) {
    // Another merge of the same request recorded it first: it is merged, and
    // the person asked for exactly that. Answer the row as it stands.
    const now = await getCrById(cr.crId, input.project.projectId);
    if (now?.status === 'merged') {
      return { ok: true, body: { change_request: serializeChangeRequest(now), merge: result, also_merged: [] } };
    }
    if (input.automated) {
      // The commits are on the base, but a person closed the row in the last seconds: the row stays closed.
      logger.warn('[cr-merge] automatic merge landed on a change closed meanwhile; row left closed', {
        projectId: input.project.projectId,
        crId: cr.crId,
        mergeCommitSha: result.merge_commit_sha,
      });
    }
    return refuse(409, 'CR_NOT_OPEN', `Change request #${cr.number} is ${now?.status ?? 'gone'}.`, { status: now?.status ?? null });
  }

  // The merge can carry other open requests' commits (a stack, or a second
  // request on the same branch): they landed too (KRTX-3371).
  const alsoMerged = await markChangeRequestsLanded({
    projectId: input.project.projectId,
    baseRef: cr.baseRef,
    exceptCrId: cr.crId,
    mergedBy,
    merge: result,
    resolveLanded: (headRefs) => headRefsLandedIn(ctx.projectForGit, result.base_sha_after, headRefs),
  }).catch((error: unknown) => {
    logger.warn('[cr-merge] could not mark the requests the merge carried', {
      projectId: input.project.projectId,
      error: error instanceof Error ? error.message : String(error),
    });
    return [] as ChangeRequestRef[];
  });

  afterMerge(ctx, result, alsoMerged);
  return { ok: true, body: { change_request: serializeChangeRequest(merged.row), merge: result, also_merged: alsoMerged } };
}
