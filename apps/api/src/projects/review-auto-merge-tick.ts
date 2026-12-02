/**
 * The auto-merge job's pass over the database (flag `review_automation`,
 * `review_policy.auto_merge = 'low_risk'`). The rules are pure, in
 * `review-auto-merge.ts`; this file reads rows, merges and records.
 *
 * Per project, each tick:
 *   1. The rule's owner (`enabled_by`) must still hold `project.gitops.merge`.
 *      If not, the rule turns itself off (`auto_merge_stopped`) and nothing
 *      merges; a person turns it on again. A failed permission read skips the
 *      project this tick. Open changes with a missing or outdated rating are
 *      queued for one (up to 20), so the next tick can consider them.
 *   2. The daily cap: automatic merges in the last 24 h, counted in the database.
 *   3. Open changes stored as low risk, oldest first: record the head the job
 *      sees (`metadata.auto_merge_clock`), apply the rules, then the loop guard.
 *   4. Right before each merge (`mergeIfStillEligible`), on fresh reads: the
 *      lease is still held; the policy (a person's Stop or a new owner ends the
 *      pass); the owner's `project.gitops.merge` (lost → the rule stops); the
 *      change row, re-run through the rules (dismissed, asked for changes,
 *      reopened or pushed meanwhile → skipped).
 *   5. `mergeChangeRequestAsActor` as the owner, `maxRisk: 'low'`, on the rated
 *      head. A refusal is recorded in `metadata.auto_merge_attempt` and logged;
 *      it is never retried on the same head (a host outage: at most 3 times,
 *      30 min apart).
 *
 * Every metadata write is a one-key jsonb merge guarded on `status = 'open'`
 * that leaves `updated_at` alone. Only the leader runs this.
 */
import { changeRequests, projectSessions, projectTriggerExecutions } from '@kortix/db';
import { and, asc, desc, eq, gte, isNotNull, sql } from 'drizzle-orm';
import { HTTPException } from 'hono/http-exception';
import { resolveFeatureFlag } from '../feature-flags/registry';
import { PROJECT_ACTIONS } from '../iam/actions';
import { actorForUser, type Actor } from '../iam/actor';
import { assertAuthorized } from '../iam/authorize';
import { logger } from '../lib/logger';
import { db } from '../shared/db';
import { isLeader } from '../shared/leader-election';
import { metadataMergeSubtree, projectsView, updateProjectRowsReturning } from '../workspaces/rows';
import { mergeChangeRequestAsActor } from './change-request-merge';
import { openChangeRequestsWithOutdatedRisk, scheduleChangeRequestRisk } from './change-request-risk-compute';
import { getCrById } from './change-requests';
import { loadProjectRow } from './lib/project-access';
import type { ProjectRow } from './lib/serializers';
import {
  AUTO_MERGE_CAP_WINDOW_MS,
  autoMergeAttemptOf,
  autoMergeBudget,
  autoMergeEligibility,
  autoMergePolicyHash,
  loopGuardBlocks,
  nextAutoMergeAttempt,
  nextAutoMergeClock,
  type AutoMergeOrigin,
} from './review-auto-merge';
import { reviewPolicyOfMetadata, type ReviewPolicy } from './review-policy';
import { displayNameOf } from './review-policy-view';

export const MAX_AUTO_MERGE_PROJECTS_PER_TICK = 200;
export const MAX_CANDIDATES_PER_PROJECT = 200;
/** Merges per tick across all projects: each can take up to ~25 s. */
export const MAX_MERGES_PER_TICK = 10;

type ChangeRequestRow = typeof changeRequests.$inferSelect;

interface RuleProject {
  projectId: string;
  accountId: string;
  policy: ReviewPolicy;
}

export interface ReviewAutoMergeResult {
  projects: number;
  /** Open changes whose missing or outdated rating the tick queued (see `openChangeRequestsWithOutdatedRisk`). */
  rated: number;
  merged: number;
  refused: number;
  stopped: number;
  /** Skips by reason, for the log line. */
  skipped: Record<string, number>;
}

/** Projects whose rule is on, oldest first. The SQL prefilter matches only stored values; the code checks again. */
async function ruleProjects(): Promise<RuleProject[]> {
  const rows = await db
    .select({ projectId: projectsView.projectId, accountId: projectsView.accountId, metadata: projectsView.metadata })
    .from(projectsView)
    .where(
      and(
        sql`${projectsView.metadata} -> 'experimental' ->> 'review_automation' = 'true'`,
        sql`${projectsView.metadata} -> 'review_policy' ->> 'auto_merge' = 'low_risk'`,
      ),
    )
    .orderBy(asc(projectsView.createdAt))
    .limit(MAX_AUTO_MERGE_PROJECTS_PER_TICK);
  return rows.flatMap((row) => {
    const rule = ruleOf(row.metadata);
    return rule ? [{ projectId: row.projectId, accountId: row.accountId, policy: rule }] : [];
  });
}

