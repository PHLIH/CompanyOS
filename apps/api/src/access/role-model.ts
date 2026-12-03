/**
 * Today's role data as tuples of the access model (packages/access), so one
 * check decides what roles, custom roles and object grants decide today.
 *
 * Every catalog action is a permission: on the account for an account action,
 * on the workspace for a project action. A permission is held through the
 * lowest system role tier that lists the action (member ⊂ admin ⊂ owner on the
 * account; member ⊂ admin on the workspace, where a project manager is a
 * workspace admin and an account owner or admin is one implicitly), or through
 * a custom role (a direct tuple on the permission).
 *
 * Object grants keep their rule: a member below the implicit-admin tier
 * reaches an agent, skill, secret, app, trigger, connection or folder through
 * `reach`. With no grant rows the type's default applies (open: every member;
 * closed: workspace admins), which the tuples below spell out.
 *
 * Pure: the caller passes what it loaded. The design:
 * .agents/skills/learnings/work/access-control/.
 */
import { MODEL, computed, direct, fromParent, union, type Model, type Rewrite, type SubjectRef, type Tuple } from '@kortix/access';

/** The object types an object grant can name (`iam/catalog.ts` ObjectType). */
export const GRANT_OBJECT_TYPES = ['agent', 'skill', 'secret', 'app', 'trigger', 'connection', 'folder'] as const;

export interface SystemRoleActions {
  /** `account:owner|admin|member`, `project:manager|member` → their actions. */
  byKey: ReadonlyMap<string, { actions: ReadonlySet<string> }>;
}

const ROLE_SUBJECTS = ['user', 'group#member', 'agent'] as const;

/** The lowest tier of `tiers` whose system role lists `action`, as a relation name. */
function tierOf(roles: SystemRoleActions, scope: 'account' | 'project', action: string): string | null {
  const ladder = scope === 'account' ? (['member', 'admin', 'owner'] as const) : (['member', 'manager'] as const);
  for (const key of ladder) {
    if (roles.byKey.get(`${scope}:${key}`)?.actions.has(action)) return key === 'manager' ? 'admin' : key;
  }
  return null;
}

/**
 * The access model plus one permission per catalog action. Built once per
 * process from the system roles (they are seeded rows; a change reloads it).
 */
export function modelWithActions(roles: SystemRoleActions, actions: Iterable<{ action: string; scopeType: string }>): Model {
  const account: Record<string, Rewrite> = {
    ...MODEL.account,
    owner: direct('user', 'agent'),
    admin: union(direct(...ROLE_SUBJECTS), computed('owner')),
    member: union(direct(...ROLE_SUBJECTS), computed('admin')),
  };
  const workspace: Record<string, Rewrite> = {
    ...MODEL.workspace,
    admin: union(direct(...ROLE_SUBJECTS), fromParent('account', 'admin')),
    member: union(direct(...ROLE_SUBJECTS), computed('admin')),
    // Owners and admins of the account: they skip object grants.
    account_admin: fromParent('account', 'admin'),
    // Everyone who reached the workspace by any permission (a `project` object grant names them).
    anyone: direct('user', 'agent'),
  };
  for (const { action, scopeType } of actions) {
    if (scopeType === 'account') {
      const tier = tierOf(roles, 'account', action);
      account[action] = tier ? union(direct(...ROLE_SUBJECTS), computed(tier)) : direct(...ROLE_SUBJECTS);
    } else {
      const tier = tierOf(roles, 'project', action);
      // A custom role at account scope grants a project action on every workspace of the account.
      account[action] = direct(...ROLE_SUBJECTS);
      workspace[action] = tier
        ? union(direct(...ROLE_SUBJECTS), computed(tier), fromParent('account', action))
        : union(direct(...ROLE_SUBJECTS), fromParent('account', action));
    }
  }
  const types: Record<string, Record<string, Rewrite>> = { ...MODEL, account, workspace } as Record<string, Record<string, Rewrite>>;
  for (const type of GRANT_OBJECT_TYPES) {
    types[type] = {
      ...(types[type] ?? {}),
      workspace: direct('workspace'),
      reach: union(direct('user', 'group#member', 'workspace#member', 'workspace#admin', 'workspace#anyone'), fromParent('workspace', 'account_admin')),
    };
  }
  return types;
}

