/**
 * An account of a Kortix agent-identity connector needs no sign-in: Kortix
 * mints its credential, the account's empty encrypted state (./state.ts), the
 * first time the account is set up or used. Idempotent.
 */
import { and, eq, ne } from 'drizzle-orm';
import { connectorConnections } from '@kortix/db';
import { db } from '../../shared/db';
import { resolveConnectionCredentialValue, upsertConnectionCredential } from '../credentials';
import { kortixAgentServiceForUrl, type KortixAgentService } from './host';
import { encodeAccountState } from './state';

export async function ensureKortixAgentAccount(input: {
  projectId: string;
  connectorId: string;
  connectionId: string;
  service: KortixAgentService;
}): Promise<string> {
  const existing = await resolveConnectionCredentialValue({ connectorId: input.connectorId, connectionId: input.connectionId });
  if (existing !== null) return existing;
  const value = encodeAccountState({ ...input, data: {} });
  // Lands only on a live account: minting never turns a revoked account back on.
  await upsertConnectionCredential({ ...input, value });
  return value;
}

/**
 * A person added an account to a connector: when it is a Kortix agent-identity
 * connector, mint the account now, so it is ready with no sign-in step. True
 * when it minted (or found) the credential; false for any other connector.
 */
export async function provisionKortixAgentAccountIfOwn(input: {
  projectId: string;
  connectorId: string;
  connectionId: string;
  providerType: string;
  config: unknown;
}): Promise<boolean> {
  if (input.providerType !== 'mcp') return false;
  const service = kortixAgentServiceForUrl(String((input.config as { url?: unknown } | null)?.url ?? ''));
  if (!service) return false;
  await ensureKortixAgentAccount({ projectId: input.projectId, connectorId: input.connectorId, connectionId: input.connectionId, service });
  return true;
}

/**
 * Why a person may not add this account, or null. A Kortix agent-identity
 * connector keeps exactly one account: inside it every agent, and every
 * person calling on their own, has a private key ring (./caller.ts), so a
 * second account would only split the same callers across two of them.
 * Re-adding the existing account by its label stays allowed (it repairs it).
 */
export async function kortixAgentAccountRefusal(input: {
  connectorId: string;
  providerType: string;
  config: unknown;
  label: string;
}): Promise<string | null> {
  if (input.providerType !== 'mcp') return null;
  if (!kortixAgentServiceForUrl(String((input.config as { url?: unknown } | null)?.url ?? ''))) return null;
  const [other] = await db
    .select({ label: connectorConnections.label })
    .from(connectorConnections)
    .where(
      and(
        eq(connectorConnections.connectorId, input.connectorId),
        // Only the shared account counts: a member-owned row is reachable by
        // its owner alone, so it must never refuse anyone else's add.
        eq(connectorConnections.ownerType, 'project'),
        ne(connectorConnections.status, 'revoked'),
        ne(connectorConnections.label, input.label),
      ),
    )
    .limit(1);
  return other
    ? 'This connector keeps one account: inside it every agent, and every person calling on their own, has a private key ring. Use that account.'
    : null;
}
