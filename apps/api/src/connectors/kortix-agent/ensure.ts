/**
 * The platform connectors (`kortix`, `kortix_toolbox`) are in every project,
 * but a project whose connectors never synced (no kortix.yaml, or no sync
 * since it was created) has no row for them yet. The first call that finds
 * one missing syncs it once and calls again; the rules read (the connector's
 * Rules tab) syncs a missing one before it reads.
 */
import { connectors } from '@kortix/db';
import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../../shared/db';
import type { CallResult } from '../gateway';
import { KORTIX_CONNECTOR_SLUG } from '../../iam/kortix-rules';
import { TOOLBOX_CONNECTOR_SLUG } from './host';

const PLATFORM_SLUGS: ReadonlySet<string> = new Set([KORTIX_CONNECTOR_SLUG, TOOLBOX_CONNECTOR_SLUG]);
const RETRY_AFTER_MS = 5 * 60_000;
// replica-local: projects whose platform sync left a row missing, not synced again until the time.
const failedUntil = new Map<string, number>();

export function isPlatformConnectorSlug(slug: string): boolean {
  return PLATFORM_SLUGS.has(slug);
}

/** Syncs the platform connectors the project has no row for. A sync that leaves one missing waits 5 minutes. */
export async function ensurePlatformConnectors(projectId: string, slugs: readonly string[] = [...PLATFORM_SLUGS]): Promise<void> {
  if ((failedUntil.get(projectId) ?? 0) > Date.now()) return;
  const present = async () =>
    new Set(
      (
        await db
          .select({ slug: connectors.slug })
          .from(connectors)
          .where(and(eq(connectors.projectId, projectId), inArray(connectors.slug, [...slugs])))
      ).map((row) => row.slug),
    );
  const have = await present();
  const wanted = slugs.filter((slug) => PLATFORM_SLUGS.has(slug) && !have.has(slug));
  if (wanted.length === 0) return;
  const { syncProjectConnectors } = await import('../sync');
  await syncProjectConnectors(projectId, '', { onlySlugs: new Set(wanted) });
  const after = await present();
  if (wanted.some((slug) => !after.has(slug))) failedUntil.set(projectId, Date.now() + RETRY_AFTER_MS);
  else failedUntil.delete(projectId);
}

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
