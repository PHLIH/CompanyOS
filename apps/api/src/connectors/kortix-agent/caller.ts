/**
 * Whose vault a call reads and writes. Kortix Vault is per agent: every agent
 * has its own vault (stored as a "ring" of the account state), and no other
 * agent or session sees into it, however the connector account is shared.
 *
 * The caller comes from the gateway (./host.ts caller headers), never from the
 * call's arguments:
 *   - a session call is the session's agent: `["agent", <name>]`. My Kortix is
 *     one agent name for every member but a personal agent, so its ring is also
 *     the person's who started the session: `["agent", "mykortix", <user id>]`;
 *   - a call with no session but an agent's token (an agent key) is that
 *     agent: `["agent", <name>]`;
 *   - a call with neither (a person's own CLI or API call) is that person's
 *     own ring: `["person", <user id>]`.
 *
 * A key is the JSON of that tuple, so no agent name can stand in for another
 * field (an agent named `mykortix:<id>` never reaches that person's ring), and
 * an agent name that is not a plain slug is refused outright.
 *
 * A person (a call with no session) can also hand an item to a named agent's
 * vault ({@link agentRingFor}); an agent session never reaches another vault.
 */
import { and, eq } from 'drizzle-orm';
import { projectSessions } from '@kortix/db';
import { SLUG_RE } from '@kortix/manifest-schema';
import { canonicalAgentName, isMyKortixAgentName } from '@kortix/shared';
import { db } from '../../shared/db';
import { actorForUser, authorize, PROJECT_ACTIONS } from '../../iam';
import { accountKeyOfWorkspace } from '../../workspaces/rows';

export interface CallerRing {
  /** The ring's key in the account state. */
  key: string;
  /** Who owns it, in words an agent reads back. */
  owner: string;
  /** The person calling outside any session; null for an agent session. */
  personId: string | null;
}

/** The call names no session or person this server can place. */
export class UnknownCaller extends Error {}


const ringKey = (...parts: string[]) => JSON.stringify(parts);

/** The agent name a session or a person gives, as a ring keys it; null when kortix.yaml could not declare it. */
function agentSlug(name: string | null | undefined): string | null {
  const agent = canonicalAgentName(name ?? '') || 'default';
  return SLUG_RE.test(agent) ? agent : null;
}

type SessionLookup = (projectId: string, sessionId: string) => Promise<{ agentName: string; createdBy: string | null } | null>;

const lookupSession: SessionLookup = async (projectId, sessionId) => {
  const [row] = await db
    .select({ agentName: projectSessions.agentName, createdBy: projectSessions.createdBy })
    .from(projectSessions)
    .where(and(eq(projectSessions.sessionId, sessionId), eq(projectSessions.projectId, projectId)))
    .limit(1);
  return row ?? null;
};

let sessionOf: SessionLookup = lookupSession;
/** Tests answer the session lookup; never called in production. */
export function setCallerSessionLookupForTests(fn: SessionLookup | null): void {
  sessionOf = fn ?? lookupSession;
}

export async function callerRing(input: { projectId: string; sessionId: string | null; userId: string | null; agent?: string | null }): Promise<CallerRing> {
  if (input.sessionId) {
    const session = await sessionOf(input.projectId, input.sessionId);
    if (!session) throw new UnknownCaller('the calling session is not a session of this workspace');
    // A name kortix.yaml could not declare (its agent slug rule) never keys a ring.
    const agent = agentSlug(session.agentName);
    if (!agent) throw new UnknownCaller('the calling session names an agent Kortix Vault does not accept');
    if (isMyKortixAgentName(agent)) {
      if (!session.createdBy) throw new UnknownCaller('this My Kortix session names no person, so it has no vault');
      return { key: ringKey('agent', agent, session.createdBy), owner: 'My Kortix of the person who started this session', personId: null };
    }
    return { key: ringKey('agent', agent), owner: `agent ${agent}`, personId: null };
  }
  if (input.agent) {
    const agent = agentSlug(input.agent);
    if (!agent || isMyKortixAgentName(agent)) throw new UnknownCaller('the calling token names an agent Kortix Vault does not accept');
    return { key: ringKey('agent', agent), owner: `agent ${agent}`, personId: null };
  }
  if (input.userId) return { key: ringKey('person', input.userId), owner: 'you (a call outside an agent session)', personId: input.userId };
  throw new UnknownCaller('a call needs a session or a person to have a vault');
}

type ManagesAgents = (projectId: string, userId: string) => Promise<boolean>;

/** Connector administration: the permission the connector's agent list needs too. */
const managesAgentsInIam: ManagesAgents = async (projectId, userId) => {
  const accountId = await accountKeyOfWorkspace(projectId);
  if (!accountId) return false;
  const verdict = await authorize(actorForUser(userId, accountId), PROJECT_ACTIONS.PROJECT_CONNECTOR_WRITE, { type: 'project', id: projectId });
  return verdict.allowed;
};

let managesAgents: ManagesAgents = managesAgentsInIam;
/** Tests answer the permission check; never called in production. */
export function setCallerManagesAgentsForTests(fn: ManagesAgents | null): void {
  managesAgents = fn ?? managesAgentsInIam;
}

/**
 * The vault of the agent a person names, so the person can hand it a login.
 * My Kortix is the person's own My Kortix. Throws {@link UnknownCaller} for an
 * agent (it keeps to its own vault), for a person without connector
 * administration (`project.connector.write`) on this workspace, and for a name
 * that is not an agent slug.
 */
export async function agentRingFor(caller: CallerRing, agentName: string, projectId: string): Promise<CallerRing> {
  if (!caller.personId) throw new UnknownCaller('only a person can reach another vault; an agent keeps to its own (leave out agent)');
  if (!(await managesAgents(projectId, caller.personId))) {
    throw new UnknownCaller("handing items to an agent's vault needs connector administration (project.connector.write) in this workspace");
  }
  const agent = agentSlug(agentName);
  if (!agent) throw new UnknownCaller(`"${agentName.slice(0, 60)}" is not an agent name`);
  if (isMyKortixAgentName(agent)) return { key: ringKey('agent', agent, caller.personId), owner: 'your My Kortix', personId: caller.personId };
  return { key: ringKey('agent', agent), owner: `agent ${agent}`, personId: caller.personId };
}
