/**
 * Reads and writes of `agent_connector_access`: what an agent may do on a
 * connector, one row per account it may run as, each with its rule set.
 * The decisions are pure, in `iam/agent-connector-access.ts`.
 *
 * Every principal that carries an agent grant gets its rows joined here
 * (`joinAgentConnectorAccess`), on the request that resolves it: a change
 * applies from the next call.
 */
import type { AgentConnectorAccessEntry, AgentGrant } from '@kortix/db';
import { agentConnectorAccess, connectorConnections, connectorPolicySets, connectors } from '@kortix/db';
import { isBuiltInConnector } from '@kortix/shared/built-in-connectors';
import { and, eq, inArray } from 'drizzle-orm';
import { withConnectorAccess } from '../iam/agent-connector-access';
import { recordAuditEvent } from '../shared/audit';
import { db } from '../shared/db';

/** Every access row of these agents in one project, by agent name. */
export async function loadAgentConnectorAccess(
  projectId: string,
  agentNames: readonly string[],
): Promise<Map<string, AgentConnectorAccessEntry[]>> {
  const names = [...new Set(agentNames.filter(Boolean))];
  const byAgent = new Map<string, AgentConnectorAccessEntry[]>();
  if (names.length === 0) return byAgent;
  const rows = await db
    .select({
      agentName: agentConnectorAccess.agentName,
      slug: connectors.slug,
      connectionId: agentConnectorAccess.connectionId,
      policySet: agentConnectorAccess.policySet,
      isDefault: agentConnectorAccess.isDefault,
    })
    .from(agentConnectorAccess)
    .innerJoin(connectors, eq(connectors.connectorId, agentConnectorAccess.connectorId))
    .where(and(eq(agentConnectorAccess.projectId, projectId), inArray(agentConnectorAccess.agentName, names)));
  for (const { agentName, ...entry } of rows) {
    const list = byAgent.get(agentName);
    if (list) list.push(entry);
    else byAgent.set(agentName, [entry]);
  }
  return byAgent;
}

/** The grant and its ancestors' grants, each with its access rows joined. One read. */
export async function joinAgentConnectorAccess(
  projectId: string,
  agentGrant: AgentGrant | null,
  ancestorGrants: readonly (AgentGrant | null)[],
): Promise<{ agentGrant: AgentGrant | null; ancestorGrants: (AgentGrant | null)[] }> {
  const names = [agentGrant, ...ancestorGrants].flatMap((grant) => (grant?.agent ? [grant.agent] : []));
  if (names.length === 0) return { agentGrant, ancestorGrants: [...ancestorGrants] };
  const byAgent = await loadAgentConnectorAccess(projectId, names);
  const join = (grant: AgentGrant | null) => withConnectorAccess(grant, (grant && byAgent.get(grant.agent)) ?? []);
  return { agentGrant: join(agentGrant), ancestorGrants: ancestorGrants.map(join) };
}

export interface AgentAccessInput {
  /** Null for a connector with no account (Kortix, Kortix Toolbox). */
  connection_id: string | null;
  /** Null = the connector's base rules. */
  policy_set: string | null;
  default?: boolean;
}

export type SetAgentAccessResult =
  | { ok: true; entries: AgentConnectorAccessEntry[] }
  | { ok: false; status: 400 | 403 | 404; code: string; error: string };

/**
 * Replace what one agent may do on one connector: the accounts it runs as,
 * each with its rule set. An empty list removes its rows, and kortix.yaml
 * decides again. A private account is given only by its owner; an account
 * owned by an agent is reachable by nobody and never given. One row is the
 * default (the first when none is marked).
 */
