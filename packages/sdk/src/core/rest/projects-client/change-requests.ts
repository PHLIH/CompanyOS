// Change Requests — Kortix-native PR layer, version diffs, commit-push.

import { backendApi } from '../../http/api-client';
import { unwrap } from './shared';
import type { ProjectCommitFile } from './git-history';
import type { ApiReviewItem } from './review';

// ---------------------------------------------------------------------------
// Change Requests — Kortix-native PR layer. Backend-agnostic: the underlying
// merge runs via apps/api/.../git.ts against whichever git host the project's
// repo URL points to.
//
// v1 is deliberately minimal — no reviews, no comments, no mirrored revision
// history. Just open / merged / closed plus the live diff against base.
// ---------------------------------------------------------------------------

export type ChangeRequestStatus = 'open' | 'merged' | 'closed';

export interface ChangeRequest {
  cr_id: string;
  account_id: string;
  project_id: string;
  number: number;
  title: string;
  description: string;
  base_ref: string;
  head_ref: string;
  status: ChangeRequestStatus;
  head_commit_sha: string | null;
  base_commit_sha: string | null;
  origin_session_id: string | null;
  created_by: string;
  merged_at: string | null;
  merged_by: string | null;
  merge_commit_sha: string | null;
  closed_at: string | null;
  closed_by: string | null;
  /** A closed request's replacement: the next request opened for the same
   *  branch, when the caller may read it. Absent on older servers. */
  superseded_by?: { cr_id: string; number: number } | null;
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
  /** When the merge was undone (`revertChangeRequest`); null after it was merged
   *  again or never undone. Absent on older servers. */
  reverted_at?: string | null;
  /** Who undid the merge. Absent on older servers. */
  reverted_by?: string | null;
  /** The commit that undid the merge. Absent on older servers. */
  revert_commit_sha?: string | null;
  /** The `cr_id` of the change request whose merge carried this one's commits,
   *  or null when it was merged on its own. Absent on older servers. */
  landed_via?: string | null;
  /** Set when the review policy merged it automatically. Absent on older servers. */
  auto_merged?: { enabled_by: string; enabled_by_name: string | null } | null;
  /** Set when the review policy dismissed it after `after_days` days without
   *  activity. Absent on older servers. */
  auto_dismissed?: { at: string; after_days: number } | null;
}

export interface ChangeRequestDetailResponse {
  change_request: ChangeRequest;
}

export interface ChangeRequestDiffResponse {
  cr_id: string;
  base_ref: string;
  head_ref: string;
  base_sha: string;
  head_sha: string;
  merge_base: string | null;
  files: ProjectCommitFile[];
  files_changed: number;
  additions: number;
  deletions: number;
  patch: string;
  /** True when the server could not produce the patch text (a change whose
   *  diff outgrows the server's exec buffer, or a git timeout) — `patch` is
   *  then empty while `files` still lists what changed. Optional so clients
   *  keep working against an API that predates the flag. */
  patch_truncated?: boolean;
}

export interface ChangeRequestMergePreview {
  base_sha: string;
  head_sha: string;
  merge_base: string | null;
  can_fast_forward: boolean;
  can_merge: boolean;
  conflicts: string[];
  is_up_to_date: boolean;
}

export interface VersionDiffPreview {
  from: string;
  into: string;
  from_sha: string | null;
  into_sha: string | null;
  merge_base: string | null;
  files_changed: number;
  additions: number;
  deletions: number;
  is_up_to_date: boolean;
  is_same_ref: boolean;
}

export async function getVersionDiff(
  projectId: string,
  input: { from: string; into: string },
) {
  const params = new URLSearchParams({ from: input.from, into: input.into });
  return unwrap(
    await backendApi.get<VersionDiffPreview>(
      `/workspaces/${projectId}/version-diff?${params.toString()}`,
    ),
  );
}

export interface ChangeRequestMergeResponse {
  change_request: ChangeRequest;
  merge: {
    merge_commit_sha: string;
    fast_forward: boolean;
    base_sha_before: string;
    base_sha_after: string;
  };
  /** Other open requests on the same base whose commits this merge carried; each is now merged. */
  also_merged?: Array<{ cr_id: string; number: number }>;
}

export interface ListChangeRequestsOptions {
  /**
   * Scope to one session's change requests. The "outcome" cards used to fetch
   * every change request in the project, every 60s, per open session thread,
   * just to filter down to the ones that session opened — this does the
   * filtering at the source instead.
   */
  originSessionId?: string;
  /** Page size. The server's default is 50; above 500 it answers 400. */
  limit?: number;
  /** A previous page's `next_cursor`: continue the list after it. */
  cursor?: string;
}

/**
 * One page of the project's change requests, newest number first. The list
 * is bounded (50 by default): walk the rest with `cursor` and the response's
 * `next_cursor`, which is null on the last page. A server older than
 * KRTX-2316 sends no `next_cursor` and returned every change request.
 */
