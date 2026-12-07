/**
 * use-review-v2 — Review v2's server calls on mobile, as web makes them:
 * reply to the change's session (`replyToChangeRequest`, C5), set a change's
 * risk level (`setChangeRequestRisk`, C9), and the "N merged automatically
 * today" receipt (the Done segment's first page, `merged_automatically`).
 * Every write refetches the review reads after it settles.
 */
import {
  listReviewItems,
  replyToChangeRequest,
  setChangeRequestRisk,
  type ChangeRequestReplyInput,
  type ChangeRequestRiskInput,
} from '@kortix/sdk';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';

import { countAutoMergedSince, DAY_MS } from './review-v2';
import { invalidateReviewItems, reviewKeys } from './use-review';

/** Send one reply to a change's origin session. Rejects with the API error. */
export function useReplyToChangeRequest(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ crId, input }: { crId: string; input: ChangeRequestReplyInput }) =>
      replyToChangeRequest(projectId, crId, input),
    onSettled: () => invalidateReviewItems(queryClient, projectId),
  });
}

/** Set a change's risk level. A refusal rejects with `CR_RISK_OVERRIDE_REFUSED` and its `reason`. */
export function useSetChangeRequestRisk(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ crId, input }: { crId: string; input: ChangeRequestRiskInput }) =>
      setChangeRequestRisk(projectId, crId, input),
    onSettled: () => invalidateReviewItems(queryClient, projectId),
  });
}

/**
 * How many changes auto-merge merged in the last 24 hours. Done is sorted by
 * decision time, newest first, so its first page holds them. The count is
 * taken at the read's own time, so it holds still between reads.
 */
export function useAutoMergedToday(projectId: string | null, enabled = true): number {
  const query = useQuery({
    queryKey: [...reviewKeys.list(projectId), 'auto-merged-recent'],
    queryFn: () => listReviewItems(projectId!, { segment: 'done', limit: 100 }),
    enabled: !!projectId && enabled,
    refetchInterval: 60_000,
    staleTime: 30_000,
  });
  return useMemo(
    () => countAutoMergedSince(query.data?.review_items ?? [], query.dataUpdatedAt - DAY_MS),
    [query.data, query.dataUpdatedAt],
  );
}
