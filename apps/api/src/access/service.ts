/**
 * The access API's service: list, grant and revoke relations on one
 * workspace's resources, and explain a decision. Takes an `Actor` and plain
 * values (routes in projects/routes/access.ts).
 *
 * Who may grant or revoke a relation on a resource: whoever may manage it
 * (`can_manage`): its owner, or a workspace admin (the role engine:
 * `project.members.manage`). The last owner of a resource cannot be revoked
 * while it has no other manager than the workspace's admins: that is fine,
 * admins manage everything; the rule only stops removing oneself into a
 * resource nobody but admins can share, which needs no guard.
 */
import { HTTPException } from 'hono/http-exception';
import { MODEL, authorize as decide, explain as explainLines, memoryStore, unionStore, type AuthorizeResult, type ObjectRef, type SubjectRef } from '@kortix/access';
import { PROJECT_ACTIONS, SYSTEM_ACTOR, assignRole, authorize, revokeAssignment, type Actor, type ObjectType } from '../iam';
import { logger } from '../lib/logger';
import { ensureAgentServiceAccount } from '../repositories/service-accounts';
import {
  GRANTABLE,
  ROLE_OF_RELATION,
  agentObjectId,
  checkRelation,
  factStore,
  loadRelationRows,
  resourceObjectRef,
  rowTuples,
  toSubjectRef,
  type AccessSubject,
  type RelationRow,
} from './relations';

export interface AccessResource {
  type: string;
  /** An agent name, `*` (every object of the type), or the workspace id for `workspace`. */
  id: string;
  /** A trigger's agent: the agent's managers manage the trigger. The route reads it from the config. */
  agent?: string;
}

const objectRef = resourceObjectRef;

function invalid(message: string): never {
  throw new HTTPException(400, { message, res: new Response(JSON.stringify({ error: message, code: 'access_invalid' }), { status: 400, headers: { 'content-type': 'application/json' } }) });
}

function forbidden(message: string): never {
  throw new HTTPException(403, { message, res: new Response(JSON.stringify({ error: message, code: 'access_manage_required' }), { status: 403, headers: { 'content-type': 'application/json' } }) });
}

/** Is the actor a workspace admin by role? */
async function isWorkspaceAdmin(actor: Actor, workspaceId: string): Promise<boolean> {
  return (await authorize(actor, PROJECT_ACTIONS.PROJECT_MEMBERS_MANAGE, { type: 'project', id: workspaceId })).allowed;
}

/** The person an actor is, as a subject. */
const personOf = (actor: Actor): SubjectRef => ({ type: 'user', id: actor.userId });

/** May the actor manage `resource` (grant and revoke on it)? */
export async function mayManage(actor: Actor, workspaceId: string, accountId: string, resource: AccessResource, rows?: readonly RelationRow[]): Promise<boolean> {
  if (await isWorkspaceAdmin(actor, workspaceId)) return true;
  if (resource.type === 'workspace' || resource.id === '*') return false;
  const object = objectRef(workspaceId, resource);
  const extra = resource.type === 'trigger' && resource.agent ? [{ object, relation: 'agent', subject: { type: 'agent', id: agentObjectId(workspaceId, resource.agent) } }] : [];
  const result = await checkRelation({ workspaceId, accountId, subject: personOf(actor), permission: 'can_manage', resource: object, extra, ...(rows ? { rows } : {}) });
  return result.allowed;
}

/** The workspace's relation rows, optionally only those on one resource or of one subject. */
export async function listAccess(workspaceId: string, filter: { resource?: AccessResource; subject?: AccessSubject }): Promise<RelationRow[]> {
  const rows = await loadRelationRows(workspaceId);
  return rows.filter((r) => {
    if (filter.resource && !(r.objectType === filter.resource.type && (filter.resource.type === 'workspace' || r.objectId === filter.resource.id))) return false;
    if (filter.subject) {
      if (r.subject.type !== filter.subject.type) return false;
      if (filter.subject.type !== 'members' && r.subject.type !== 'members' && r.subject.id !== filter.subject.id) return false;
    }
    return true;
  });
}

function validate(resource: AccessResource, relation: string): void {
  const relations = GRANTABLE[resource.type];
  if (!relations) invalid(`Access cannot be granted on a ${resource.type}. Types: ${Object.keys(GRANTABLE).join(', ')}.`);
  if (!relations.includes(relation)) invalid(`A ${resource.type} has no relation "${relation}". Relations: ${relations.join(', ')}.`);
  if (resource.id === '*' && relation === 'owner') invalid('Ownership names one resource, not every resource of a type.');
}

