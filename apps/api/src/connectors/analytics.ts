/**
 * Connector product events (`connector_added`, `connector_connected`) and the
 * `app` label every connector event carries. The label is an id of our catalog
 * (gmail, linear, slack), never the connector's slug or name: those are a
 * customer's own words (rule 1 of the product-analytics skill).
 */
import { connectors } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import type { Context } from 'hono';

import { captureActorEvent } from '../analytics/actor-event';
import { db } from '../shared/db';
import { mcpAppForUrl } from './mcp-apps';

/** A catalog id: lowercase letters, digits, `_` and `-`, as Composio and our channels name apps. */
const CATALOG_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function catalogId(value: unknown): string {
  return typeof value === 'string' && CATALOG_ID.test(value) ? value : 'other';
}

/**
 * The catalog app of a connector. `config` is the stored connector config, or
 * the create request's body. Null: no provider.
 *
 *   composio, pipedream  the toolkit id (`app`)
 *   mcp                  our MCP catalog entry for the URL; `app` of a catalog
 *                        install; else `custom` (a server the customer named)
 *   channel              the platform (slack, teams, email, …)
 *   computer             `computer`
 *   openapi, http, …     `custom`
 */
export function connectorAppLabel(
  provider: string | null | undefined,
  config: { app?: unknown; url?: unknown; platform?: unknown } | null | undefined,
): string | null {
  if (!provider) return null;
  const c = config ?? {};
  switch (provider) {
    case 'composio':
    case 'pipedream':
      return catalogId(c.app);
    case 'mcp': {
      const listed = typeof c.url === 'string' ? mcpAppForUrl(c.url) : null;
      if (listed) return listed.slug;
      return typeof c.app === 'string' && CATALOG_ID.test(c.app) ? c.app : 'custom';
    }
    case 'channel':
      return catalogId(c.platform);
    case 'computer':
      return 'computer';
    default:
      return 'custom';
  }
}

/** The provider and app label of a stored connector, or null when it is gone. */
async function storedConnectorLabels(
  workspaceId: string,
  slug: string,
): Promise<{ provider: string; app: string | null } | null> {
  const [row] = await db
    .select({ provider: connectors.providerType, config: connectors.config })
    .from(connectors)
    .where(and(eq(connectors.projectId, workspaceId), eq(connectors.slug, slug)))
    .limit(1);
  if (!row) return null;
  return { provider: row.provider, app: connectorAppLabel(row.provider, row.config) };
}

/**
 * Queue a connector event for the actor of this request (analytics/actor-event.ts).
 * With `slug`, the provider and app come from the stored connector; the slug itself
 * is never sent.
 */
export function captureConnectorEvent(
  c: Context,
  input: {
    workspaceId: string;
    accountId: string;
    userId: string;
    event: 'connector_added' | 'connector_connected';
    slug?: string;
    provider?: string | null;
    app?: string | null;
    properties?: Record<string, string | boolean | null>;
  },
): void {
  const labels = input.slug
    ? storedConnectorLabels(input.workspaceId, input.slug).catch(() => null)
    : Promise.resolve(null);
  captureActorEvent(c, {
    workspaceId: input.workspaceId,
    accountId: input.accountId,
    userId: input.userId,
    event: input.event,
    properties: labels.then((stored) => ({
      ...input.properties,
      provider: stored?.provider ?? input.provider ?? null,
      app: stored?.app ?? input.app ?? null,
    })),
  });
}
