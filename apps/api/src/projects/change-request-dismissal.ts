/**
 * Why a person dismissed a change, and the rule Kortix suggests from it
 * (review v2 C7).
 *
 * The close route takes an optional `reason` and `note`. They are stored with
 * the close in one statement: `metadata.dismissal = { reason, note, by, at,
 * scope }`. `scope` is what the change touched, computed at dismiss time from
 * its rated commits: the top-level folder all its files share, their file
 * kinds, and whether every file is content (the risk engine's low allow-list).
 *
 * When the same person has dismissed at least {@link SUGGESTION_THRESHOLD}
 * content-only changes in one top-level folder with reason
 * `agent_could_merge`, the close answers a `suggestion`: a personal rule that
 * merges such changes automatically for them. Never for code, secrets, grants,
 * files that steer an agent, or `kortix.yaml`: those are never content.
 */
import { changeRequests } from '@kortix/db';
import { and, desc, eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { logger } from '../lib/logger';
import { parseRawDiff } from './git/commits';
import { refreshMirror, runGit } from './git/mirror';
import type { GitBackedProject } from './git/types';
import { withProjectGitAuth } from './lib/git';
import { readPersonalRules } from './review-personal-rules';
import { fileRiskReason, storedRiskOf, type RiskFileChange, type StoredChangeRisk } from './change-request-risk';

export const DISMISS_REASONS = ['agent_could_merge', 'not_my_area', 'duplicate', 'not_wanted'] as const;
export type DismissReason = (typeof DISMISS_REASONS)[number];
export const DISMISS_NOTE_MAX = 500;
export const SUGGESTION_THRESHOLD = 3;
/** Dismissals read when the suggestion is computed (newest first). */
const SUGGESTION_SCAN_LIMIT = 200;

export interface DismissalScope {
  /** The top-level folder every changed file is in, without a slash; null when the files are at the root or in several folders. */
  top_folder: string | null;
  /** File extensions, lowercase, sorted. */
  file_kinds: string[];
  /** Every file is content and no high reason exists. */
  content_only: boolean;
}

export interface StoredDismissal {
  reason: DismissReason | null;
  note: string | null;
  by: string;
  at: string;
  scope?: DismissalScope;
}

export interface RuleSuggestion {
  kind: 'auto_merge_path';
  path_prefix: string;
  file_kinds: string[];
  count: number;
}

export type DismissInput = { ok: true; reason: DismissReason | null; note: string | null } | { ok: false; error: string };

/** Validate `{ reason?, note? }` of a dismiss. Pure. */
export function parseDismissInput(body: Record<string, unknown>): DismissInput {
  let reason: DismissReason | null = null;
  if (body.reason !== undefined && body.reason !== null) {
    if (!DISMISS_REASONS.includes(body.reason as DismissReason)) {
      return { ok: false, error: `\`reason\` must be one of ${DISMISS_REASONS.join(', ')}` };
    }
    reason = body.reason as DismissReason;
  }
  if (body.note !== undefined && body.note !== null && typeof body.note !== 'string') return { ok: false, error: '`note` must be a string' };
  const note = typeof body.note === 'string' ? body.note.trim() : '';
  if (note.length > DISMISS_NOTE_MAX) return { ok: false, error: `\`note\` has ${note.length} characters; the limit is ${DISMISS_NOTE_MAX}` };
  return { ok: true, reason, note: note || null };
}

const HIGH = new Set(['governed_manifest', 'grant_change', 'secret_found', 'scan_incomplete']);

function extensionOf(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1) : '';
}

/** What a change touched, from its changed files and its stored rating. Pure. */
export function dismissalScope(files: readonly RiskFileChange[], risk: StoredChangeRisk | null, manifestPath: string): DismissalScope {
  const folders = new Set(files.map((file) => (file.path.includes('/') ? file.path.slice(0, file.path.indexOf('/')) : '')));
  const folder = folders.size === 1 ? [...folders][0]! : '';
  const kinds = [...new Set(files.map((file) => extensionOf(file.path)).filter(Boolean))].sort();
  const contentOnly =
    files.length > 0 &&
    risk !== null &&
    !risk.reasons.some((reason) => HIGH.has(reason.code)) &&
    files.every((file) => file.status !== 'D' && fileRiskReason(file, manifestPath) === null);
  return { top_folder: folder || null, file_kinds: kinds, content_only: contentOnly };
}

/**
 * The suggestion for `current` given the person's dismissals with reason
 * `agent_could_merge` (including `current`), or null. `coveredPrefixes` are the
 * person's existing rules: a folder one of them covers is not suggested again. Pure.
 */
