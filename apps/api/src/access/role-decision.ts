/**
 * The role and object-grant steps of `iam/authorize.ts` (7–9), decided by the
 * access model: one check on the account or the workspace permission named
 * after the action, then `reach` on the object for a member below the
 * implicit-admin tier.
 */
import { check, memoryStore, type Model } from '@kortix/access';
import { modelWithActions, roleTuples, subjectOf, type RolePrincipal, type SystemRoleActions } from './role-model';
import { audienceBounds } from './resource-permission';

let built: { roles: SystemRoleActions; catalog: unknown; model: Model } | null = null;

/** The model for these system roles and this catalog, built once per pair (both are memoized objects). */
export function roleModel(roles: SystemRoleActions, catalog: { all: Iterable<{ action: string; scopeType: string }> }): Model {
  if (built && built.roles === roles && built.catalog === catalog) return built.model;
  const model = modelWithActions(roles, catalog.all);
  built = { roles, catalog, model };
  return model;
}

export interface RoleStepInput {
  model: Model;
  rec: RolePrincipal;
  principalId: string;
  accountId: string;
  action: string;
  scope: 'account' | 'project';
  obj: { type: string; id?: string; resource?: { type: string; id: string } };
  soleProjectId: string | null;
  roleKeyById: (roleId: string) => string | null;
  implicitManager: boolean;
  objectGrants: (projectId: string, type: string) => Promise<ReadonlyMap<string, ReadonlyArray<{ principalType: string; principalId: string }>>>;
  unscopedDefault: (type: string) => Promise<'open' | 'closed'>;
  openToEveryMember: (type: string, id: string) => boolean;
}

export type RoleStepResult = { allowed: true } | { allowed: false; failed: 'account' | 'target' | 'role' | 'object' };

export async function decideRoleStep(input: RoleStepInput): Promise<RoleStepResult> {
  const subject = subjectOf(input.rec, input.principalId);
  const base = {
    rec: input.rec,
    principalId: input.principalId,
    accountId: input.accountId,
    soleProjectId: input.soleProjectId,
    roleKeyById: input.roleKeyById,
  };
  if (input.scope === 'account') {
    const store = memoryStore(roleTuples({ ...base, projectId: null }));
    const r = await check(input.model, store, { object: { type: 'account', id: input.accountId }, relation: input.action, subject });
    return r.allowed ? { allowed: true } : { allowed: false, failed: 'account' };
  }
  if (input.obj.type !== 'project' || !input.obj.id) return { allowed: false, failed: 'target' };
  const projectId = input.obj.id;
  const resource = input.obj.resource;
  const reachesObject = Boolean(resource) && input.rec.kind === 'member' && !input.implicitManager && audienceBounds(input.action, resource!.type);
  const object =
    resource && reachesObject
      ? {
          type: resource.type,
          id: resource.id,
          grants: (await input.objectGrants(projectId, resource.type)).get(resource.id),
          unscopedDefault: await input.unscopedDefault(resource.type),
          openToEveryMember: input.openToEveryMember(resource.type, resource.id),
        }
      : undefined;
  const store = memoryStore(roleTuples({ ...base, projectId, ...(object ? { object } : {}) }));
  const role = await check(input.model, store, { object: { type: 'workspace', id: projectId }, relation: input.action, subject });
  if (!role.allowed) return { allowed: false, failed: 'role' };
  if (object && resource) {
    const reach = await check(input.model, store, { object: { type: resource.type, id: `${projectId}/${resource.id}` }, relation: 'reach', subject });
    if (!reach.allowed) return { allowed: false, failed: 'object' };
  }
  return { allowed: true };
}
