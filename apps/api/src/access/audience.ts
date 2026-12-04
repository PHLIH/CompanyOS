/**
 * Who may use one project secret or one connector account, decided by the
 * access model (packages/access): the rows a decider loaded become tuples,
 * then `can_use` is checked once per subject.
 *
 * The audience is the object grants in `kortix.role_assignments` with
 * object_type `secret` or `connection` (role `agent-user`). Each row is a
 * `user` tuple: a person `user:<id>`, a group `group:<id>#member`, an agent
 * `agent:<service account id>`, the project `workspace#member`. An object
 * with no row is open to every member: the same `workspace#member` tuple.
 * A personal connector account is an `owner` tuple.
 *
 * Pure and synchronous: the caller passes the rows and the person's groups.
 * One object is checked alone, so its ids only name it inside the check.
 */
import { MODEL, checkSync, memoryStore, type ObjectRef, type SubjectRef, type Tuple } from '@kortix/access';

export type AudienceObjectType = 'secret' | 'connection';

export interface AudienceGrant {
  principalType: string;
  principalId: string;
}

/** Who a decision acts as. Null or empty fields mean "nobody of that kind". */
export interface AudienceSubject {
  personId: string | null;
  groupIds: ReadonlySet<string>;
  /** The agent's service-account id. */
  agentId: string | null;
}

/** Which subjects the audience names. The decider ranks them. */
export interface AudienceMatch {
  /** Every member: no row, or a `project` row. */
  everyone: boolean;
  /** The person, directly or through one of their groups. */
  person: boolean;
  /** The agent. */
  agent: boolean;
}

const WORKSPACE = 'workspace';
const EVERY_MEMBER: SubjectRef = { type: 'workspace', id: WORKSPACE, relation: 'member' };
const objectOf = (type: AudienceObjectType): ObjectRef => ({ type, id: `${WORKSPACE}/object` });

/** The tuple subject of one grant row; null for a kind the audience does not know (it names nobody). */
function grantSubject(grant: AudienceGrant): SubjectRef | null {
  if (grant.principalType === 'project') return EVERY_MEMBER;
  if (grant.principalType === 'user') return { type: 'user', id: grant.principalId };
  if (grant.principalType === 'group') return { type: 'group', id: grant.principalId, relation: 'member' };
  if (grant.principalType === 'service_account') return { type: 'agent', id: grant.principalId };
  return null;
}

/** One object's audience rows as `user` tuples. */
export function audienceTuples(type: AudienceObjectType, grants: readonly AudienceGrant[] | undefined): Tuple[] {
  const object = objectOf(type);
  // No row: open to every member, which is what the object meant before audiences existed.
  if (!grants || grants.length === 0) return [{ object, relation: 'user', subject: EVERY_MEMBER }];
  const tuples: Tuple[] = [];
  for (const grant of grants) {
    const subject = grantSubject(grant);
    if (subject) tuples.push({ object, relation: 'user', subject });
  }
  return tuples;
}

/** One object's audience rows, checked for every member, the person and the agent. */
export function audienceMatch(
  type: AudienceObjectType,
  grants: readonly AudienceGrant[] | undefined,
  subject: AudienceSubject,
): AudienceMatch {
  const tuples = audienceTuples(type, grants);
  const person: SubjectRef | null = subject.personId ? { type: 'user', id: subject.personId } : null;
  if (person) for (const groupId of subject.groupIds) tuples.push({ object: { type: 'group', id: groupId }, relation: 'member', subject: person });
  const store = memoryStore(tuples);
  const canUse = (s: SubjectRef) => checkSync(MODEL, store, { object: objectOf(type), relation: 'can_use', subject: s }).allowed;
  return {
    everyone: canUse(EVERY_MEMBER),
    person: person !== null && canUse(person),
    agent: Boolean(subject.agentId) && canUse({ type: 'agent', id: subject.agentId! }),
  };
}

/** Does the person own the personal object? Its `owner` tuple, then one `can_use` check. */
export function ownerMayUse(type: AudienceObjectType, ownerId: string | null, personId: string | null): boolean {
  if (!ownerId || !personId) return false;
  const object = objectOf(type);
  const store = memoryStore([{ object, relation: 'owner', subject: { type: 'user', id: ownerId } }]);
  return checkSync(MODEL, store, { object, relation: 'can_use', subject: { type: 'user', id: personId } }).allowed;
}