/** The principal a subject is stored as. */
async function principalOf(accountId: string, workspaceId: string, subject: AccessSubject): Promise<{ type: 'user' | 'group' | 'service_account' | 'project'; id: string }> {
  if (subject.type === 'members') return { type: 'project', id: workspaceId };
  if (subject.type === 'agent') return { type: 'service_account', id: await ensureAgentServiceAccount({ accountId, projectId: workspaceId, agentName: subject.id }) };
  return { type: subject.type, id: subject.id };
}

function storedObject(workspaceId: string, resource: AccessResource): { type: ObjectType; id: string } {
  return { type: resource.type as ObjectType, id: resource.type === 'workspace' ? workspaceId : resource.id };
}

/**
 * The person who creates an agent, skill or trigger owns it: they edit it and
 * decide who else may. Written by the create routes after the create commits;
 * a failure is logged, never the create's.
 */
export async function recordCreator(input: { workspaceId: string; accountId: string; resource: AccessResource; userId: string }): Promise<void> {
  try {
    await assignRole(SYSTEM_ACTOR, input.accountId, {
      roleKey: ROLE_OF_RELATION.owner!,
      principal: { type: 'user', id: input.userId },
      scope: { type: 'project', id: input.workspaceId },
      object: storedObject(input.workspaceId, input.resource),
      grantedBy: input.userId,
      source: 'manual',
    });
  } catch (error) {
    logger.warn('[access] could not record the creator as owner', {
      workspaceId: input.workspaceId,
      resource: `${input.resource.type}:${input.resource.id}`,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function grantAccess(
  actor: Actor,
  input: { workspaceId: string; accountId: string; resource: AccessResource; relation: string; subject: AccessSubject },
): Promise<RelationRow> {
  validate(input.resource, input.relation);
  if (!(await mayManage(actor, input.workspaceId, input.accountId, input.resource))) {
    forbidden(`Only a person who manages ${input.resource.type} "${input.resource.id}" may change who has access to it.`);
  }
  await assignRole(SYSTEM_ACTOR, input.accountId, {
    roleKey: ROLE_OF_RELATION[input.relation]!,
    principal: await principalOf(input.accountId, input.workspaceId, input.subject),
    scope: { type: 'project', id: input.workspaceId },
    object: storedObject(input.workspaceId, input.resource),
    grantedBy: actor.userId,
    source: 'manual',
  });
  const rows = await listAccess(input.workspaceId, { resource: input.resource, subject: input.subject });
  const row = rows.find((r) => r.relation === input.relation);
  if (!row) throw new Error('the grant was written but cannot be read back');
  return row;
}

export async function revokeAccess(
  actor: Actor,
  input: { workspaceId: string; accountId: string; resource: AccessResource; relation: string; subject: AccessSubject },
): Promise<{ revoked: boolean }> {
  validate(input.resource, input.relation);
  if (!(await mayManage(actor, input.workspaceId, input.accountId, input.resource))) {
    forbidden(`Only a person who manages ${input.resource.type} "${input.resource.id}" may change who has access to it.`);
  }
  const rows = await listAccess(input.workspaceId, { resource: input.resource, subject: input.subject });
  const row = rows.find((r) => r.relation === input.relation && r.source !== 'config') ?? rows.find((r) => r.relation === input.relation);
  if (!row) return { revoked: false };
  if (row.source === 'config') invalid(`This access is declared in kortix.yaml (agents.${input.subject.type === 'agent' ? input.subject.id : '<name>'}.access). Remove it there.`);
  await revokeAssignment(SYSTEM_ACTOR, input.accountId, row.assignmentId, { skipWriterAuthz: true });
  return { revoked: true };
}

/** Why `subject` has (or lacks) `permission` on `resource`, step by step. */
export async function explainAccess(
  actor: Actor,
  input: { workspaceId: string; accountId: string; subject: AccessSubject; permission: string; resource: AccessResource; onBehalfOf?: AccessSubject | null },
): Promise<AuthorizeResult & { lines: string[] }> {
  const rows = await loadRelationRows(input.workspaceId);
  const subject = toSubjectRef(input.workspaceId, input.subject);
  const onBehalfOf = input.onBehalfOf ? toSubjectRef(input.workspaceId, input.onBehalfOf) : null;
  // A person's standing as a workspace admin comes from the role engine.
  const admins: SubjectRef[] = [];
  if (input.subject.type === 'user' && input.subject.id === actor.userId && (await isWorkspaceAdmin(actor, input.workspaceId))) admins.push(subject);
  const store = unionStore(memoryStore(rowTuples(input.workspaceId, rows)), factStore({ workspaceId: input.workspaceId, accountId: input.accountId, admins }));
  const result = await decide(
    { model: MODEL, store },
    { subject, onBehalfOf, permission: input.permission, resource: objectRef(input.workspaceId, input.resource) },
  );
  return { ...result, lines: explainLines(result) };
}
