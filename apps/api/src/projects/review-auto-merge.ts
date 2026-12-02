/**
 * Auto-merge of low-risk proposed changes (change requests): the pure rules of
 * the `review-auto-merge` job (flag `review_automation`, policy
 * `review_policy.auto_merge = 'low_risk'`). No I/O here;
 * `review-auto-merge-tick.ts` reads the rows and merges.
 *
 * A change merges automatically only when ALL of these hold:
 *   - it is open and names a head commit;
 *   - no person acted on it: nobody asked for changes, reopened it, or undid
 *     its merge, and the dismiss rule never closed it;
 *   - nobody replied on its current head (`metadata.replies`, any mode, a
 *     comment send included); a new head pushed after the reply resets this;
 *   - its stored risk (`metadata.risk`) was computed for the current head,
 *     with the current rules, and says `low`, `ready`, not blocked;
 *   - a person's risk override for the current head (`metadata.risk_override`)
 *     is authoritative: anything but `low` stops it. A lowered override does
 *     not replace the computed rating: the merge rates the commits again;
 *   - the job has not already failed to merge this head (see
 *     {@link attemptBlocks}: a refusal is never retried on the same head; a
 *     host outage is retried at most {@link MAX_RETRYABLE_ATTEMPTS} times, no
 *     sooner than {@link RETRY_AFTER_MS} apart);
 *   - the grace period passed since the latest of: the change opened, the job
 *     first saw its current head, the reminder job saw a new head, and the rule
 *     was turned on;
 *   - the project merged fewer than {@link AUTO_MERGE_DAILY_CAP} changes
 *     automatically in the last 24 h;
 *   - the loop guard passes: a change whose session a `change_request`
 *     trigger started, where an automatic merge in the last 24 h fired that
 *     trigger, never merges automatically (and when the job cannot tell which
 *     merge fired it, it does not merge).
 *
 * The merge itself rates the exact commits again and refuses anything not low
 * (`CR_RISK_NOT_LOW`): the stored risk only picks candidates.
 */
import { createHash } from 'node:crypto';
import { RISK_RULES_VERSION, fileRiskReason, storedRiskOf, type RiskFileChange, type StoredChangeRisk } from './change-request-risk';
import { validRiskOverride } from './change-request-risk-override';
import { personalRulesOf, type PersonalRule } from './review-personal-rules';
import type { ReviewPolicy } from './review-policy';

/** At most this many automatic merges per project in any 24 h. Plan C6 (*estimate*). */
export const AUTO_MERGE_DAILY_CAP = 20;
export const AUTO_MERGE_CAP_WINDOW_MS = 24 * 60 * 60 * 1000;
/** An automatic merge that fired a `change_request` trigger blocks the changes that trigger's session opens, for this long. */
export const AUTO_MERGE_LOOP_WINDOW_MS = 24 * 60 * 60 * 1000;
/** A host outage on one head is tried again at most this many times in all. */
export const MAX_RETRYABLE_ATTEMPTS = 3;
export const RETRY_AFTER_MS = 30 * 60 * 1000;

/** When the job first saw a head of the change (`metadata.auto_merge_clock`). */
export interface AutoMergeClock {
  head_sha: string;
  seen_at: string;
}

/** The last failed automatic merge of a change (`metadata.auto_merge_attempt`). */
export interface AutoMergeAttempt {
  head_sha: string;
  at: string;
  /** The refusal code (C1), e.g. `MERGE_CONFLICT`, `CR_RISK_NOT_LOW`, `git_mirror_unavailable`. */
  code: string;
  status: number;
  /** Attempts on this head so far. */
  count: number;
  /** A host outage (502/503): may be tried again on the same head, a few times. */
  retryable: boolean;
}

/** The fields of a change request the rules read. */
export interface AutoMergeChange {
  status: string;
  createdAt: Date;
  headCommitSha: string | null;
  metadata: Record<string, unknown> | null;
}

export type AutoMergeSkip =
  | 'not_open'
  | 'no_head'
  | 'person_acted'
  | 'replied'
  | 'override_not_low'
  | 'failed_on_head'
  | 'risk_unknown'
  | 'not_low'
  | 'blocked'
  | 'not_ready'
  | 'grace';

export type AutoMergeEligibility =
  | { eligible: true; headSha: string; risk: StoredChangeRisk }
  | { eligible: false; reason: AutoMergeSkip };

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

