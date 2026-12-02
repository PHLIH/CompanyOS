/**
 * Change Requests — Kortix-native PR layer.
 *
 * The CR is metadata that proposes merging `head_ref` into `base_ref` for a
 * project. All underlying git work goes through `./git.ts`, which talks to
 * whichever backend the project's repo URL points to (GitHub, GitLab,
 * plain git). The CR system is therefore backend-agnostic — the
 * review UI lives in Kortix even when the repo is hosted elsewhere.
 *
 * v1 is intentionally minimal: status (open / merged / closed), head/base
 * refs, an auto-refreshed head_commit_sha. No reviews, no comments, no
 * mirrored commit history — git remains the source of truth for who changed
 * what.
 */

import { type SQL, and, asc, desc, eq, gt, inArray, lt, ne, sql } from 'drizzle-orm';
import type { ChangeRequest } from '@kortix/api-contract';
import { changeRequests } from '@kortix/db';
import { db } from '../shared/db';
import { isUniqueViolation } from '../shared/postgres-errors';
import { type TransitionResult, transitionStatus } from '../shared/status-transition';
import { isUuid } from '../shared/validate';

type ChangeRequestStatus = 'open' | 'merged' | 'closed';

/** The list route's page size: the default, and the ceiling above which it
 *  answers 400. The unbounded list measured 565 KB on prod (KRTX-1727). */
export const CHANGE_REQUEST_LIST_DEFAULT_LIMIT = 50;
export const CHANGE_REQUEST_LIST_MAX_LIMIT = 500;

type ChangeRequestRow = typeof changeRequests.$inferSelect;

/** A change request by its two names: the id and the number people read. */
export interface ChangeRequestRef {
  cr_id: string;
  number: number;
}

export function serializeChangeRequest(
  row: ChangeRequestRow,
  supersededBy: ChangeRequestRef | null = null,
): ChangeRequest {
  return {
    cr_id: row.crId,
    account_id: row.accountId,
    project_id: row.projectId,
    number: row.number,
    title: row.title,
    description: row.description,
    base_ref: row.baseRef,
    head_ref: row.headRef,
    status: row.status,
    head_commit_sha: row.headCommitSha,
    base_commit_sha: row.baseCommitSha,
    origin_session_id: row.originSessionId,
    created_by: row.createdBy,
    merged_at: row.mergedAt?.toISOString() ?? null,
    merged_by: row.mergedBy,
    merge_commit_sha: row.mergeCommitSha,
    closed_at: row.closedAt?.toISOString() ?? null,
    closed_by: row.closedBy,
    superseded_by: supersededBy,
    metadata: row.metadata ?? {},
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
    ...undoFieldsOf(row.metadata, row.status),
  };
}