/** The policy of a project's metadata when its rule is on and has an owner, else null. */
function ruleOf(metadata: unknown): ReviewPolicy | null {
  const meta = (metadata ?? {}) as Record<string, unknown>;
  if (!resolveFeatureFlag({ experimental: meta.experimental }, 'review_automation')) return null;
  const policy = reviewPolicyOfMetadata(meta);
  return policy.auto_merge === 'low_risk' && policy.enabled_by ? policy : null;
}

/** The rule as stored now (a person may have pressed Stop since the tick began). */
async function currentRule(projectId: string): Promise<ReviewPolicy | null> {
  const [row] = await db.select({ metadata: projectsView.metadata }).from(projectsView).where(eq(projectsView.projectId, projectId)).limit(1);
  return row ? ruleOf(row.metadata) : null;
}

/** Automatic merges in the project in the last 24 h. */
async function autoMergedInWindow(projectId: string, now: Date): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(changeRequests)
    .where(
      and(
        eq(changeRequests.projectId, projectId),
        eq(changeRequests.status, 'merged'),
        gte(changeRequests.mergedAt, new Date(now.getTime() - AUTO_MERGE_CAP_WINDOW_MS)),
        sql`${changeRequests.metadata} -> 'auto' is not null`,
      ),
    );
  return Number(row?.n ?? 0);
}

/** Open changes stored as low risk, oldest first. */
async function candidates(projectId: string): Promise<ChangeRequestRow[]> {
  return db
    .select()
    .from(changeRequests)
    .where(
      and(
        eq(changeRequests.projectId, projectId),
        eq(changeRequests.status, 'open'),
        isNotNull(changeRequests.headCommitSha),
        sql`${changeRequests.metadata} -> 'risk' ->> 'level' = 'low'`,
      ),
    )
    .orderBy(asc(changeRequests.createdAt))
    .limit(MAX_CANDIDATES_PER_PROJECT);
}

/** Merge one top-level key into an open change's metadata; `updated_at` stays. */
async function mergeOpenChangeMetadata(crId: string, key: string, value: unknown): Promise<boolean> {
  const rows = await db
    .update(changeRequests)
    .set({ metadata: sql`coalesce(${changeRequests.metadata}, '{}'::jsonb) || jsonb_build_object(${key}::text, ${JSON.stringify(value)}::jsonb)` })
    .where(and(eq(changeRequests.crId, crId), eq(changeRequests.status, 'open')))
    .returning({ crId: changeRequests.crId });
  return rows.length > 0;
}

/**
 * Where the change's session came from. For a session a `change_request`
 * trigger started: when the change request whose merge fired it was merged
 * automatically (null: by a person; undefined: not found).
 */
async function originOf(cr: ChangeRequestRow): Promise<AutoMergeOrigin> {
  if (!cr.originSessionId) return { triggerSource: null };
  const [session] = await db
    .select({ metadata: projectSessions.metadata })
    .from(projectSessions)
    .where(eq(projectSessions.sessionId, cr.originSessionId))
    .limit(1);
  const source = (session?.metadata as Record<string, unknown> | null)?.trigger_source;
  const triggerSource = typeof source === 'string' ? source : null;
  if (triggerSource !== 'change_request') return { triggerSource };

  const [run] = await db
    .select({ firedBy: sql<string | null>`${projectTriggerExecutions.payload} -> 'change_request' ->> 'cr_id'` })
    .from(projectTriggerExecutions)
    .where(
      and(
        eq(projectTriggerExecutions.projectId, cr.projectId),
        eq(projectTriggerExecutions.sessionId, cr.originSessionId),
        eq(projectTriggerExecutions.source, 'change_request'),
      ),
    )
    .orderBy(desc(projectTriggerExecutions.createdAt))
    .limit(1);
  if (!run?.firedBy) return { triggerSource };
  const [firing] = await db
    .select({ mergedAt: changeRequests.mergedAt, metadata: changeRequests.metadata })
    .from(changeRequests)
    .where(eq(changeRequests.crId, run.firedBy))
    .limit(1);
  if (!firing) return { triggerSource };
  const auto = (firing.metadata as Record<string, unknown> | null)?.auto;
  return { triggerSource, firedByAutoMergeAt: auto && firing.mergedAt ? firing.mergedAt : null };
}

/**
 * Does the rule's owner still hold `project.gitops.merge`? `false` on a
 * denial; throws on any other failure (the project is skipped this tick).
 *
 * The owner set the rule in a signed-in request that passed the account's
 * second-factor gate; the job checks the permission again, not the second
 * factor, so the actor carries `aal2` (as `capture/health-alerts.ts` does).
 */
