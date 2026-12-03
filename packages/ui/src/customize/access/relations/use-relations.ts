'use client';

import {
  grantWorkspaceRelation,
  listWorkspaceRelations,
  revokeWorkspaceRelation,
  type WorkspaceRelationInput,
  type WorkspaceRelationResource,
  type WorkspaceRelationSubject,
} from '@kortix/sdk';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

const relationsKey = (projectId: string) => ['workspace-relations', projectId] as const;

/** The workspace's relations on one resource, or of one subject. */
export function useRelations(
  projectId: string,
  filter: { resource?: WorkspaceRelationResource; subject?: WorkspaceRelationSubject },
  enabled = true,
) {
  return useQuery({
    queryKey: [...relationsKey(projectId), filter],
    queryFn: () => listWorkspaceRelations(projectId, filter),
    enabled,
    staleTime: 10_000,
  });
}

/** Grant and revoke; both refresh every relations list of the workspace. */
export function useRelationMutations(projectId: string) {
  const queryClient = useQueryClient();
  const onSettled = () => void queryClient.invalidateQueries({ queryKey: relationsKey(projectId) });
  const grant = useMutation({ mutationFn: (input: WorkspaceRelationInput) => grantWorkspaceRelation(projectId, input), onSettled });
  const revoke = useMutation({ mutationFn: (input: WorkspaceRelationInput) => revokeWorkspaceRelation(projectId, input), onSettled });
  return { grant, revoke, busy: grant.isPending || revoke.isPending };
}