function objectOrNull(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

/**
 * The merge's undo state, as top-level fields (review system C2). `reverted_*`
 * are set only while the merge stays undone: merging it again clears them.
 * `metadata.revert` holds the latest undo and its merge-again; a second undo
 * replaces it. `auto_dismissed` shows only on a closed row: a merge that
 * followed the dismissal wins.
 */
export function undoFieldsOf(metadata: Record<string, unknown> | null | undefined, status?: string): Pick<
  ChangeRequest,
  'reverted_at' | 'reverted_by' | 'revert_commit_sha' | 'landed_via' | 'auto_merged' | 'auto_dismissed'
> {
  const revert = activeRevertOf(metadata);
  const auto = objectOrNull(metadata?.auto);
  const enabledBy = stringOrNull(auto?.enabled_by);
  const dismissed = objectOrNull(metadata?.auto_dismissed);
  const dismissedAt = stringOrNull(dismissed?.at);
  const afterDays = dismissed?.after_days;
  return {
    auto_dismissed:
      (status === undefined || status === 'closed') && dismissedAt && typeof afterDays === 'number' && Number.isFinite(afterDays)
        ? { at: dismissedAt, after_days: afterDays }
        : null,
    reverted_at: revert?.at ?? null,
    reverted_by: revert?.by ?? null,
    revert_commit_sha: revert?.commit_sha ?? null,
    landed_via: stringOrNull(metadata?.landed_via),
    auto_merged: enabledBy ? { enabled_by: enabledBy, enabled_by_name: stringOrNull(auto?.enabled_by_name) } : null,
  };
}

/** `metadata.revert` as stored by an undo (C2). */
export interface StoredRevert {
  at: string;
  by: string | null;
  commit_sha: string;
  reapplied_at?: string;
  reapplied_by?: string;
  reapply_commit_sha?: string;
}

/** The stored undo, whether or not it was merged again since; null when the merge was never undone. */
export function storedRevertOf(metadata: Record<string, unknown> | null | undefined): StoredRevert | null {
  const revert = objectOrNull(metadata?.revert);
  const at = stringOrNull(revert?.at);
  const commitSha = stringOrNull(revert?.commit_sha);
  if (!revert || !at || !commitSha) return null;
  return {
    at,
    by: stringOrNull(revert.by),
    commit_sha: commitSha,
    ...(stringOrNull(revert.reapplied_at) ? { reapplied_at: revert.reapplied_at as string } : {}),
    ...(stringOrNull(revert.reapplied_by) ? { reapplied_by: revert.reapplied_by as string } : {}),
    ...(stringOrNull(revert.reapply_commit_sha) ? { reapply_commit_sha: revert.reapply_commit_sha as string } : {}),
  };
}

/** The undo in force: stored and not merged again since. */
export function activeRevertOf(metadata: Record<string, unknown> | null | undefined): StoredRevert | null {
  const revert = storedRevertOf(metadata);
  return revert && !revert.reapplied_at ? revert : null;
}

export interface ListChangeRequestsForProjectOptions {
  status?: ChangeRequestStatus | 'all';
  /**
   * Scope to one session's change requests. The "outcome" cards used to fetch
   * every change request in the project, every 60s, per open session thread,
   * just to filter down to the ones that session opened (measured on prod:
   * 565KB body for the unfiltered list). This does the filtering at the
   * source instead.
   */
  originSessionId?: string;
  /** Default CHANGE_REQUEST_LIST_DEFAULT_LIMIT. The route refuses a value
   *  above CHANGE_REQUEST_LIST_MAX_LIMIT; this clamps as a second line. */
  limit?: number;
  /** A previous page's `next_cursor`: the rows numbered below it. */
  cursor?: number;
  /** The caller's read filter (`ProjectReadView.where`); absent reads every row. */
  visibleTo?: SQL;
}

/** A list cursor is the number of the last row of the page (rows are unique by
 *  (project_id, number), newest first). Null for anything else. */
export function decodeChangeRequestCursor(raw: string): number | null {
  if (!/^[1-9]\d{0,9}$/.test(raw)) return null;
  const number = Number(raw);
  return number <= 2_147_483_647 ? number : null;
}

/** The `GET /:projectId/change-requests` list query, extracted so it is
 *  unit-testable against a real Postgres without going through HTTP/auth.
 *  One keyset page by `number`, newest first. */
export async function listChangeRequestsForProject(
  projectId: string,
  options: ListChangeRequestsForProjectOptions = {},
): Promise<{ change_requests: ChangeRequest[]; next_cursor: string | null }> {
  const whereClauses = [eq(changeRequests.projectId, projectId)];
  if (options.status && options.status !== 'all') {
    whereClauses.push(eq(changeRequests.status, options.status));
  }
  if (options.originSessionId) {
    whereClauses.push(eq(changeRequests.originSessionId, options.originSessionId));
  }
  if (options.cursor != null) {
    whereClauses.push(lt(changeRequests.number, options.cursor));
  }
  if (options.visibleTo) whereClauses.push(options.visibleTo);
  const limit = Math.min(
    options.limit ?? CHANGE_REQUEST_LIST_DEFAULT_LIMIT,
    CHANGE_REQUEST_LIST_MAX_LIMIT,
  );
  const rows = await db
    .select()
    .from(changeRequests)
    .where(and(...whereClauses))
    .orderBy(desc(changeRequests.number))
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  const replaced = await supersededByFor(projectId, page, options.visibleTo);
  return {
    change_requests: page.map((row) => serializeChangeRequest(row, replaced.get(row.crId) ?? null)),
    next_cursor: rows.length > limit ? String(page[page.length - 1].number) : null,
  };
}

/**
 * The request that replaced each closed one: the next request opened for the
 * same branch. An agent revises its work by closing #2 and opening #3 on the
 * same session branch, and #2 read only "Closed" (KRTX-3031). Derived, not
 * stored, so requests replaced before this shipped name theirs too. A merged
 * request is never superseded, and a replacement outside `visibleTo` (the
 * caller's read filter) is never named.
 */
export async function supersededByFor(
  projectId: string,
  rows: readonly ChangeRequestRow[],
  visibleTo?: SQL,
): Promise<Map<string, ChangeRequestRef>> {
  const closed = rows.filter((row) => row.status === 'closed');
  if (closed.length === 0) return new Map();
  const later = await db
    .select({ crId: changeRequests.crId, number: changeRequests.number, headRef: changeRequests.headRef })
    .from(changeRequests)
    .where(
      and(
        eq(changeRequests.projectId, projectId),
        inArray(changeRequests.headRef, [...new Set(closed.map((row) => row.headRef))]),
        gt(changeRequests.number, Math.min(...closed.map((row) => row.number))),
        visibleTo,
      ),
    )
    .orderBy(asc(changeRequests.number));
  const replaced = new Map<string, ChangeRequestRef>();
  for (const row of closed) {
    const next = later.find((cr) => cr.headRef === row.headRef && cr.number > row.number);
    if (next) replaced.set(row.crId, { cr_id: next.crId, number: next.number });
  }
  return replaced;
}

/**
 * The status writes of a change request. Each is one compare-and-set
 * (`shared/status-transition.ts`), so a merge, a close and a reopen that race
 * cannot leave a merged request `closed` or `open`:
 *
 *   - `merge` may leave `closed`: the git merge already landed on the base
 *     branch when the row is written, and git is the truth. A close that
 *     raced the merge loses to it.
 *   - `autoMerge` (the auto-merge job) leaves `open` only: a person who
 *     dismissed the change meanwhile wins, and the job never merges it.
 *   - `close` leaves `open` only. A merged request is never closed.
 *   - `reopen` leaves `closed` only. A merged request is never reopened.
 */
export const CHANGE_REQUEST_TRANSITIONS = {
  merge: { from: ['open', 'closed'], to: 'merged' },
  autoMerge: { from: ['open'], to: 'merged' },
  close: { from: ['open'], to: 'closed' },
  reopen: { from: ['closed'], to: 'open' },
} as const satisfies Record<string, { from: readonly ChangeRequestStatus[]; to: ChangeRequestStatus }>;

/**
 * Record a merge that landed. Lost race: another merge recorded it first.
 * `metadataPatch` merges its keys into the row's metadata inside the same
 * UPDATE (`secret_override`, `secret_scan_skipped`), so a concurrent write of
 * another key (`requested_changes`) is never lost.
 */
export function recordChangeRequestMerge(
  crId: string,
  set: Pick<
    typeof changeRequests.$inferInsert,
    'mergedAt' | 'mergedBy' | 'mergeCommitSha' | 'headCommitSha' | 'baseCommitSha'
  >,
  metadataPatch?: Record<string, unknown>,
  /** `true` for the auto-merge job: the row must still be `open` (`CHANGE_REQUEST_TRANSITIONS.autoMerge`). */
  automated = false,
): Promise<TransitionResult<ChangeRequestRow>> {
  const metadata = metadataPatch
    ? { metadata: sql`coalesce(${changeRequests.metadata}, '{}'::jsonb) || ${JSON.stringify(metadataPatch)}::jsonb` }
    : {};
  const transition = automated ? CHANGE_REQUEST_TRANSITIONS.autoMerge : CHANGE_REQUEST_TRANSITIONS.merge;
  return transitionStatus(changeRequests, changeRequests.status, transition, {
    where: eq(changeRequests.crId, crId),
    set: { ...set, ...metadata, closedAt: null, closedBy: null, updatedAt: new Date() },
  });
}

/** `metadata || patch` in the UPDATE itself: keys written meanwhile are kept. */
function metadataMerge(patch: Record<string, unknown>): SQL {
  return sql`coalesce(${changeRequests.metadata}, '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb`;
}

/**
 * Close an open request. Lost race: it is merged or closed already.
 * `metadataPatch` merges its keys into the row's metadata in the same UPDATE
 * (`auto_dismissed` from the dismiss job).
 */
export function closeChangeRequest(
  crId: string,
  closedBy: string,
  metadataPatch?: Record<string, unknown>,
): Promise<TransitionResult<ChangeRequestRow>> {
  const now = new Date();
  return transitionStatus(changeRequests, changeRequests.status, CHANGE_REQUEST_TRANSITIONS.close, {
    where: eq(changeRequests.crId, crId),
    set: { closedAt: now, closedBy, updatedAt: now, ...(metadataPatch ? { metadata: metadataMerge(metadataPatch) } : {}) },
  });
}

/**
 * Reopen a closed request. Lost race: it is open or merged. Stamps
 * `metadata.reopened_at` in the same UPDATE: the review reminder clock reads it.
 * Drops `metadata.dismissal` (review v2 C7): the person took the dismissal
 * back, so its reason no longer counts towards a rule suggestion.
 */
export function reopenChangeRequest(crId: string): Promise<TransitionResult<ChangeRequestRow>> {
  const now = new Date();
  return transitionStatus(changeRequests, changeRequests.status, CHANGE_REQUEST_TRANSITIONS.reopen, {
    where: eq(changeRequests.crId, crId),
    set: {
      closedAt: null,
      closedBy: null,
      updatedAt: now,
      metadata: sql`(coalesce(${changeRequests.metadata}, '{}'::jsonb) - 'dismissal') || ${JSON.stringify({ reopened_at: now.toISOString() })}::jsonb`,
    },
  });
}

/** The most open requests on one base a merge checks for carried work. */
const LANDED_CHECK_LIMIT = 200;

/**
 * Marks merged every other open request on `baseRef` whose head the merge
 * carried into the base, and returns them (KRTX-3371). Merging the top of a
 * stack fast-forwards the base past every request below it; those stayed
 * `open` forever. `resolveLanded` maps each head ref that landed to its tip.
 * The update is guarded on `status = 'open'`, so a request closed or merged
 * meanwhile keeps its own outcome.
 */
export async function markChangeRequestsLanded(input: {
  projectId: string;
  baseRef: string;
  exceptCrId: string;
  mergedBy: string | null;
  merge: { merge_commit_sha: string; base_sha_before: string };
  resolveLanded: (headRefs: string[]) => Promise<Map<string, string>>;
}): Promise<ChangeRequestRef[]> {
  const open = await db
    .select({ crId: changeRequests.crId, number: changeRequests.number, headRef: changeRequests.headRef })
    .from(changeRequests)
    .where(
      and(
        eq(changeRequests.projectId, input.projectId),
        eq(changeRequests.baseRef, input.baseRef),
        eq(changeRequests.status, 'open'),
        ne(changeRequests.crId, input.exceptCrId),
      ),
    )
    .orderBy(asc(changeRequests.number))
    .limit(LANDED_CHECK_LIMIT);
  if (open.length === 0) return [];
  const landed = await input.resolveLanded([...new Set(open.map((row) => row.headRef))]);
  const reverted = await revertedHeadShas(input.projectId, input.baseRef);
  const marked: ChangeRequestRef[] = [];
  for (const row of open) {
    const tip = landed.get(row.headRef);
    if (!tip) continue;
    // Its commits are in the base's history only because an undone merge
    // put them there: the files are gone, so the request did not land.
    if (reverted.has(tip)) continue;
    const [updated] = await db
      .update(changeRequests)
      .set({
        status: 'merged',
        mergedAt: new Date(),
        mergedBy: input.mergedBy,
        mergeCommitSha: input.merge.merge_commit_sha,
        headCommitSha: tip,
        baseCommitSha: input.merge.base_sha_before,
        // The request whose merge carried it. Undo refuses a carried row
        // (`REVERT_NOT_ATTRIBUTABLE`): its own commits are not one range.
        metadata: sql`coalesce(${changeRequests.metadata}, '{}'::jsonb) || ${JSON.stringify({ landed_via: input.exceptCrId })}::jsonb`,
        updatedAt: new Date(),
      })
      .where(and(eq(changeRequests.crId, row.crId), eq(changeRequests.status, 'open')))
      .returning({ crId: changeRequests.crId, number: changeRequests.number });
    if (updated) marked.push({ cr_id: updated.crId, number: updated.number });
  }
  return marked;
}

/** The head commits of the merged requests on `baseRef` whose merge is undone now. */
async function revertedHeadShas(projectId: string, baseRef: string): Promise<Set<string>> {
  const rows = await db
    .select({ headCommitSha: changeRequests.headCommitSha, metadata: changeRequests.metadata })
    .from(changeRequests)
    .where(
      and(
        eq(changeRequests.projectId, projectId),
        eq(changeRequests.baseRef, baseRef),
        eq(changeRequests.status, 'merged'),
        sql`jsonb_typeof(${changeRequests.metadata}->'revert') = 'object'`,
      ),
    );
  return new Set(
    rows.filter((row) => row.headCommitSha && activeRevertOf(row.metadata)).map((row) => row.headCommitSha as string),
  );
}

/** An undo or a merge-again in flight holds `metadata.revert_pending`; a claim older than this is abandoned. */
const REVERT_CLAIM_STALE_SECONDS = 120;

export type RevertOperation = 'revert' | 'reapply';

/**
 * Claim a merged request for one undo (`revert`) or merge-again (`reapply`):
 * one compare-and-set on its metadata, so two clicks cannot both push an
 * inverse commit. `revert` needs no undo in force; `reapply` needs one.
 * Null: the row is not in that state, or another claim holds it. The caller
 * re-reads the row to say which.
 */
export async function claimChangeRequestRevert(
  crId: string,
  op: RevertOperation,
  by: string,
  at: string,
): Promise<ChangeRequestRow | null> {
  const revert = sql`${changeRequests.metadata}->'revert'`;
  // coalesce: on a row never undone `->'revert'` is NULL, and NOT NULL would drop the row.
  const undone = sql`coalesce(jsonb_typeof(${revert}) = 'object' and not (${revert} ? 'reapplied_at'), false)`;
  const [row] = await db
    .update(changeRequests)
    .set({
      metadata: sql`coalesce(${changeRequests.metadata}, '{}'::jsonb) || ${JSON.stringify({ revert_pending: { op, by, at } })}::jsonb`,
    })
    .where(
      and(
        eq(changeRequests.crId, crId),
        eq(changeRequests.status, 'merged'),
        sql`(${changeRequests.metadata}->'revert_pending' is null
          or (case when ${changeRequests.metadata}->'revert_pending'->>'at' ~ '^\d{4}-\d{2}-\d{2}T'
                   then (${changeRequests.metadata}->'revert_pending'->>'at')::timestamptz
                   else '-infinity'::timestamptz end) < now() - ${sql.raw(`interval '${REVERT_CLAIM_STALE_SECONDS} seconds'`)})`,
        op === 'revert' ? sql`not ${undone}` : undone,
      ),
    )
    .returning();
  return row ?? null;
}

/** An undo or merge-again in flight, as `claimChangeRequestRevert` stored it. */
export interface PendingRevert {
  op: RevertOperation;
  by: string;
  at: string;
  /** The inverse commit, written before its push (`setPendingRevertCommit`). */
  commit_sha: string | null;
}

export function pendingRevertOf(metadata: Record<string, unknown> | null | undefined): PendingRevert | null {
  const pending = objectOrNull(metadata?.revert_pending);
  const op = pending?.op;
  const at = stringOrNull(pending?.at);
  if (!pending || (op !== 'revert' && op !== 'reapply') || !at) return null;
  return { op, at, by: stringOrNull(pending.by) ?? '', commit_sha: stringOrNull(pending.commit_sha) };
}

/** Name the inverse commit on the claim at `claimAt` before it is pushed, so a lost answer can be recovered. */
export async function setPendingRevertCommit(crId: string, claimAt: string, commitSha: string): Promise<void> {
  await db
    .update(changeRequests)
    .set({ metadata: sql`jsonb_set(${changeRequests.metadata}, '{revert_pending,commit_sha}', to_jsonb(${commitSha}::text))` })
    .where(and(eq(changeRequests.crId, crId), sql`${changeRequests.metadata}->'revert_pending'->>'at' = ${claimAt}`));
}

/** The merged requests whose commits `crId`'s merge carried (`metadata.landed_via`). */
export async function changeRequestsCarriedBy(projectId: string, crId: string): Promise<number[]> {
  const rows = await db
    .select({ number: changeRequests.number })
    .from(changeRequests)
    .where(
      and(
        eq(changeRequests.projectId, projectId),
        eq(changeRequests.status, 'merged'),
        sql`${changeRequests.metadata}->>'landed_via' = ${crId}`,
      ),
    )
    .orderBy(asc(changeRequests.number));
  return rows.map((row) => row.number);
}

/** Drop a claim this caller holds (the git step failed). */
export async function releaseChangeRequestRevert(crId: string, at: string): Promise<void> {
  await db
    .update(changeRequests)
    .set({ metadata: sql`${changeRequests.metadata} - 'revert_pending'` })
    .where(and(eq(changeRequests.crId, crId), sql`${changeRequests.metadata}->'revert_pending'->>'at' = ${at}`));
}

/**
 * Record the undo or the merge-again the claim at `at` pushed, and drop the
 * claim, in one statement. Status stays `merged`.
 */
export async function recordChangeRequestRevert(
  crId: string,
  op: RevertOperation,
  claimAt: string,
  entry: { by: string; commitSha: string },
): Promise<ChangeRequestRow | null> {
  const now = new Date().toISOString();
  const metadata =
    op === 'revert'
      ? sql`(${changeRequests.metadata} - 'revert_pending') || ${JSON.stringify({ revert: { at: now, by: entry.by, commit_sha: entry.commitSha } })}::jsonb`
      : sql`(${changeRequests.metadata} - 'revert_pending') || jsonb_build_object('revert', coalesce(${changeRequests.metadata}->'revert', '{}'::jsonb) || ${JSON.stringify({ reapplied_at: now, reapplied_by: entry.by, reapply_commit_sha: entry.commitSha })}::jsonb)`;
  const [row] = await db
    .update(changeRequests)
    .set({ metadata, updatedAt: new Date() })
    .where(and(eq(changeRequests.crId, crId), sql`${changeRequests.metadata}->'revert_pending'->>'at' = ${claimAt}`))
    .returning();
  return row ?? null;
}

/**
 * Next per-project CR number. The table has a unique index on
 * (project_id, number) so a race between two opens surfaces as 23505.
 */
export async function getNextCrNumber(projectId: string): Promise<number> {
  const [row] = await db
    .select({ max: sql<number>`coalesce(max(${changeRequests.number}), 0)` })
    .from(changeRequests)
    .where(eq(changeRequests.projectId, projectId));
  return (row?.max ?? 0) + 1;
}

/** Insert one change request with its next per-project number, retrying the
 *  allocation on a (project_id, number) unique-index collision — two opens of
 *  the same project can race. The loser re-allocates after the winner's row
 *  lands and inserts. Drizzle wraps every pg failure in a DrizzleQueryError
 *  whose own message is only "Failed query: …"; the pg detail (SQLSTATE 23505,
 *  "duplicate key …") hangs off `cause` (prod, 2026-11-07: a `duplicate key`
 *  regex on the outer message never matched and a racing open paged as an
 *  unhandled 500). Classify with isUniqueViolation, which reads the chain,
 *  like the wallet's duplicate guard does.
 */
export async function insertChangeRequest(
  values: Omit<typeof changeRequests.$inferInsert, 'number'>,
): Promise<typeof changeRequests.$inferSelect | null> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const number = await getNextCrNumber(values.projectId);
    try {
      const [row] = await db
        .insert(changeRequests)
        .values({ ...values, number })
        .returning();
      return row;
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }
  }
  return null;
}

