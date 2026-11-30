/** The workspace's people with their display names (Channels v2: search, person DMs). */
import { loadProjectRosterIds, memberDisplayName, resolveUserIdentities } from '../../projects/surface';

export interface WorkspacePerson {
  userId: string;
  name: string;
  avatarUrl: string | null;
}

/** Every person with access to the workspace who is a real auth user. */
export async function workspacePeople(project: { accountId: string; projectId: string }): Promise<WorkspacePerson[]> {
  const { ids } = await loadProjectRosterIds({ row: project });
  const identities = await resolveUserIdentities(ids);
  return ids.flatMap((userId) => {
    const identity = identities.get(userId);
    if (identity?.exists === false) return [];
    return [
      {
        userId,
        name: memberDisplayName({ displayName: identity?.displayName ?? null, email: identity?.email ?? null }),
        avatarUrl: identity?.avatarUrl ?? null,
      },
    ];
  });
}
