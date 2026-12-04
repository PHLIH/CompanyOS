// Who has access to what in a workspace: the relations of the access model,
// for people and agents alike (owner, editor, user on an agent; git_admin on
// the workspace), and the explanation of one decision.

import { backendApi } from '../../http/api-client';
import { unwrap } from './shared';

/** A resource a relation is on: an agent by name, a skill by folder slug, a trigger by slug (`*` for every one of the type), or the workspace itself. */
export interface WorkspaceRelationResource {
  type: 'agent' | 'skill' | 'trigger' | 'workspace';
  id: string;
}

/** Who holds a relation: a person, a group, an agent of the workspace (by name), or every member. */
export type WorkspaceRelationSubject = { type: 'user' | 'group' | 'agent'; id: string } | { type: 'members' };

export interface WorkspaceRelation {
  resource: WorkspaceRelationResource;
  /** On an agent: `owner`, `editor`, `user`. On the workspace: `git_admin`. */
  relation: string;
  subject: WorkspaceRelationSubject;
  source: string;
  granted_by: string | null;
  created_at: string;
}

export interface WorkspaceRelationInput {
  resource: WorkspaceRelationResource;
  relation: string;
  subject: WorkspaceRelationSubject;
}

export interface WorkspaceAccessExplanation {
  decision: 'allow' | 'deny' | 'ask';
  reason: string;
  /** The decision and each step, one line each. */
  lines: string[];
  steps: Array<{ step: string; name: string; outcome: string; path?: string[] }>;
}

const subjectParam = (s: WorkspaceRelationSubject) => (s.type === 'members' ? 'members' : `${s.type}:${s.id}`);

/** The workspace's relations, optionally on one resource or of one subject. */
export async function listWorkspaceRelations(
  workspaceId: string,
  filter: { resource?: WorkspaceRelationResource; subject?: WorkspaceRelationSubject } = {},
): Promise<WorkspaceRelation[]> {
  const params = new URLSearchParams();
  if (filter.resource) params.set('resource', `${filter.resource.type}:${filter.resource.id}`);
  if (filter.subject) params.set('subject', subjectParam(filter.subject));
  const query = params.toString();
  return unwrap(await backendApi.get<{ grants: WorkspaceRelation[] }>(`/workspaces/${workspaceId}/relations${query ? `?${query}` : ''}`)).grants;
}

/** One resource's relations, and what the caller may do with it. */
export interface WorkspaceResourceAccess {
  grants: WorkspaceRelation[];
  /** The caller may change who has access (its owner or a workspace admin). */
  can_manage: boolean;
  /** The caller may change the resource itself: an agent's configuration, a skill's files, a trigger. */
  can_edit: boolean;
}

/** Who has access to one resource: the share dialog of an agent, a skill or a trigger. */
export async function getWorkspaceResourceAccess(workspaceId: string, resource: WorkspaceRelationResource): Promise<WorkspaceResourceAccess> {
  const params = new URLSearchParams({ resource: `${resource.type}:${resource.id}` });
  const body = unwrap(await backendApi.get<{ grants: WorkspaceRelation[]; can_manage?: boolean; can_edit?: boolean }>(`/workspaces/${workspaceId}/relations?${params}`));
  return { grants: body.grants, can_manage: body.can_manage === true, can_edit: body.can_edit === true };
}

/** Grant one relation. The caller must manage the resource (its owner or a workspace admin). */
export async function grantWorkspaceRelation(workspaceId: string, input: WorkspaceRelationInput): Promise<WorkspaceRelation> {
  return unwrap(await backendApi.post<{ grant: WorkspaceRelation }>(`/workspaces/${workspaceId}/relations`, input)).grant;
}

/** Revoke one relation; `revoked: false` when there was none. */
export async function revokeWorkspaceRelation(workspaceId: string, input: WorkspaceRelationInput): Promise<{ revoked: boolean }> {
  return unwrap(await backendApi.post<{ revoked: boolean }>(`/workspaces/${workspaceId}/relations/revoke`, input));
}

/** Why a subject has, lacks, or must ask for a permission on a resource, step by step. */
export async function explainWorkspaceAccess(
  workspaceId: string,
  input: {
    subject: WorkspaceRelationSubject;
    permission: string;
    resource: WorkspaceRelationResource;
    /** The person the subject acts for (delegation). */
    onBehalfOf?: WorkspaceRelationSubject | null;
  },
): Promise<WorkspaceAccessExplanation> {
  return unwrap(
    await backendApi.post<WorkspaceAccessExplanation>(`/workspaces/${workspaceId}/relations/explain`, {
      subject: input.subject,
      permission: input.permission,
      resource: input.resource,
      ...(input.onBehalfOf ? { on_behalf_of: input.onBehalfOf } : {}),
    }),
  );
}
