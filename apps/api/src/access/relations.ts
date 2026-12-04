/**
 * The relations of the access model that are not roles: who edits, owns or
 * uses one object, stored as object grants in `kortix.role_assignments`
 * (system roles `resource-editor`, `resource-owner`, `agent-user`,
 * `workspace-git-admin`; migration 20261204022418000_access_relations.sql).
 *
 * Ids: an agent is `<workspace id>/<agent name>` as an object and as a
 * subject; it is stored as its service account. Object id `*` is the grant on
 * every object of the type in the workspace (`workspace#agent_editor`).
 */
import { MODEL, check, memoryStore, unionStore, type CheckResult, type ObjectRef, type SubjectRef, type Tuple, type TupleStore } from '@kortix/access';
import { and, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import { iamRoles, roleAssignments, serviceAccounts } from '@kortix/db';
import { db } from '../shared/db';

/** System role key → relation. */
export const RELATION_OF_ROLE: Readonly<Record<string, string>> = {
  'resource-editor': 'editor',
  'resource-owner': 'owner',
  'agent-user': 'user',
  'workspace-git-admin': 'git_admin',
};
/** Relation → the system role key that stores it. */
export const ROLE_OF_RELATION: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(RELATION_OF_ROLE).map(([role, relation]) => [relation, role]),
);

/** The relations people and agents grant through the access API, per object type. */
export const GRANTABLE: Readonly<Record<string, readonly string[]>> = {
  agent: ['owner', 'editor', 'user'],
  skill: ['owner', 'editor'],
  trigger: ['owner', 'editor'],
  workspace: ['git_admin'],
};

export const agentObjectId = (workspaceId: string, name: string) => `${workspaceId}/${name}`;

/** A subject in the access API: a person, a group, an agent of the workspace, or everyone in it. */
export type AccessSubject = { type: 'user' | 'group' | 'agent'; id: string } | { type: 'members' };

/** The model object of a resource: `*` is the workspace (its `<type>_<relation>` relations), an agent is `<workspace>/<name>`. */
export function resourceObjectRef(workspaceId: string, r: { type: string; id: string }): ObjectRef {
  if (r.type === 'workspace' || r.id === '*') return { type: 'workspace', id: workspaceId };
  return { type: r.type, id: `${workspaceId}/${r.id}` };
}

export function toSubjectRef(workspaceId: string, s: AccessSubject): SubjectRef {
  if (s.type === 'members') return { type: 'workspace', id: workspaceId, relation: 'member' };
  if (s.type === 'group') return { type: 'group', id: s.id, relation: 'member' };
  if (s.type === 'agent') return { type: 'agent', id: agentObjectId(workspaceId, s.id) };
  return { type: 'user', id: s.id };
}

/** The object a relation row names, in model ids: `*` is the workspace-wide relation on the type. */
function objectOfRow(workspaceId: string, objectType: string, objectId: string, relation: string): { object: ObjectRef; relation: string } {
  if (objectType === 'workspace') return { object: { type: 'workspace', id: workspaceId }, relation };
  if (objectId === '*') return { object: { type: 'workspace', id: workspaceId }, relation: `${objectType}_${relation}` };
  return { object: { type: objectType, id: `${workspaceId}/${objectId}` }, relation };
}

export interface RelationRow {
  assignmentId: string;
  objectType: string;
  objectId: string;
  relation: string;
  subject: AccessSubject;
  source: string;
  grantedBy: string | null;
  createdAt: string;
}

/** The workspace's relation rows (live ones), with agents named. */
/**
 * The workspace's relations: the stored rows and, unless `declared: false`,
 * the ones `kortix.yaml` declares (`agents.<name>.access`, read from the
 * config). A declared relation always names an agent as its subject, so a
 * decision for a person skips the config read.
 */