/** What `resolvePrincipal` loaded about the acting principal (iam/authorize.ts PrincipalRecord). */
export interface RolePrincipal {
  kind: 'member' | 'service_account';
  accountRoleKey: string | null;
  groupIds: readonly string[];
  projectSystemRoleIds: ReadonlyMap<string, readonly string[]>;
  customActions: ReadonlyArray<{ scopeType: string; scopeId: string | null; action: string }>;
}

/** The subject a principal checks as: a person is `user`, a service account (an agent) is `agent`. */
export function subjectOf(rec: Pick<RolePrincipal, 'kind'>, principalId: string): SubjectRef {
  return { type: rec.kind === 'service_account' ? 'agent' : 'user', id: principalId };
}

/**
 * The tuples one check needs: the principal's roles in the account and in
 * `projectId`, its groups, its custom roles, and the object's grants (or the
 * type's default when it has none).
 */
export function roleTuples(input: {
  rec: RolePrincipal;
  principalId: string;
  accountId: string;
  projectId: string | null;
  /** The account's one live workspace (not split_pending), or null. */
  soleProjectId: string | null;
  /** System role id → `project:manager` / `project:member`. */
  roleKeyById: (roleId: string) => string | null;
  object?: {
    type: string;
    id: string;
    /** Its grant rows; empty or undefined = none. */
    grants: ReadonlyArray<{ principalType: string; principalId: string }> | undefined;
    /** The type's default with no grant rows. */
    unscopedDefault: 'open' | 'closed';
    /** My Kortix: open to every member whatever the default. */
    openToEveryMember: boolean;
  };
}): Tuple[] {
  const { rec, principalId, accountId, projectId } = input;
  const subject = subjectOf(rec, principalId);
  const tuples: Tuple[] = [];
  const add = (type: string, id: string, relation: string, s: SubjectRef) => tuples.push({ object: { type, id }, relation, subject: s });

  for (const groupId of rec.groupIds) add('group', groupId, 'member', subject);
  if (rec.kind === 'member' && rec.accountRoleKey) add('account', accountId, rec.accountRoleKey, subject);
  for (const ca of rec.customActions) {
    if (ca.scopeType === 'account') add('account', accountId, ca.action, subject);
    else if (ca.scopeType === 'project' && ca.scopeId) add('workspace', ca.scopeId, ca.action, subject);
  }
  if (!projectId) return tuples;

  add('workspace', projectId, 'account', { type: 'account', id: accountId });
  add('workspace', projectId, 'anyone', subject);
  // Membership is access: an account member reaches the account's one workspace at the member tier.
  if (rec.kind === 'member' && rec.accountRoleKey === 'member' && input.soleProjectId === projectId) {
    add('workspace', projectId, 'member', subject);
  }
  for (const roleId of rec.projectSystemRoleIds.get(projectId) ?? []) {
    const key = input.roleKeyById(roleId);
    if (key === 'project:manager') add('workspace', projectId, 'admin', subject);
    else if (key === 'project:member') add('workspace', projectId, 'member', subject);
  }

  const object = input.object;
  if (object) {
    const id = `${projectId}/${object.id}`;
    add(object.type, id, 'workspace', { type: 'workspace', id: projectId });
    const workspaceSet = (relation: string): SubjectRef => ({ type: 'workspace', id: projectId, relation });
    if (!object.grants || object.grants.length === 0) {
      // No grant rows: an open type reaches everyone who holds the action here; a closed one, workspace admins.
      add(object.type, id, 'reach', workspaceSet(object.unscopedDefault === 'open' || object.openToEveryMember ? 'anyone' : 'admin'));
    } else {
      for (const g of object.grants) {
        if (g.principalType === 'project') add(object.type, id, 'reach', workspaceSet('anyone'));
        else if (g.principalType === 'user') add(object.type, id, 'reach', { type: 'user', id: g.principalId });
        else if (g.principalType === 'group') add(object.type, id, 'reach', { type: 'group', id: g.principalId, relation: 'member' });
      }
    }
  }
  return tuples;
}
