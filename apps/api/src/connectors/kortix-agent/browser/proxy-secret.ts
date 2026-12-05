/**
 * A Browser account's custom proxy lives in a project secret, never in the
 * account row or the API's environment. The secret is connector-only and
 * locked there (no sandbox, no agent environment receives it); the person sees
 * it under Secrets by name (`BROWSER_PROXY_…`) and can rotate it there. Kortix
 * reads it at each open, through the connector consumer (audited), and hands
 * the server and credentials to Platinum's create only. Platinum stores them
 * encrypted and never returns them (browsers-identity.md).
 */
import { and, eq, isNull } from 'drizzle-orm';
import { projectSecrets } from '@kortix/db';
import { confineSharedProjectSecretToConnector, resolveProjectSecretForConsumer, writeSharedProjectSecret } from '../../../projects/surface';
import { db } from '../../../shared/db';
import { type CustomProxyCredentials, readCustomProxySecret } from './settings';

/** The secret's name for one account: stable, uppercase, no PII. */
export function proxySecretName(browserAccountId: string): string {
  return `BROWSER_PROXY_${browserAccountId.replace(/-/g, '').slice(0, 12).toUpperCase()}`;
}

export async function storeProxySecret(input: { projectId: string; name: string; credentials: CustomProxyCredentials; userId: string }): Promise<void> {
  await writeSharedProjectSecret({
    projectId: input.projectId,
    name: input.name,
    value: JSON.stringify(input.credentials),
    scope: 'connector',
    createdBy: input.userId,
  });
  await confineSharedProjectSecretToConnector(input.projectId, input.name);
}

/** The proxy for one open, or null when the secret is gone or unreadable for this caller. */
export async function readProxySecret(input: {
  projectId: string;
  accountId: string;
  name: string;
  sessionId: string | null;
  userId: string | null;
}): Promise<CustomProxyCredentials | null> {
  const value = await resolveProjectSecretForConsumer({
    projectId: input.projectId,
    accountId: input.accountId,
    sessionId: input.sessionId,
    actorUserId: input.userId,
    name: input.name,
    consumer: 'connector',
    auditMetadata: { connector: 'kortix_browser', use: 'custom_proxy' },
  });
  return value ? readCustomProxySecret(value.value) : null;
}

/** Remove the account's proxy secret (the account left custom, or was removed). */
export async function deleteProxySecret(projectId: string, name: string): Promise<void> {
  await db
    .delete(projectSecrets)
    .where(and(eq(projectSecrets.projectId, projectId), eq(projectSecrets.identifier, name), isNull(projectSecrets.ownerUserId)));
}
