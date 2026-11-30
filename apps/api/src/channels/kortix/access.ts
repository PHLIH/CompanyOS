/**
 * Who may read and write a space (Channels v2). One rule per kind:
 *
 * - `channel`: `canSeeSpace` (shared/space-access.ts). A public channel is seen
 *   by every workspace member; a private one only by its members.
 * - `dm` (a person and an agent): its owner (`dm_user_id`).
 * - `direct` (people): its participants, the `project_space_members` rows.
 *
 * A space the caller may not see answers 404 `space_not_found`, never 403, so
 * its id is never confirmed.
 */
import { projectSpaceMembers, projectSpaces } from '@kortix/db';
import { and, eq, inArray, isNull, or } from 'drizzle-orm';
import { db } from '../../shared/db';
import { canSeeSpace, spaceAccessFor, type SpaceAccess } from '../../shared/space-access';
import { isUuid } from '../../shared/validate';
import { spaceNotFound, type ChannelActor, type SpaceRow } from './types';

export interface ViewerAccess {
  access: SpaceAccess;
  /** The person DMs the caller is in. */
  directIds: ReadonlySet<string>;
}

/** The caller's `direct` spaces in the workspace. */
async function directSpaceIds(projectId: string, userId: string): Promise<Set<string>> {
  const rows = await db
    .select({ spaceId: projectSpaceMembers.spaceId })
    .from(projectSpaceMembers)
    .innerJoin(projectSpaces, eq(projectSpaces.spaceId, projectSpaceMembers.spaceId))
    .where(and(eq(projectSpaces.projectId, projectId), eq(projectSpaces.kind, 'direct'), eq(projectSpaceMembers.userId, userId)));
  return new Set(rows.map((row) => row.spaceId));
}

export async function viewerAccess(actor: ChannelActor): Promise<ViewerAccess> {
  const [access, directIds] = await Promise.all([
    spaceAccessFor(actor.projectId, actor.userId, actor.bound),
    directSpaceIds(actor.projectId, actor.userId),
  ]);
  return { access, directIds };
}

/** Whether the caller may read `space`. */
export function spaceVisible(space: SpaceRow, actor: ChannelActor, viewer: ViewerAccess): boolean {
  if (space.projectId !== actor.projectId) return false;
  if (space.kind === 'dm') return space.dmUserId === actor.userId;
  if (space.kind === 'direct') return viewer.directIds.has(space.spaceId);
  return canSeeSpace(space, viewer.access);
}

/** The space `spaceId` of the caller's workspace, when they may read it. Throws 404 `space_not_found` otherwise. */
export async function loadReadableSpace(actor: ChannelActor, spaceId: string, viewer?: ViewerAccess): Promise<SpaceRow> {
  if (!isUuid(spaceId)) throw spaceNotFound();
  const [space] = await db
    .select()
    .from(projectSpaces)
    .where(and(eq(projectSpaces.spaceId, spaceId), eq(projectSpaces.projectId, actor.projectId)))
    .limit(1);
  if (!space) throw spaceNotFound();
  if (!spaceVisible(space, actor, viewer ?? (await viewerAccess(actor)))) throw spaceNotFound();
  return space;
}

/**
 * Every live space the caller may read: the channels they may see, their agent
 * DMs and their person DMs. Archived channels are left out.
 */
export async function listVisibleSpaces(actor: ChannelActor, viewer?: ViewerAccess): Promise<SpaceRow[]> {
  const resolved = viewer ?? (await viewerAccess(actor));
  const direct = [...resolved.directIds];
  const rows = await db
    .select()
    .from(projectSpaces)
    .where(
      and(
        eq(projectSpaces.projectId, actor.projectId),
        isNull(projectSpaces.archivedAt),
        or(
          eq(projectSpaces.kind, 'channel'),
          eq(projectSpaces.dmUserId, actor.userId),
          direct.length > 0 ? inArray(projectSpaces.spaceId, direct) : undefined,
        ),
      ),
    );
  return rows.filter((space) => spaceVisible(space, actor, resolved));
}

/** The participants of person DMs, by space. */
export async function directParticipants(spaceIds: readonly string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (spaceIds.length === 0) return out;
  const rows = await db
    .select({ spaceId: projectSpaceMembers.spaceId, userId: projectSpaceMembers.userId })
    .from(projectSpaceMembers)
    .where(inArray(projectSpaceMembers.spaceId, [...spaceIds]));
  for (const row of rows) out.set(row.spaceId, [...(out.get(row.spaceId) ?? []), row.userId]);
  for (const ids of out.values()) ids.sort();
  return out;
}
