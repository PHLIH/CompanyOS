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
import { createHash } from 'node:crypto';
import { RISK_RULES_VERSION, storedRiskOf, type RiskFileChange } from './change-request-risk';
import { parseRawDiff } from './git/commits';
import { refreshMirror, runGit } from './git/mirror';
import { withProjectGitAuth } from './lib/git';
import { personalRulesOf, type PersonalRule } from './review-personal-rules';
import {
  AUTO_MERGE_CAP_WINDOW_MS,
  AUTO_MERGE_DAILY_CAP,
  autoMergeAttemptOf,
  autoMergeBudget,
  autoMergeEligibility,
  autoMergePolicyHash,
  loopGuardBlocks,
  nextAutoMergeAttempt,
  nextAutoMergeClock,
  personalRuleCovers,
  personalRulesInForce,
  type AutoMergeOrigin,
  type PersonalRuleInForce,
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
  /** The workspace policy; its rule may be off when personal rules are in force. */
  policy: ReviewPolicy;
  /** Enabled personal rules (review v2 C8); empty while the workspace rule is on. */
  personal: PersonalRuleInForce[];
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

/**
 * Projects whose workspace rule is on, or whose people have personal rules,
 * oldest first. The SQL prefilter matches only stored values; the code checks
 * again.
 */
async function ruleProjects(): Promise<RuleProject[]> {
  const rows = await db
    .select({ projectId: projectsView.projectId, accountId: projectsView.accountId, metadata: projectsView.metadata })
    .from(projectsView)
    .where(
      and(
        sql`${projectsView.metadata} -> 'experimental' ->> 'review_automation' = 'true'`,
        sql`(${projectsView.metadata} -> 'review_policy' ->> 'auto_merge' = 'low_risk'
          or jsonb_typeof(${projectsView.metadata} -> 'review_policy' -> 'personal') = 'object')`,
      ),
    )
    .orderBy(asc(projectsView.createdAt))
    .limit(MAX_AUTO_MERGE_PROJECTS_PER_TICK);
  return rows.flatMap((row) => {
    const rule = ruleOf(row.metadata);
    if (rule) return [{ projectId: row.projectId, accountId: row.accountId, policy: rule, personal: [] }];
    const meta = (row.metadata ?? {}) as Record<string, unknown>;
    if (!resolveFeatureFlag({ experimental: meta.experimental }, 'review_automation')) return [];
    const personal = personalRulesInForce(meta);
    return personal.length > 0
      ? [{ projectId: row.projectId, accountId: row.accountId, policy: reviewPolicyOfMetadata(meta), personal }]
      : [];
  });
}

/**
 * One person's rule as stored now, with the workspace grace: null when the
 * flag is off, the workspace rule is on (then personal rules add nothing), or
 * the rule is gone or turned off.
 */
async function currentPersonalRule(projectId: string, ownerId: string, ruleId: string): Promise<{ rule: PersonalRule; graceMinutes: number } | null> {
  const [row] = await db.select({ metadata: projectsView.metadata }).from(projectsView).where(eq(projectsView.projectId, projectId)).limit(1);
  const meta = (row?.metadata ?? {}) as Record<string, unknown>;
  if (!row || !resolveFeatureFlag({ experimental: meta.experimental }, 'review_automation')) return null;
  const policy = reviewPolicyOfMetadata(meta);
  if (policy.auto_merge === 'low_risk') return null;
  const rule = personalRulesOf(meta, ownerId).find((r) => r.id === ruleId && r.enabled);
  return rule ? { rule, graceMinutes: policy.auto_merge_grace_minutes } : null;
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

/** Open changes stored as low risk, oldest first; with `startedBy`, only those whose origin session that person started. */
async function candidates(projectId: string, startedBy?: string): Promise<ChangeRequestRow[]> {
  return db
    .select()
    .from(changeRequests)
    .where(
      and(
        eq(changeRequests.projectId, projectId),
        eq(changeRequests.status, 'open'),
        isNotNull(changeRequests.headCommitSha),
        sql`${changeRequests.metadata} -> 'risk' ->> 'level' = 'low'`,
        startedBy
          ? sql`${changeRequests.originSessionId} in (select ${projectSessions.sessionId} from ${projectSessions}
              where ${projectSessions.projectId} = ${projectId} and ${projectSessions.createdBy} = ${startedBy})`
          : undefined,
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
  /** The person the pass merges as: the workspace rule's owner, or a personal rule's owner. */
  ownerId: string;
  actor: Actor;
  ownerName: string | null;
  budget: number;
  /** A personal pass: the owner's enabled rules. Absent for the workspace rule. */
  personalRules?: PersonalRule[];
}

/** What the step right before a merge reads and does; injected so the unit test can race it. */
export interface PreMergeDeps {
  isLeader: () => boolean;
  readRule: (projectId: string) => Promise<ReviewPolicy | null>;
  /** A personal rule as stored now (see {@link currentPersonalRule}). */
  readPersonalRule: (projectId: string, ownerId: string, ruleId: string) => Promise<{ rule: PersonalRule; graceMinutes: number } | null>;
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
  input: {
    pass: Pick<ProjectPass, 'project' | 'row' | 'actor' | 'ownerName'>;
    crId: string;
    headSha: string;
    now: Date;
    /** Set when a person's own rule (not the workspace rule) covers the change; `pass.actor` is its owner. */
    personal?: PersonalRuleInForce;
  },
  deps: PreMergeDeps,
): Promise<PreMergeOutcome> {
  const { pass, now, personal } = input;
  const projectId = pass.project.projectId;
  if (!deps.isLeader()) return { kind: 'stop' };
  let timing: Pick<ReviewPolicy, 'auto_merge_grace_minutes' | 'enabled_at'>;
  let auto: Record<string, unknown>;
  if (personal) {
    // The workspace rule turned on, or the person's rule changed: this pass ends.
    if (await deps.readRule(projectId)) return { kind: 'stop' };
    const now_ = await deps.readPersonalRule(projectId, personal.ownerId, personal.rule.id);
    if (!now_ || !samePersonalRule(now_.rule, personal.rule)) return { kind: 'stop' };
    // A person's own rule is theirs: losing the permission ends their pass, it never touches the workspace rule.
    if (!(await deps.ownerMayMerge(pass.actor, projectId))) return { kind: 'stop' };
    timing = { auto_merge_grace_minutes: now_.graceMinutes, enabled_at: now_.rule.created_at };
    auto = { enabled_by: personal.ownerId, rule: 'personal', rule_id: personal.rule.id, policy_hash: personalRuleHash(personal.ownerId, now_.rule, now_.graceMinutes) };
  } else {
    const rule = await deps.readRule(projectId);
    if (!rule || rule.enabled_by !== pass.project.policy.enabled_by || rule.enabled_at !== pass.project.policy.enabled_at) return { kind: 'stop' };
    if (!(await deps.ownerMayMerge(pass.actor, projectId))) {
      await deps.stopRule();
      return { kind: 'rule_stopped' };
    }
    // The fresh rule: a grace raised meanwhile applies now.
    timing = rule;
    auto = { enabled_by: rule.enabled_by, rule: 'workspace', policy_hash: autoMergePolicyHash(rule) };
  }
  const fresh = await deps.readChange(input.crId, projectId);
  if (!fresh) return { kind: 'skip', reason: 'not_open' };
  const verdict = autoMergeEligibility(fresh, timing, now);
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
      ...auto,
      enabled_by_name: pass.ownerName,
      risk_reasons: verdict.risk.reasons,
      head_sha: verdict.headSha,
      at: now.toISOString(),
    },
  });
  if (outcome.ok) return { kind: 'merged', headSha: verdict.headSha };
  return { kind: 'refused', headSha: verdict.headSha, status: outcome.status, code: outcome.code };
}

function samePersonalRule(a: PersonalRule, b: PersonalRule): boolean {
  return a.id === b.id && a.enabled === b.enabled && a.path_prefix === b.path_prefix && a.created_at === b.created_at && a.file_kinds.join(',') === b.file_kinds.join(',');
}

/** A short fingerprint of the personal rule a merge ran under. */
function personalRuleHash(ownerId: string, rule: PersonalRule, graceMinutes: number): string {
  const canonical = JSON.stringify(['personal', ownerId, rule.id, rule.path_prefix, rule.file_kinds, rule.created_at, graceMinutes, RISK_RULES_VERSION, AUTO_MERGE_DAILY_CAP]);
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

/** The files the change's current rating covers (merge base to rated head). Throws on a git failure. */
async function ratedFiles(row: ProjectRow, metadata: unknown, headSha: string): Promise<RiskFileChange[]> {
  const risk = storedRiskOf(metadata, headSha);
  if (!risk) return [];
  const project = await withProjectGitAuth(row);
  const repoPath = await refreshMirror(project, false);
  const raw = await runGit(['diff', '--raw', '-z', '--no-abbrev', '--no-renames', `${risk.base_sha}...${risk.head_sha}`], repoPath, false);
  return parseRawDiff(raw.stdout).map((c) => ({ path: c.path, status: c.status, oldMode: c.oldMode, newMode: c.newMode }));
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

  const ownRules = pass.personalRules ?? [];
  // A personal pass pre-checks with the owner's oldest rule; the rule that
  // covers the change sets the grace in mergeIfStillEligible.
  const timing = ownRules.length > 0
    ? { auto_merge_grace_minutes: pass.project.policy.auto_merge_grace_minutes, enabled_at: ownRules.map((r) => r.created_at).sort()[0] ?? null }
    : pass.project.policy;
  const verdict = autoMergeEligibility({ ...cr, metadata }, timing, now);
  if (!verdict.eligible) return `skip:${verdict.reason}`;
  if (loopGuardBlocks(await originOf(cr), now)) return 'skip:loop_guard';

  let personal: PersonalRuleInForce | undefined;
  if (ownRules.length > 0) {
    const files = await ratedFiles(pass.row, metadata, verdict.headSha);
    const rule = ownRules.find((r) => personalRuleCovers(r, files, pass.row.manifestPath ?? 'kortix.yaml'));
    if (!rule) return 'skip:outside_personal_rule';
    personal = { ownerId: pass.ownerId, rule };
  }

  const outcome = await mergeIfStillEligible(
    { pass, crId: cr.crId, headSha: verdict.headSha, now, ...(personal ? { personal } : {}) },
    {
      isLeader,
      readRule: currentRule,
      readPersonalRule: currentPersonalRule,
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

/** Run one pass's candidates until its budget is spent. Returns merges made. */
async function runPass(pass: ProjectPass, list: ChangeRequestRow[], now: Date, result: ReviewAutoMergeResult): Promise<number> {
  let merged = 0;
  for (const cr of list) {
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
      logger.warn('[review auto-merge] rule stopped: its owner can no longer merge', { projectId: pass.project.projectId, owner: pass.ownerId });
      break;
    } else {
      const reason = what.slice('skip:'.length);
      result.skipped[reason] = (result.skipped[reason] ?? 0) + 1;
    }
  }
  return merged;
}

/** The workspace rule's pass: as its owner, over every low-risk change. */
async function passWorkspace(project: RuleProject, row: ProjectRow, allowance: number, now: Date, result: ReviewAutoMergeResult): Promise<number> {
  const ownerId = project.policy.enabled_by!;
  const actor = actorForUser(ownerId, project.accountId, { mfaAal: 'aal2' });
  if (!(await ownerMayMerge(actor, project.projectId))) {
    await stopRule(project, now);
    result.stopped += 1;
    logger.warn('[review auto-merge] rule stopped: its owner can no longer merge', { projectId: project.projectId, owner: ownerId });
    return 0;
  }
  const ownerName = await displayNameOf(ownerId);
  // "Merged automatically · rule set by {name}" needs the name: without it, wait for the next tick.
  if (!ownerName) {
    result.skipped.owner_name_unknown = (result.skipped.owner_name_unknown ?? 0) + 1;
    return 0;
  }
  const pass: ProjectPass = { project, row, ownerId, actor, ownerName, budget: allowance };
  return runPass(pass, await candidates(project.projectId), now, result);
}

/**
 * Personal rules' passes (workspace rule off): one per owner, as that owner,
 * over the low-risk changes whose origin session the owner started. An owner
 * who cannot merge, or whose name is unknown, is skipped this tick; their
 * rules stay as they are.
 */
async function passPersonal(project: RuleProject, row: ProjectRow, allowance: number, now: Date, result: ReviewAutoMergeResult): Promise<number> {
  const byOwner = new Map<string, PersonalRule[]>();
  for (const { ownerId, rule } of project.personal) byOwner.set(ownerId, [...(byOwner.get(ownerId) ?? []), rule]);
  let merged = 0;
  for (const [ownerId, rules] of byOwner) {
    if (merged >= allowance) break;
    const actor = actorForUser(ownerId, project.accountId, { mfaAal: 'aal2' });
    if (!(await ownerMayMerge(actor, project.projectId))) {
      result.skipped.personal_owner_cannot_merge = (result.skipped.personal_owner_cannot_merge ?? 0) + 1;
      continue;
    }
    const ownerName = await displayNameOf(ownerId);
    if (!ownerName) {
      result.skipped.owner_name_unknown = (result.skipped.owner_name_unknown ?? 0) + 1;
      continue;
    }
    const pass: ProjectPass = { project, row, ownerId, actor, ownerName, budget: allowance - merged, personalRules: rules };
    merged += await runPass(pass, await candidates(project.projectId, ownerId), now, result);
  }
  return merged;
}

/** One project's pass. Returns merges made; `budget` bounds them. */
async function passProject(project: RuleProject, budget: number, now: Date, result: ReviewAutoMergeResult): Promise<number> {
  const row = (await loadProjectRow(project.projectId)) as ProjectRow | null;
  if (!row) return 0;
  const workspaceRule = project.policy.auto_merge === 'low_risk' && !!project.policy.enabled_by;
  if (!workspaceRule && project.personal.length === 0) return 0;
  // Only rated changes are candidates, and the Review list rates only what a
  // person loads: rate the rest here, so the rule keeps working while nobody
  // looks. The ratings land in the background; the next tick reads them.
  for (const crId of await openChangeRequestsWithOutdatedRisk(project.projectId)) {
    scheduleChangeRequestRisk(crId);
    result.rated += 1;
  }
  // One cap per project, the workspace rule and personal rules together.
  const allowance = Math.min(budget, autoMergeBudget(await autoMergedInWindow(project.projectId, now)));
  if (allowance === 0) {
    result.skipped.daily_cap = (result.skipped.daily_cap ?? 0) + 1;
    return 0;
  }
  return workspaceRule ? passWorkspace(project, row, allowance, now, result) : passPersonal(project, row, allowance, now, result);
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