function time(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

export function autoMergeClockOf(metadata: Record<string, unknown> | null): AutoMergeClock | null {
  const raw = record(metadata?.auto_merge_clock);
  if (!raw || typeof raw.head_sha !== 'string' || typeof raw.seen_at !== 'string') return null;
  return { head_sha: raw.head_sha, seen_at: raw.seen_at };
}

export function autoMergeAttemptOf(metadata: Record<string, unknown> | null): AutoMergeAttempt | null {
  const raw = record(metadata?.auto_merge_attempt);
  if (!raw || typeof raw.head_sha !== 'string' || typeof raw.at !== 'string' || typeof raw.code !== 'string') return null;
  return {
    head_sha: raw.head_sha,
    at: raw.at,
    code: raw.code,
    status: typeof raw.status === 'number' ? raw.status : 0,
    count: typeof raw.count === 'number' && raw.count > 0 ? raw.count : 1,
    retryable: raw.retryable === true,
  };
}

/**
 * The clock to store when the job looks at a change now, or null when the
 * stored one already names the current head. A head the job sees for the first
 * time starts its grace period now: the job cannot know when an earlier push
 * happened, so it never counts from before it looked.
 */
export function nextAutoMergeClock(change: Pick<AutoMergeChange, 'headCommitSha' | 'metadata'>, now: Date): AutoMergeClock | null {
  const head = change.headCommitSha;
  if (!head) return null;
  if (autoMergeClockOf(change.metadata)?.head_sha === head) return null;
  return { head_sha: head, seen_at: now.toISOString() };
}

/** A person decided something about this change; the rule leaves it to people from then on. */
export function personActed(metadata: Record<string, unknown> | null): boolean {
  const meta = metadata ?? {};
  if (Array.isArray(meta.requested_changes) && meta.requested_changes.length > 0) return true;
  if (typeof meta.reopened_at === 'string') return true;
  if (record(meta.auto_dismissed)) return true;
  if (record(meta.revert)) return true;
  return false;
}

/**
 * A person replied to the agent on this head (C5, `metadata.replies`): the
 * agent may be about to change it. A reply recorded without its head counts
 * for every head (fail closed).
 */
export function repliedOnHead(metadata: Record<string, unknown> | null, headSha: string): boolean {
  const replies = metadata?.replies;
  if (!Array.isArray(replies)) return false;
  return replies.some((entry) => {
    const head = record(entry)?.head_sha;
    return typeof head !== 'string' || head === headSha;
  });
}

/** The stored failure on this head stops another attempt now. */
export function attemptBlocks(attempt: AutoMergeAttempt | null, headSha: string, now: Date): boolean {
  if (!attempt || attempt.head_sha !== headSha) return false;
  if (!attempt.retryable) return true;
  if (attempt.count >= MAX_RETRYABLE_ATTEMPTS) return true;
  const at = time(attempt.at);
  return at === null || now.getTime() - at < RETRY_AFTER_MS;
}

/**
 * The time the grace period counts from (see the module comment), or null
 * when the job has not seen the current head yet: its grace has not started.
 */
export function graceAnchor(change: AutoMergeChange, policy: Pick<ReviewPolicy, 'enabled_at'>): Date | null {
  const clock = autoMergeClockOf(change.metadata);
  const seenAt = clock && clock.head_sha === change.headCommitSha ? time(clock.seen_at) : null;
  if (seenAt === null) return null;
  let latest = Math.max(change.createdAt.getTime(), seenAt);
  const consider = (ms: number | null) => {
    if (ms !== null && ms > latest) latest = ms;
  };
  consider(time(record(change.metadata?.review_clock)?.head_seen_at));
  consider(time(policy.enabled_at));
  return new Date(latest);
}

/** May the rule merge this change now (before the daily cap and the loop guard)? Pure. */
export function autoMergeEligibility(
  change: AutoMergeChange,
  policy: Pick<ReviewPolicy, 'auto_merge_grace_minutes' | 'enabled_at'>,
  now: Date,
): AutoMergeEligibility {
  if (change.status !== 'open') return { eligible: false, reason: 'not_open' };
  const headSha = change.headCommitSha;
  if (!headSha) return { eligible: false, reason: 'no_head' };
  if (personActed(change.metadata)) return { eligible: false, reason: 'person_acted' };
  if (repliedOnHead(change.metadata, headSha)) return { eligible: false, reason: 'replied' };
  const override = validRiskOverride(change.metadata, headSha);
  if (override && override.level !== 'low') return { eligible: false, reason: 'override_not_low' };
  if (attemptBlocks(autoMergeAttemptOf(change.metadata), headSha, now)) return { eligible: false, reason: 'failed_on_head' };
  const risk = storedRiskOf(change.metadata, headSha);
  if (!risk) return { eligible: false, reason: 'risk_unknown' };
  if (risk.level !== 'low') return { eligible: false, reason: 'not_low' };
  if (risk.blocked) return { eligible: false, reason: 'blocked' };
  if (!risk.ready) return { eligible: false, reason: 'not_ready' };
  const anchor = graceAnchor(change, policy);
  if (!anchor || now.getTime() - anchor.getTime() < policy.auto_merge_grace_minutes * 60_000) {
    return { eligible: false, reason: 'grace' };
  }
  return { eligible: true, headSha, risk };
}

/** Automatic merges the project may still make now. */
export function autoMergeBudget(mergedInWindow: number, cap = AUTO_MERGE_DAILY_CAP): number {
  return Math.max(0, cap - mergedInWindow);
}

/** Where the change's session came from, as far as the loop guard asks. */
export interface AutoMergeOrigin {
  /** `project_sessions.metadata.trigger_source` of the origin session; null for a person's session or no session. */
  triggerSource: string | null;
  /**
   * For a `change_request` trigger: when the change request whose merge fired
   * it was merged automatically; null when a person merged it; undefined when
   * the job could not find which change fired it.
   */
  firedByAutoMergeAt?: Date | null;
}

/** True when the loop guard stops an automatic merge of this change. Fails closed. */
export function loopGuardBlocks(origin: AutoMergeOrigin, now: Date): boolean {
  if (origin.triggerSource !== 'change_request') return false;
  if (origin.firedByAutoMergeAt === undefined) return true;
  if (origin.firedByAutoMergeAt === null) return false;
  return now.getTime() - origin.firedByAutoMergeAt.getTime() < AUTO_MERGE_LOOP_WINDOW_MS;
}

/** The failure record to store after a refused merge of `headSha`. */
export function nextAutoMergeAttempt(
  previous: AutoMergeAttempt | null,
  headSha: string,
  refusal: { status: number; code: string },
  now: Date,
): AutoMergeAttempt {
  const count = previous && previous.head_sha === headSha ? previous.count + 1 : 1;
  return {
    head_sha: headSha,
    at: now.toISOString(),
    code: refusal.code,
    status: refusal.status,
    count,
    retryable: refusal.status === 502 || refusal.status === 503,
  };
}

/** A short fingerprint of the rule a merge ran under (stored in `metadata.auto.policy_hash`). */
export function autoMergePolicyHash(policy: Pick<ReviewPolicy, 'auto_merge' | 'auto_merge_grace_minutes' | 'enabled_by' | 'enabled_at'>): string {
  const canonical = JSON.stringify([
    policy.auto_merge,
    policy.auto_merge_grace_minutes,
    policy.enabled_by ?? null,
    policy.enabled_at ?? null,
    RISK_RULES_VERSION,
    AUTO_MERGE_DAILY_CAP,
  ]);
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

/** One person's enabled `auto_merge_path` rule (review v2 C8). */
export interface PersonalRuleInForce {
  ownerId: string;
  rule: PersonalRule;
}

/**
 * The enabled personal rules of a project, by owner. Empty while the workspace
 * rule is on: then personal rules add nothing. Pure.
 */
export function personalRulesInForce(metadata: unknown): PersonalRuleInForce[] {
  const policy = record(record(metadata)?.review_policy);
  if (!policy || policy.auto_merge === 'low_risk') return [];
  const personal = record(policy.personal);
  if (!personal) return [];
  return Object.keys(personal)
    .sort()
    .flatMap((ownerId) => personalRulesOf(metadata, ownerId).filter((rule) => rule.enabled).map((rule) => ({ ownerId, rule })));
}

function extensionOf(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1) : '';
}

/**
 * The rule covers the whole change: at least one file, every file added or
 * changed (no deletion) inside its folder, of a kind it lists, and plain
 * content by the risk engine's rules. Pure.
 */
export function personalRuleCovers(rule: PersonalRule, files: readonly RiskFileChange[], manifestPath = 'kortix.yaml'): boolean {
  if (!rule.enabled || files.length === 0) return false;
  const prefix = rule.path_prefix.endsWith('/') ? rule.path_prefix : `${rule.path_prefix}/`;
  const kinds = new Set(rule.file_kinds.map((kind) => kind.toLowerCase()));
  return files.every(
    (file) =>
      file.status !== 'D' &&
      file.path.startsWith(prefix) &&
      kinds.has(extensionOf(file.path)) &&
      fileRiskReason(file, manifestPath) === null,
  );
}