async function ownerMayMerge(actor: Actor, projectId: string): Promise<boolean> {
  try {
    await assertAuthorized(actor, PROJECT_ACTIONS.PROJECT_GITOPS_MERGE, { type: 'project', id: projectId });
    return true;
  } catch (error) {
    if (error instanceof HTTPException && error.status === 403) return false;
    throw error;
  }
}

/** Turn the rule off because its owner can no longer merge. Guarded on the same owner. */
async function stopRule(project: RuleProject, now: Date): Promise<void> {
  await updateProjectRowsReturning(
    and(
      eq(projectsView.projectId, project.projectId),
      sql`${projectsView.metadata} -> 'review_policy' ->> 'enabled_by' = ${project.policy.enabled_by ?? ''}`,
    )!,
    {
      metadata: metadataMergeSubtree('review_policy', {
        auto_merge: 'off',
        enabled_by: null,
        enabled_at: null,
        auto_merge_stopped: { reason: 'owner_cannot_merge', at: now.toISOString(), owner: project.policy.enabled_by },
      }),
    },
  );
}

interface ProjectPass {
  project: RuleProject;
  row: ProjectRow;
  actor: Actor;
  ownerName: string | null;
  budget: number;
}

/** What the step right before a merge reads and does; injected so the unit test can race it. */
export interface PreMergeDeps {
  isLeader: () => boolean;
  readRule: (projectId: string) => Promise<ReviewPolicy | null>;
  ownerMayMerge: (actor: Actor, projectId: string) => Promise<boolean>;
  stopRule: () => Promise<void>;
  readChange: (crId: string, projectId: string) => Promise<ChangeRequestRow | null>;
  merge: typeof mergeChangeRequestAsActor;
}

export type PreMergeOutcome =
  | { kind: 'stop' }
  | { kind: 'rule_stopped' }
  | { kind: 'skip'; reason: string }
  | { kind: 'merged'; headSha: string }
  | { kind: 'refused'; headSha: string; status: number; code: string };

/**
 * The last checks before an automatic merge, on fresh reads, then the merge.
 * A person may have pressed Stop, lost the merge permission, dismissed the
 * change, asked for changes or pushed while the pass merged earlier changes:
 * each is read again here, never taken from the pass's snapshot.
 */
export async function mergeIfStillEligible(
  input: { pass: Pick<ProjectPass, 'project' | 'row' | 'actor' | 'ownerName'>; crId: string; headSha: string; now: Date },
  deps: PreMergeDeps,
): Promise<PreMergeOutcome> {
  const { pass, now } = input;
  const projectId = pass.project.projectId;
  if (!deps.isLeader()) return { kind: 'stop' };
  const rule = await deps.readRule(projectId);
  if (!rule || rule.enabled_by !== pass.project.policy.enabled_by || rule.enabled_at !== pass.project.policy.enabled_at) return { kind: 'stop' };
  if (!(await deps.ownerMayMerge(pass.actor, projectId))) {
    await deps.stopRule();
    return { kind: 'rule_stopped' };
  }
  const fresh = await deps.readChange(input.crId, projectId);
  if (!fresh) return { kind: 'skip', reason: 'not_open' };
  // The fresh rule: a grace raised meanwhile applies now.
  const verdict = autoMergeEligibility(fresh, rule, now);
  if (!verdict.eligible) return { kind: 'skip', reason: verdict.reason };
  if (verdict.headSha !== input.headSha) return { kind: 'skip', reason: 'grace' };

  const outcome = await deps.merge({
    actor: pass.actor,
    project: pass.row,
    cr: fresh,
    maxRisk: 'low',
    expectedHeadSha: verdict.headSha,
    automated: true,
    auto: {
      enabled_by: rule.enabled_by,
      enabled_by_name: pass.ownerName,
      policy_hash: autoMergePolicyHash(rule),
      risk_reasons: verdict.risk.reasons,
      head_sha: verdict.headSha,
      at: now.toISOString(),
    },
  });
  if (outcome.ok) return { kind: 'merged', headSha: verdict.headSha };
  return { kind: 'refused', headSha: verdict.headSha, status: outcome.status, code: outcome.code };
}