export async function listChangeRequests(
  projectId: string,
  status?: ChangeRequestStatus | 'all',
  options?: ListChangeRequestsOptions,
) {
  const params = new URLSearchParams();
  if (status) params.set('status', status);
  if (options?.originSessionId) params.set('origin_session_id', options.originSessionId);
  if (options?.limit != null) params.set('limit', String(options.limit));
  if (options?.cursor) params.set('cursor', options.cursor);
  const query = params.toString() ? `?${params.toString()}` : '';
  return unwrap(
    await backendApi.get<{ change_requests: ChangeRequest[]; next_cursor?: string | null }>(
      `/workspaces/${projectId}/change-requests${query}`,
      {
        // This is often a badge/background poll. Keep failures visible to the
        // query consumer without turning temporary poll misses into global API
        // errors in the browser console.
        showErrors: false,
        timeout: 15_000,
      },
    ),
  );
}

export async function getChangeRequest(projectId: string, crId: string) {
  return unwrap(
    await backendApi.get<ChangeRequestDetailResponse>(
      `/workspaces/${projectId}/change-requests/${crId}`,
    ),
  );
}

export async function getChangeRequestDiff(projectId: string, crId: string) {
  return unwrap(
    await backendApi.get<ChangeRequestDiffResponse>(
      `/workspaces/${projectId}/change-requests/${crId}/diff`,
    ),
  );
}

export async function getChangeRequestMergePreview(
  projectId: string,
  crId: string,
) {
  return unwrap(
    await backendApi.get<ChangeRequestMergePreview>(
      `/workspaces/${projectId}/change-requests/${crId}/merge-preview`,
    ),
  );
}

export async function openChangeRequest(
  projectId: string,
  input: {
    title: string;
    description?: string;
    head_ref: string;
    base_ref?: string;
    session_id?: string;
  },
) {
  return unwrap(
    await backendApi.post<ChangeRequest>(
      `/workspaces/${projectId}/change-requests`,
      input,
    ),
  );
}

export async function mergeChangeRequest(
  projectId: string,
  crId: string,
  input?: {
    message?: string;
    /** `'low'`: merge only if the server rates the change low risk now; else 409 `CR_RISK_NOT_LOW`. */
    max_risk?: 'low';
  },
) {
  return unwrap(
    await backendApi.post<ChangeRequestMergeResponse>(
      `/workspaces/${projectId}/change-requests/${crId}/merge`,
      input ?? {},
      { showErrors: false },
    ),
  );
}

/** Why a person dismissed a change. `agent_could_merge`: it did not need a person. */
export type ChangeRequestDismissReason = 'agent_could_merge' | 'not_my_area' | 'duplicate' | 'not_wanted';

export interface ChangeRequestDismissInput {
  reason?: ChangeRequestDismissReason;
  /** Up to 500 characters. */
  note?: string;
}

/**
 * A personal rule Kortix suggests after the same person dismissed 3 changes
 * to documents, tables or images in one folder as `agent_could_merge`. Never
 * for code, secrets, grants or kortix.yaml. Save it with `putMyReviewRule`.
 */
export interface ReviewRuleSuggestion {
  kind: 'auto_merge_path';
  /** A folder, e.g. `docs/`. */
  path_prefix: string;
  /** File kinds, e.g. `['csv', 'md']`. */
  file_kinds: string[];
  /** How many dismissals it is based on. */
  count: number;
}

/** The closed change request, plus `suggestion` when one applies. */
export type ChangeRequestCloseResult = ChangeRequest & { suggestion?: ReviewRuleSuggestion };

/**
 * Close (dismiss) a change request. `input.reason` and `input.note` are stored
 * with the close; a server older than review v2 ignores them.
 */
export async function closeChangeRequest(projectId: string, crId: string, input?: ChangeRequestDismissInput) {
  return unwrap(
    await backendApi.post<ChangeRequestCloseResult>(
      `/workspaces/${projectId}/change-requests/${crId}/close`,
      input ?? {},
    ),
  );
}

/** `ask`: a question to the agent. `changes`: Ask for changes (recorded on the change). */
export type ChangeRequestReplyMode = 'ask' | 'changes';

/** A note pinned on one output of the change: a page, a slide, a sheet cell or a line. */
export interface ChangeRequestReplyAnchor {
  path: string;
  page?: number;
  slide?: number;
  sheet?: string;
  /** A cell name such as `B4`. */
  cell?: string;
  line?: number;
  /** Up to 500 characters. */
  note: string;
}

export interface ChangeRequestReplyInput {
  mode: ChangeRequestReplyMode;
  /** 1 to 4000 characters. */
  text: string;
  /** Up to 20. */
  anchors?: ChangeRequestReplyAnchor[];
  /** Reuse it to retry safely: the same id answers the same prompt. */
  client_message_id?: string;
}

