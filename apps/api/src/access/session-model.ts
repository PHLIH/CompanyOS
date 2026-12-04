/**
 * Session visibility and sharing as tuples of the access model
 * (packages/access, type `session`): the facts `connectors/share.ts` reads
 * (`project_sessions` creator, visibility and spawn link, the grant rows, the
 * channel verdict, account oversight, manager standing) become the tuples of
 * one session, and a synchronous check decides. Pure: callers pass what they
 * loaded. The design: .agents/skills/learnings/work/access-control/.
 *
 * Every decision builds its own tuples, so one workspace id serves: the
 * workspace the project gate admitted the caller to.
 */
import { MODEL, checkSync, memoryStore, type SubjectRef, type Tuple } from '@kortix/access';

const WORKSPACE = { type: 'workspace', id: 'current' } as const;

/** The facts of one session row. */
export interface SessionFacts {
  sessionId: string;
  /** `project_sessions.visibility`: `private`, `project` or `restricted`. */
  visibility: string;
  /** `created_by`; null or empty names nobody. */
  ownerId: string | null;
  /** `project_session_grants` rows; they count only on a restricted session. */
  grants?: ReadonlyArray<{ principalType: string; principalId: string }>;
  /** `metadata.spawned_by_session` when it is a string. */
  spawnedBy?: string | null;
  /** `isTriggerRunSession`: a trigger's run or a worker it spawned. */
  triggerRun?: boolean;
  /** `created_by` is a service account or empty (`sessionOwnerIsMachine`). */
  ownerIsMachine?: boolean;
}

/** The facts of the caller, as the loader resolved them. */
export interface SessionCaller {
  userId: string;
  groupIds: readonly string[];
  /** The session the credential is bound to (a session token); null for a person. */
  boundCredentialSessionId: string | null;
  /** Manager standing in the workspace (`project.members.manage`, or `project.trigger.update` on a trigger run). */
  canManageProject?: boolean;
  /** The account lets admins open every session and the caller is an account owner or admin. */
  accountSessionOversight?: boolean;
  /** The caller sees the session's channel (`spaceVisibleFor`). */
  spaceVisible?: boolean;
}

export const personSubject = (userId: string): SubjectRef => ({ type: 'user', id: userId });
export const tokenSubject = (sessionId: string): SubjectRef => ({ type: 'session', id: sessionId });

/**
 * The tuples of one session for one caller. Oversight and manager standing
 * are a person's powers: a session token never carries them, so they are
 * written only for a caller with no binding.
 */
export function sessionTuples(session: SessionFacts, caller: SessionCaller): Tuple[] {
  const object = { type: 'session', id: session.sessionId };
  const person = personSubject(caller.userId);
  const human = caller.boundCredentialSessionId === null;
  const tuples: Tuple[] = [];
  const add = (relation: string, subject: SubjectRef) => tuples.push({ object, relation, subject });
  const addWorkspace = (relation: string, subject: SubjectRef) => tuples.push({ object: WORKSPACE, relation, subject });

  add('workspace', WORKSPACE);
  // The project gate admitted the caller: a workspace member.
  addWorkspace('member', person);
  for (const groupId of caller.groupIds) tuples.push({ object: { type: 'group', id: groupId }, relation: 'member', subject: person });
  if (session.ownerId) add('owner', personSubject(session.ownerId));
  if (session.visibility === 'project') add('viewer', { ...WORKSPACE, relation: 'member' });
  if (session.visibility === 'restricted') {
    for (const g of session.grants ?? []) {
      if (g.principalType === 'member') add('viewer', personSubject(g.principalId));
      else if (g.principalType === 'group') add('viewer', { type: 'group', id: g.principalId, relation: 'member' });
    }
  }
  add('token_owner', tokenSubject(session.sessionId));
  if (typeof session.spawnedBy === 'string') add('token_owner', tokenSubject(session.spawnedBy));
  if (session.triggerRun) add('trigger_run_of', WORKSPACE);
  if (session.ownerIsMachine) add('unowned_in', WORKSPACE);
  if (human && caller.canManageProject) addWorkspace('session_manager', person);
  if (human && caller.accountSessionOversight === true) add('overseer', person);
  if (caller.spaceVisible) {
    add('in_channel_view', person);
    if (!human) add('in_channel_view', tokenSubject(caller.boundCredentialSessionId!));
  }
  return tuples;
}

/**
 * Does the caller hold `relation` on the session? A session token holds it
 * through its session (`token_owner`) or through the person it acts for.
 */
export function sessionAllows(relation: string, session: SessionFacts, caller: SessionCaller): boolean {
  const store = memoryStore(sessionTuples(session, caller));
  const object = { type: 'session', id: session.sessionId };
  if (checkSync(MODEL, store, { object, relation, subject: personSubject(caller.userId) }).allowed) return true;
  const bound = caller.boundCredentialSessionId;
  return bound !== null && checkSync(MODEL, store, { object, relation, subject: tokenSubject(bound) }).allowed;
}

/** Does the session token bound to `boundCredentialSessionId` own the session (its own, or one it spawned)? */
export function tokenOwnsSession(boundCredentialSessionId: string | null, session: Pick<SessionFacts, 'sessionId' | 'spawnedBy'>): boolean {
  if (boundCredentialSessionId === null) return false;
  const store = memoryStore(sessionTuples({ ...session, visibility: 'private', ownerId: null }, { userId: '', groupIds: [], boundCredentialSessionId }));
  return checkSync(MODEL, store, { object: { type: 'session', id: session.sessionId }, relation: 'token_owner', subject: tokenSubject(boundCredentialSessionId) }).allowed;
}