/** One candidate: clock, rules on the snapshot, loop guard, then {@link mergeIfStillEligible}. */
async function considerChange(
  pass: ProjectPass,
  cr: ChangeRequestRow,
  now: Date,
): Promise<'merged' | 'refused' | 'stop' | 'rule_stopped' | `skip:${string}`> {
  const metadata = (cr.metadata ?? {}) as Record<string, unknown>;
  const clock = nextAutoMergeClock(cr, now);
  if (clock && (await mergeOpenChangeMetadata(cr.crId, 'auto_merge_clock', clock))) metadata.auto_merge_clock = clock;

  const verdict = autoMergeEligibility({ ...cr, metadata }, pass.project.policy, now);
  if (!verdict.eligible) return `skip:${verdict.reason}`;
  if (loopGuardBlocks(await originOf(cr), now)) return 'skip:loop_guard';

  const outcome = await mergeIfStillEligible(
    { pass, crId: cr.crId, headSha: verdict.headSha, now },
    {
      isLeader,
      readRule: currentRule,
      ownerMayMerge,
      stopRule: () => stopRule(pass.project, now),
      readChange: getCrById,
      merge: mergeChangeRequestAsActor,
    },
  );
  if (outcome.kind === 'stop' || outcome.kind === 'rule_stopped') return outcome.kind;
  if (outcome.kind === 'skip') return `skip:${outcome.reason}`;
  if (outcome.kind === 'merged') {
    logger.info('[review auto-merge] merged', { projectId: cr.projectId, crId: cr.crId, number: cr.number, headSha: outcome.headSha });
    return 'merged';
  }
  const attempt = nextAutoMergeAttempt(autoMergeAttemptOf(metadata), outcome.headSha, outcome, now);
  await mergeOpenChangeMetadata(cr.crId, 'auto_merge_attempt', attempt).catch(() => false);
  logger.warn('[review auto-merge] not merged', {
    projectId: cr.projectId,
    crId: cr.crId,
    number: cr.number,
    headSha: outcome.headSha,
    status: outcome.status,
    code: outcome.code,
    attempt: attempt.count,
  });
  return 'refused';
}

/** One project's pass. Returns merges made; `budget` bounds them. */
async function passProject(project: RuleProject, budget: number, now: Date, result: ReviewAutoMergeResult): Promise<number> {
  const row = await loadProjectRow(project.projectId);
  if (!row || !project.policy.enabled_by) return 0;
  const actor = actorForUser(project.policy.enabled_by, project.accountId, { mfaAal: 'aal2' });
  if (!(await ownerMayMerge(actor, project.projectId))) {
    await stopRule(project, now);
    result.stopped += 1;
    logger.warn('[review auto-merge] rule stopped: its owner can no longer merge', { projectId: project.projectId, owner: project.policy.enabled_by });
    return 0;
  }
  // Only rated changes are candidates, and the Review list rates only what a
  // person loads: rate the rest here, so the rule keeps working while nobody
  // looks. The ratings land in the background; the next tick reads them.
  for (const crId of await openChangeRequestsWithOutdatedRisk(project.projectId)) {
    scheduleChangeRequestRisk(crId);
    result.rated += 1;
  }
  const allowance = Math.min(budget, autoMergeBudget(await autoMergedInWindow(project.projectId, now)));
  if (allowance === 0) {
    result.skipped.daily_cap = (result.skipped.daily_cap ?? 0) + 1;
    return 0;
  }
  const ownerName = await displayNameOf(project.policy.enabled_by);
  // "Merged automatically · rule set by {name}" needs the name: without it, wait for the next tick.
  if (!ownerName) {
    result.skipped.owner_name_unknown = (result.skipped.owner_name_unknown ?? 0) + 1;
    return 0;
  }
  const pass: ProjectPass = { project, row: row as ProjectRow, actor, ownerName, budget: allowance };
  let merged = 0;
  for (const cr of await candidates(project.projectId)) {
    if (merged >= pass.budget) break;
    const what = await considerChange(pass, cr, now);
    if (what === 'merged') {
      merged += 1;
      result.merged += 1;
    } else if (what === 'refused') {
      result.refused += 1;
    } else if (what === 'stop') {
      break;
    } else if (what === 'rule_stopped') {
      result.stopped += 1;
      logger.warn('[review auto-merge] rule stopped: its owner can no longer merge', { projectId: project.projectId, owner: project.policy.enabled_by });
      break;
    } else {
      const reason = what.slice('skip:'.length);
      result.skipped[reason] = (result.skipped[reason] ?? 0) + 1;
    }
  }
  return merged;
}

/** One tick over every project whose rule is on. Never throws for one project. */
export async function runReviewAutoMergeTick(now = new Date()): Promise<ReviewAutoMergeResult> {
  const result: ReviewAutoMergeResult = { projects: 0, rated: 0, merged: 0, refused: 0, stopped: 0, skipped: {} };
  let budget = MAX_MERGES_PER_TICK;
  for (const project of await ruleProjects()) {
    if (budget <= 0) break;
    result.projects += 1;
    try {
      budget -= await passProject(project, budget, now, result);
    } catch (error) {
      logger.warn('[review auto-merge] project skipped', {
        projectId: project.projectId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (result.projects > 0) logger.info('[review auto-merge] tick', { ...result });
  return result;
}