export interface ChangeRequestReplyResult {
  sent: true;
  session_id: string;
  prompt_id: string;
  /** True when this `client_message_id` was already sent. */
  deduped: boolean;
}

/**
 * Send one prompt to the agent of a change request, in its origin session. A
 * person only. 409 `CR_NO_SESSION` when the change has no session to reply to
 * (hide the composer); 400 `CR_REPLY_INVALID`.
 */
export async function replyToChangeRequest(projectId: string, crId: string, input: ChangeRequestReplyInput) {
  return unwrap(
    await backendApi.post<ChangeRequestReplyResult>(
      `/workspaces/${projectId}/change-requests/${crId}/reply`,
      input,
      { showErrors: false },
    ),
  );
}

export interface ChangeRequestRiskInput {
  level: 'low' | 'medium' | 'high';
  /** Up to 500 characters. */
  note?: string;
}

/**
 * Set a change's risk level for its current head; a new push clears it. A
 * person with `project.gitops.merge`. Raising is always allowed; lowering only
 * for a change to documents, tables and images, else 409
 * `CR_RISK_OVERRIDE_REFUSED` with `reason` (`not_rated`, `high_reason`,
 * `not_content`). Answers the change as a raw review item; map it with
 * `mapApiReviewItem`.
 */
export async function setChangeRequestRisk(projectId: string, crId: string, input: ChangeRequestRiskInput) {
  return unwrap(
    await backendApi.patch<{ review_item: ApiReviewItem }>(
      `/workspaces/${projectId}/change-requests/${crId}/risk`,
      input,
      { showErrors: false },
    ),
  );
}

export async function reopenChangeRequest(projectId: string, crId: string) {
  return unwrap(
    await backendApi.post<ChangeRequest>(
      `/workspaces/${projectId}/change-requests/${crId}/reopen`,
      {},
    ),
  );
}

export interface ChangeRequestRevertResponse {
  change_request: ChangeRequest;
  revert: { commit_sha: string };
}

export interface ChangeRequestReapplyResponse {
  change_request: ChangeRequest;
  reapply: { commit_sha: string };
}

/**
 * Undo a merged change request: the server adds one commit to the base branch
 * that takes the change's files back. A person only. Refusals are 409 with
 * `code`: `CR_NOT_MERGED`, `CR_ALREADY_REVERTED`, `REVERT_CONFLICT` (+`conflicts`),
 * `REVERT_NOT_ATTRIBUTABLE`, `REVERT_GOVERNED`, `REVERT_EMPTY`.
 */
export async function revertChangeRequest(projectId: string, crId: string) {
  return unwrap(
    await backendApi.post<ChangeRequestRevertResponse>(
      `/workspaces/${projectId}/change-requests/${crId}/revert`,
      {},
      { showErrors: false },
    ),
  );
}

/** Merge an undone change request again: the inverse of its undo commit. 409 `CR_NOT_REVERTED` when it is not undone. */
export async function reapplyChangeRequest(projectId: string, crId: string) {
  return unwrap(
    await backendApi.post<ChangeRequestReapplyResponse>(
      `/workspaces/${projectId}/change-requests/${crId}/reapply`,
      {},
      { showErrors: false },
    ),
  );
}

/** Request changes on a CR (Review Center) — records feedback + optionally
 *  delivers it back to the originating session. */
export async function requestChangesOnChangeRequest(
  projectId: string,
  crId: string,
  feedback: string,
) {
  return unwrap(
    await backendApi.post<{ change_request: ChangeRequest; delivering: boolean }>(
      `/workspaces/${projectId}/change-requests/${crId}/request-changes`,
      { feedback },
    ),
  );
}

export interface CommitSessionResult {
  committed: boolean;
  pushed: boolean;
  nothing_to_do: boolean;
  branch: string | null;
  head_sha: string | null;
}

/**
 * Commit + push the session sandbox's pending changes to its branch — the
 * host-driven step that lets the UI open a change request without asking the
 * agent. Idempotent on the server.
 *
 * NOTE (2026-05-29): currently UNUSED. The shipped flow asks the agent to
 * commit + open the change request from a chat prompt. Kept for a possible
 * fully-UI flow (see the API endpoint /sessions/:id/commit-push).
 */
export async function commitSessionChanges(
  projectId: string,
  sessionId: string,
  input?: { message?: string },
) {
  return unwrap(
    await backendApi.post<CommitSessionResult>(
      `/workspaces/${projectId}/sessions/${sessionId}/commit-push`,
      input ?? {},
    ),
  );
}

/** Edit an open change request's title or description. */
export async function updateChangeRequest(
  projectId: string,
  crId: string,
  input: { title?: string; description?: string },
) {
  return unwrap(
    await backendApi.patch<ChangeRequest>(`/workspaces/${projectId}/change-requests/${crId}`, input),
  );
}
