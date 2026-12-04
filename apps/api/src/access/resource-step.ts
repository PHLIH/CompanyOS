/**
 * The relation step of `iam/authorize.ts`: a person who holds a relation on
 * one resource (owner, editor, user of agent Sales) may take the actions that
 * relation implies on it, whatever their workspace role. It runs when the
 * role step refused an action that names a resource; the role step stays the
 * baseline for the whole workspace.
 *
 *   member of the workspace, editor of agent:sales
 *   PUT /workspaces/:w/agents/sales/config   project.agent.write → agent#can_edit → allowed
 *   PUT /workspaces/:w/agents/ops/config     no relation on ops   → refused by the role step
 *
 * Only for a person who belongs to the workspace: a relation left behind by a
 * removed member grants nothing.
 */
import type { SubjectRef, Tuple } from '@kortix/access';
import { checkRelation, loadRelationRows, resourceObjectRef } from './relations';

/** The resource types a project action can name (`assertProjectCapability`'s `resource`). */
export type ResourceType = 'agent' | 'skill' | 'trigger' | 'secret' | 'connection' | 'app';

/** Which permission each project action needs, per resource type it can name. */
export const RESOURCE_PERMISSION: Readonly<Record<string, Partial<Record<ResourceType, string>>>> = {
  'project.agent.read': { agent: 'can_use' },
  'project.agent.write': { agent: 'can_edit' },
  'project.session.start': { agent: 'can_use' },
  'project.skill.read': { skill: 'can_use' },
  'project.skill.write': { skill: 'can_edit' },
  'project.trigger.read': { trigger: 'can_read_runs' },
  'project.trigger.update': { trigger: 'can_edit' },
  'project.trigger.delete': { trigger: 'can_manage' },
  'project.trigger.fire': { trigger: 'can_fire' },
  'project.secret.read': { secret: 'can_use' },
  'project.secret.write': { secret: 'can_edit' },
  'project.connector.read': { connection: 'can_use' },
  'project.connector.connections.manage': { connection: 'can_manage' },
  'project.app.read': { app: 'can_use' },
  'project.app.write': { app: 'can_edit' },
  'project.app.deploy': { app: 'can_edit' },
  'project.app.admin': { app: 'can_manage' },
  // Deciding who has access to one resource: a config write that declares a relation on it.
  'project.members.manage': { agent: 'can_manage', skill: 'can_manage', trigger: 'can_manage' },
};

/** The permission `action` needs on `resource`, or null when the action does not act on that type. */
export function resourcePermission(action: string, resourceType: string): string | null {
  return RESOURCE_PERMISSION[action]?.[resourceType as ResourceType] ?? null;
}

export async function relationAllows(input: {
  workspaceId: string;
  accountId: string;
  userId: string;
  groupIds: readonly string[];
  action: string;
  resource: { type: string; id: string; agent?: string };
  /** A workspace admin by role (a project manager, an account owner or admin). */
  admin: boolean;
  /** Belongs to the workspace by role. */
  member: boolean;
}): Promise<boolean> {
  if (!input.member) return false;
  const permission = resourcePermission(input.action, input.resource.type);
  if (!permission) return false;
  const rows = await loadRelationRows(input.workspaceId);
  if (rows.length === 0 && !input.admin) return false;
  const subject: SubjectRef = { type: 'user', id: input.userId };
  const object = resourceObjectRef(input.workspaceId, input.resource);
  const extra: Tuple[] = input.groupIds.map((id) => ({ object: { type: 'group', id }, relation: 'member', subject }));
  // A trigger's agent: the agent's editors edit the trigger, its users fire it.
  if (input.resource.type === 'trigger' && input.resource.agent) {
    extra.push({ object, relation: 'agent', subject: { type: 'agent', id: resourceObjectRef(input.workspaceId, { type: 'agent', id: input.resource.agent }).id } });
  }
  const result = await checkRelation({
    workspaceId: input.workspaceId,
    accountId: input.accountId,
    subject,
    permission,
    resource: object,
    rows,
    extra,
    ...(input.admin ? { admins: [subject] } : {}),
    members: [subject],
  });
  return result.allowed;
}

/**
 * Does the person hold an owner or editor relation on any resource of the
 * workspace (directly, through a group, or as every member)? A cheap gate
 * before work only such a person may do (classifying a change request); the
 * checks that follow decide.
 */
export async function holdsEditRelation(workspaceId: string, userId: string, groupIds: readonly string[]): Promise<boolean> {
  const groups = new Set(groupIds);
  return (await loadRelationRows(workspaceId)).some(
    (r) =>
      (r.relation === 'owner' || r.relation === 'editor') &&
      (r.subject.type === 'members' || (r.subject.type === 'user' && r.subject.id === userId) || (r.subject.type === 'group' && groups.has(r.subject.id))),
  );
}

/**
 * The ids of `type` the person holds a relation on (owner, editor, user;
 * directly, through a group, or as every member): the list form of the
 * relation step, for pickers that hide what the person cannot use. `*` in the
 * result means every resource of the type.
 */
export async function relatedIds(workspaceId: string, type: string, userId: string, groupIds: readonly string[]): Promise<ReadonlySet<string>> {
  const groups = new Set(groupIds);
  const out = new Set<string>();
  for (const r of await loadRelationRows(workspaceId)) {
    if (r.objectType !== type) continue;
    if (r.subject.type === 'members' || (r.subject.type === 'user' && r.subject.id === userId) || (r.subject.type === 'group' && groups.has(r.subject.id))) out.add(r.objectId);
  }
  return out;
}
