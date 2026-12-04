/**
 * Which relation permission each project action needs on a resource it names.
 * No imports: `iam/authorize.ts` and the model's role step read it on every
 * decision. The relation step itself is `./resource-step.ts`.
 */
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

/**
 * Does the audience of a resource (its object grants, "who can use it") bound
 * this action? Only for use: running an agent, firing a trigger, reading what
 * it holds. Writing and managing a resource is the role step plus the
 * person's relation on it, never its audience. An action that names no
 * permission here keeps the audience.
 */
export function audienceBounds(action: string, resourceType: string): boolean {
  const permission = resourcePermission(action, resourceType);
  return permission === null || permission === 'can_use' || permission === 'can_fire' || permission === 'can_read_runs';
}
