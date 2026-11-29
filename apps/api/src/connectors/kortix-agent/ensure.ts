/**
 * The platform connectors (`kortix`, `kortix_toolbox`) are in every project,
 * but a project whose connectors never synced (no kortix.yaml, or no sync
 * since it was created) has no row for them yet. The first call that finds
 * one missing syncs it once and calls again.
 */
import type { CallResult } from '../gateway';
import { KORTIX_CONNECTOR_SLUG } from '../../iam/kortix-rules';
import { TOOLBOX_CONNECTOR_SLUG } from './host';

const PLATFORM_SLUGS: ReadonlySet<string> = new Set([KORTIX_CONNECTOR_SLUG, TOOLBOX_CONNECTOR_SLUG]);

export async function withPlatformConnector(
  projectId: string,
  accountId: string,
  connectorSlug: string,
  call: () => Promise<CallResult>,
): Promise<CallResult> {
  const first = await call();
  if (!PLATFORM_SLUGS.has(connectorSlug)) return first;
  if (first.status !== 'denied' || (first.reason !== 'connector_not_found' && first.reason !== 'action_not_found')) return first;
  const { syncProjectConnectors } = await import('../sync');
  await syncProjectConnectors(projectId, accountId, { onlySlugs: new Set([connectorSlug]) });
  return call();
}