/** A UUID (the canonical cr_id) or a bare per-project number ("233", "#233"
 *  — the number the UI and the CLI display). Anything else can never match:
 *  returning null instead of handing Postgres a non-UUID is what keeps a
 *  malformed id a 404 rather than a 500 (prod, 2026-10-18: a caller passed
 *  the CR number to the merge route and the uuid cast 500-ed).
 */
export async function getCrById(crId: string, projectId: string) {
  const ref = crId.replace(/^#/, '');
  // `number` is int4: a digit string above 2^31-1 would bind as 22003
  // (integer out of range) — a 500, not the 404 this lookup promises.
  const num = Number(ref);
  const byNumber = /^\d+$/.test(ref) && num <= 2147483647;
  if (!isUuid(ref) && !byNumber) return null;
  const [row] = await db
    .select()
    .from(changeRequests)
    .where(
      and(
        eq(changeRequests.projectId, projectId),
        // The (project_id, number) unique index serves the number lookup; a
        // number can never be a UUID, so the two shapes never collide.
        byNumber ? eq(changeRequests.number, num) : eq(changeRequests.crId, ref),
      ),
    )
    .limit(1);
  return row ?? null;
}

/** One human "please change this" note recorded against a CR. */
export interface RequestedChange {
  text: string;
  by: string; // userId
  at: string; // ISO
}

/** Read the requested-changes log off a CR's metadata (safe on any shape). */
export function requestedChangesOf(row: ChangeRequestRow): RequestedChange[] {
  const list = (row.metadata as Record<string, unknown> | null)?.requested_changes;
  return Array.isArray(list) ? (list as RequestedChange[]) : [];
}

/**
 * Append a human "request changes" note to a CR's metadata. CRs have no comment
 * table (git is the source of truth for content), so the review feedback lives
 * here — persistent, and surfaced back in the Review Center detail so the ask is
 * never lost. Returns the updated row, or null if the CR is gone.
 */
export async function recordRequestedChange(
  crId: string,
  projectId: string,
  entry: RequestedChange,
): Promise<ChangeRequestRow | null> {
  const cr = await getCrById(crId, projectId);
  if (!cr) return null;
  // One jsonb append inside the UPDATE, never read-modify-write: a merge, an
  // undo or a second note written meanwhile keeps its keys.
  const list = sql`${changeRequests.metadata}->'requested_changes'`;
  const [row] = await db
    .update(changeRequests)
    .set({
      metadata: sql`coalesce(${changeRequests.metadata}, '{}'::jsonb) || jsonb_build_object('requested_changes',
        (case when jsonb_typeof(${list}) = 'array' then ${list} else '[]'::jsonb end) || jsonb_build_array(${JSON.stringify(entry)}::jsonb))`,
      updatedAt: new Date(),
    })
    // crId may be the display number ("233", "#233") that getCrById just
    // resolved — bind the write to the resolved canonical id, never the raw
    // argument, or a numeric id would 22P02 the update it just earned.
    .where(and(eq(changeRequests.crId, cr.crId), eq(changeRequests.projectId, projectId)))
    .returning();
  return row ?? null;
}