export async function loadRelationRows(workspaceId: string, options: { declared?: boolean } = {}): Promise<RelationRow[]> {
  const rows = await db
    .select({
      assignmentId: roleAssignments.assignmentId,
      principalType: roleAssignments.principalType,
      principalId: roleAssignments.principalId,
      objectType: roleAssignments.objectType,
      objectId: roleAssignments.objectId,
      roleKey: iamRoles.key,
      agentName: serviceAccounts.agentName,
      source: roleAssignments.source,
      grantedBy: roleAssignments.grantedBy,
      createdAt: roleAssignments.createdAt,
    })
    .from(roleAssignments)
    .innerJoin(iamRoles, and(eq(iamRoles.roleId, roleAssignments.roleId), isNull(iamRoles.accountId)))
    .leftJoin(serviceAccounts, and(eq(roleAssignments.principalType, 'service_account'), eq(serviceAccounts.serviceAccountId, roleAssignments.principalId)))
    .where(
      and(
        eq(roleAssignments.scopeId, workspaceId),
        inArray(iamRoles.key, Object.keys(RELATION_OF_ROLE)),
        sql`${roleAssignments.objectType} IS NOT NULL`,
        or(isNull(roleAssignments.expiresAt), gt(roleAssignments.expiresAt, sql`now()`)),
      ),
    );
  const out: RelationRow[] = options.declared === false ? [] : await declaredRows(workspaceId);
  for (const r of rows) {
    if (!r.objectType || !r.objectId) continue;
    // `agent-user` rows are audience grants of agents, secrets and connections; only agents' are the `user` relation here.
    if (r.roleKey === 'agent-user' && r.objectType !== 'agent') continue;
    const subject: AccessSubject | null =
      r.principalType === 'user'
        ? { type: 'user', id: r.principalId }
        : r.principalType === 'group'
          ? { type: 'group', id: r.principalId }
          : r.principalType === 'project'
            ? { type: 'members' }
            : r.principalType === 'service_account' && r.agentName
              ? { type: 'agent', id: r.agentName }
              : null;
    if (!subject) continue;
    out.push({
      assignmentId: r.assignmentId,
      objectType: r.objectType,
      objectId: r.objectId,
      relation: RELATION_OF_ROLE[r.roleKey]!,
      subject,
      source: r.source,
      grantedBy: r.grantedBy,
      createdAt: r.createdAt.toISOString(),
    });
  }
  return out;
}

/** The relations kortix.yaml declares (`agents.<name>.access`), as rows: source `config`, revoked by editing the file. */
async function declaredRows(workspaceId: string): Promise<RelationRow[]> {
  const { declaredKey, loadDeclaredAccess } = await import('../projects/surface');
  return (await loadDeclaredAccess(workspaceId)).map((d) => ({
    assignmentId: `config:${declaredKey(d)}`,
    objectType: d.objectType,
    objectId: d.objectId,
    relation: d.relation,
    subject: { type: 'agent' as const, id: d.agent },
    source: 'config',
    grantedBy: null,
    createdAt: '',
  }));
}

export function rowTuples(workspaceId: string, rows: readonly RelationRow[]): Tuple[] {
  return rows.map((r) => {
    const { object, relation } = objectOfRow(workspaceId, r.objectType, r.objectId, r.relation);
    return { object, relation, subject: toSubjectRef(workspaceId, r.subject) };
  });
}

/**
 * Facts the model needs that no row states: every agent belongs to its
 * workspace and edits itself; the workspace belongs to its account; and the
 * caller's standing as a workspace admin (decided by the role engine).
 */
export function factStore(input: { workspaceId: string; accountId: string; admins?: readonly SubjectRef[]; members?: readonly SubjectRef[] }): TupleStore {
  const prefix = `${input.workspaceId}/`;
  return {
    read: async (object, relation) => {
      if (object.type === 'agent' && object.id.startsWith(prefix)) {
        if (relation === 'workspace') return [{ type: 'workspace', id: input.workspaceId }];
        if (relation === 'self') return [{ type: 'agent', id: object.id }];
      }
      if (object.type === 'workspace' && object.id === input.workspaceId) {
        if (relation === 'account') return [{ type: 'account', id: input.accountId }];
        if (relation === 'admin') return input.admins ?? [];
        if (relation === 'member') return input.members ?? [];
      }
      return [];
    },
  };
}

/** One check against the workspace's relations and facts. */
export async function checkRelation(input: {
  workspaceId: string;
  accountId: string;
  subject: SubjectRef;
  permission: string;
  resource: ObjectRef;
  rows?: readonly RelationRow[];
  admins?: readonly SubjectRef[];
  members?: readonly SubjectRef[];
  /** Tuples the caller knows and no row holds: the subject's groups. */
  extra?: readonly Tuple[];
}): Promise<CheckResult> {
  const rows = input.rows ?? (await loadRelationRows(input.workspaceId));
  const store = unionStore(memoryStore([...rowTuples(input.workspaceId, rows), ...(input.extra ?? [])]), factStore(input));
  return check(MODEL, store, { object: input.resource, relation: input.permission, subject: input.subject });
}