export async function setAgentConnectorAccess(input: {
  projectId: string;
  accountId: string;
  userId: string;
  agentName: string;
  slug: string;
  entries: readonly AgentAccessInput[];
}): Promise<SetAgentAccessResult> {
  const fail = (status: 400 | 403 | 404, code: string, error: string): SetAgentAccessResult => ({ ok: false, status, code, error });
  const [connector] = await db
    .select({ connectorId: connectors.connectorId, slug: connectors.slug })
    .from(connectors)
    .where(and(eq(connectors.projectId, input.projectId), eq(connectors.slug, input.slug)))
    .limit(1);
  if (!connector) return fail(404, 'connector_not_found', `No connector "${input.slug}" in this workspace.`);
  const builtIn = isBuiltInConnector(connector.slug);

  const ids = input.entries.map((entry) => entry.connection_id);
  if (new Set(ids).size !== ids.length) return fail(400, 'duplicate_account', 'Each account appears once.');
  if (builtIn ? ids.some((id) => id !== null) || ids.length > 1 : ids.some((id) => id === null)) {
    return fail(
      400,
      'invalid_account',
      builtIn
        ? `${connector.slug} has no accounts: it acts as its caller. Send one entry with connection_id null.`
        : 'Each entry names an account (connection_id).',
    );
  }
  const [accounts, sets] = await Promise.all([
    ids.some(Boolean)
      ? db
          .select({
            connectionId: connectorConnections.connectionId,
            connectorId: connectorConnections.connectorId,
            ownerType: connectorConnections.ownerType,
            ownerId: connectorConnections.ownerId,
            status: connectorConnections.status,
          })
          .from(connectorConnections)
          .where(inArray(connectorConnections.connectionId, ids.filter((id): id is string => id !== null)))
      : Promise.resolve([]),
    db.select({ name: connectorPolicySets.name }).from(connectorPolicySets).where(eq(connectorPolicySets.connectorId, connector.connectorId)),
  ]);
  for (const entry of input.entries) {
    if (entry.policy_set !== null && !sets.some((set) => set.name === entry.policy_set)) {
      return fail(400, 'policy_set_missing', `${connector.slug} has no rule set "${entry.policy_set}".`);
    }
    if (entry.connection_id === null) continue;
    const account = accounts.find((a) => a.connectionId === entry.connection_id);
    if (!account || account.connectorId !== connector.connectorId || account.status !== 'active') {
      return fail(404, 'account_not_found', `No active ${connector.slug} account ${entry.connection_id}.`);
    }
    if (account.ownerType === 'agent') return fail(400, 'account_not_givable', 'No caller can reach this account (its owner type is agent). Connect a workspace or personal account, then give that one.');
    if (account.ownerType === 'member' && account.ownerId !== input.userId) {
      return fail(403, 'account_owner_only', "Only the person who owns a private account can give it to an agent.");
    }
  }

  const marked = input.entries.findIndex((entry) => entry.default === true);
  const defaultIndex = input.entries.length === 0 ? -1 : marked >= 0 ? marked : 0;
  const entries: AgentConnectorAccessEntry[] = input.entries.map((entry, index) => ({
    slug: connector.slug,
    connectionId: entry.connection_id,
    policySet: entry.policy_set,
    isDefault: index === defaultIndex,
  }));
  await db.transaction(async (tx) => {
    await tx
      .delete(agentConnectorAccess)
      .where(
        and(
          eq(agentConnectorAccess.projectId, input.projectId),
          eq(agentConnectorAccess.agentName, input.agentName),
          eq(agentConnectorAccess.connectorId, connector.connectorId),
        ),
      );
    if (entries.length === 0) return;
    await tx.insert(agentConnectorAccess).values(
      entries.map((entry) => ({
        projectId: input.projectId,
        agentName: input.agentName,
        connectorId: connector.connectorId,
        connectionId: entry.connectionId,
        policySet: entry.policySet,
        isDefault: entry.isDefault,
        grantedBy: input.userId,
      })),
    );
  });
  await recordAuditEvent({
    accountId: input.accountId,
    projectId: input.projectId,
    actorType: 'human',
    actorUserId: input.userId,
    agentName: input.agentName,
    source: 'connectors',
    action: 'connector.agent_access.set',
    outcome: 'success',
    resourceType: 'connector',
    resourceId: connector.connectorId,
    metadata: {
      agent: input.agentName,
      connector: connector.slug,
      accounts: entries.map((entry) => ({ connection_id: entry.connectionId, policy_set: entry.policySet, default: entry.isDefault })),
    },
  });
  return { ok: true, entries };
}