export function ruleSuggestion(
  current: DismissalScope | undefined,
  dismissals: readonly DismissalScope[],
  coveredPrefixes: readonly string[] = [],
): RuleSuggestion | null {
  if (!current?.content_only || !current.top_folder) return null;
  const prefix = `${current.top_folder}/`;
  if (coveredPrefixes.some((covered) => prefix.startsWith(covered))) return null;
  const same = dismissals.filter((scope) => scope.content_only && scope.top_folder === current.top_folder);
  if (same.length < SUGGESTION_THRESHOLD) return null;
  const kinds = [...new Set(same.flatMap((scope) => scope.file_kinds))].sort();
  if (kinds.length === 0) return null;
  return { kind: 'auto_merge_path', path_prefix: prefix, file_kinds: kinds, count: same.length };
}

/** A stored scope in the shape {@link DismissalScope}, or undefined. Pure. */
export function scopeOf(value: unknown): DismissalScope | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  return {
    top_folder: typeof raw.top_folder === 'string' && raw.top_folder ? raw.top_folder : null,
    file_kinds: Array.isArray(raw.file_kinds) ? raw.file_kinds.filter((kind): kind is string => typeof kind === 'string') : [],
    content_only: raw.content_only === true,
  };
}

/**
 * The scope of a change from the commits its latest rating covers. Undefined
 * when it has no rating or git fails: such a dismissal never counts towards a
 * suggestion.
 */
export async function loadDismissalScope(project: GitBackedProject, metadata: unknown): Promise<DismissalScope | undefined> {
  const risk = storedRiskOf(metadata, null);
  if (!risk) return undefined;
  try {
    const repoPath = await refreshMirror(project, false);
    const raw = await runGit(['diff', '--raw', '-z', '--no-abbrev', '--no-renames', `${risk.base_sha}...${risk.head_sha}`], repoPath, false);
    const files: RiskFileChange[] = parseRawDiff(raw.stdout).map((change) => ({
      path: change.path,
      status: change.status,
      oldMode: change.oldMode,
      newMode: change.newMode,
    }));
    return dismissalScope(files, risk, project.manifestPath);
  } catch (error) {
    logger.warn('[review] dismissal scope unavailable', { error: error instanceof Error ? error.message : String(error) });
    return undefined;
  }
}

/** The scopes of the person's `agent_could_merge` dismissals in this project, newest first. */
export async function agentCouldMergeScopes(projectId: string, userId: string): Promise<DismissalScope[]> {
  const rows = await db
    .select({ scope: sql<unknown>`${changeRequests.metadata} -> 'dismissal' -> 'scope'` })
    .from(changeRequests)
    .where(
      and(
        eq(changeRequests.projectId, projectId),
        eq(changeRequests.status, 'closed'),
        sql`${changeRequests.metadata} -> 'dismissal' ->> 'reason' = 'agent_could_merge'`,
        sql`${changeRequests.metadata} -> 'dismissal' ->> 'by' = ${userId}`,
      ),
    )
    .orderBy(desc(changeRequests.closedAt))
    .limit(SUGGESTION_SCAN_LIMIT);
  return rows.flatMap((row) => {
    const scope = scopeOf(row.scope);
    return scope ? [scope] : [];
  });
}

/** The dismissal to store with a close, or null when the person gave neither a reason nor a note. */
export async function dismissalOf(
  project: Parameters<typeof withProjectGitAuth>[0],
  cr: { metadata: unknown },
  input: { reason: DismissReason | null; note: string | null },
  by: string,
  now = new Date(),
): Promise<StoredDismissal | null> {
  if (!input.reason && !input.note) return null;
  const scope = input.reason === 'agent_could_merge' ? await loadDismissalScope(await withProjectGitAuth(project), cr.metadata) : undefined;
  return { reason: input.reason, note: input.note, by, at: now.toISOString(), ...(scope ? { scope } : {}) };
}

/** The rule to suggest after `dismissal` was stored, or null. Never throws: a failed read suggests nothing. */
export async function suggestionAfterDismiss(projectId: string, userId: string, dismissal: StoredDismissal): Promise<RuleSuggestion | null> {
  if (dismissal.reason !== 'agent_could_merge' || !dismissal.scope?.content_only) return null;
  try {
    const [scopes, rules] = await Promise.all([agentCouldMergeScopes(projectId, userId), readPersonalRules(projectId, userId)]);
    return ruleSuggestion(dismissal.scope, scopes, (rules ?? []).map((rule) => rule.path_prefix));
  } catch (error) {
    logger.warn('[review] rule suggestion failed', { error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}
