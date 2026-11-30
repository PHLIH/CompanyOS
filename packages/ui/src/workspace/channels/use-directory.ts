'use client';

import type { ProjectSpace } from '@kortix/sdk';
import { useProjectSpaceMembers, useWorkspaceAgentDirectory, useWorkspaceSpaces } from '@kortix/sdk/react';
import { agentDisplayName } from '@kortix/shared';
import { useCallback, useMemo } from 'react';

import { useTranslations } from '../../i18n';
import { useUiViewer, useUiViewerId } from '../../providers/ui-provider';
import type { Directory } from './model/adapters';
import type { MentionNamer } from './model/mention-tokens';

export interface PersonEntry {
  userId: string;
  name: string;
  avatarUrl: string | null;
}

export interface ChannelDirectory extends Directory {
  people: PersonEntry[];
  /** Agents people may call (`mode: primary`), My Kortix first when it runs. */
  agents: { name: string; label: string; builtin: boolean; status: 'active' | 'paused' | 'off'; chatSpaceId: string | null }[];
  spaces: ProjectSpace[];
  spaceById: (spaceId: string) => ProjectSpace | undefined;
  /** Names a mention token for chips and previews. */
  name: MentionNamer;
  /** "Someone", for a person the directory does not know. */
  someone: string;
  ready: boolean;
}

/**
 * The names behind a workspace's ids: its people (every member is in
 * `#general`), the agents people call (the agent directory) and its spaces.
 * One read per workspace, shared by every channel surface through the query cache.
 */
export function useChannelDirectory(projectId: string): ChannelDirectory {
  const t = useTranslations('channels.common');
  const viewerId = useUiViewerId() ?? null;
  const viewer = useUiViewer();
  const spaces = useWorkspaceSpaces(projectId);
  const general = spaces.data?.find((space) => space.is_default)?.space_id;
  const members = useProjectSpaceMembers(projectId, general);
  const agentDirectory = useWorkspaceAgentDirectory(projectId);

  const people = useMemo<PersonEntry[]>(() => {
    const list = (members.data?.members ?? []).map((member) => ({ userId: member.user_id, name: member.name, avatarUrl: member.avatar_url }));
    if (viewerId && !list.some((person) => person.userId === viewerId)) {
      const meta = viewer?.metadata as Record<string, unknown> | undefined;
      const name = typeof meta?.full_name === 'string' ? meta.full_name : (viewer?.email?.split('@')[0] ?? t('you'));
      list.push({ userId: viewerId, name, avatarUrl: typeof meta?.avatar_url === 'string' ? meta.avatar_url : null });
    }
    return list;
  }, [members.data, viewerId, viewer, t]);
  const byId = useMemo(() => new Map(people.map((person) => [person.userId, person])), [people]);
  const agents = useMemo(
    () =>
      (agentDirectory.data ?? []).map((entry) => ({
        name: entry.name,
        label: entry.display_name,
        builtin: entry.builtin,
        status: entry.status,
        chatSpaceId: entry.chat_space_id,
      })),
    [agentDirectory.data],
  );
  const agentLabels = useMemo(() => new Map(agents.map((agent) => [agent.name, agent.label])), [agents]);
  const spaceMap = useMemo(() => new Map((spaces.data ?? []).map((space) => [space.space_id, space])), [spaces.data]);

  const personName = useCallback((userId: string) => byId.get(userId)?.name ?? null, [byId]);
  const personAvatar = useCallback((userId: string) => byId.get(userId)?.avatarUrl ?? null, [byId]);
  const agentName = useCallback((name: string) => agentLabels.get(name) ?? agentDisplayName(name), [agentLabels]);
  const spaceById = useCallback((spaceId: string) => spaceMap.get(spaceId), [spaceMap]);
  const name = useCallback<MentionNamer>(
    (ref) => {
      if (ref.kind === 'user') return personName(ref.id);
      if (ref.kind === 'agent') return agentName(ref.id);
      const space = spaceMap.get(ref.id);
      return space ? (space.slug ?? space.name) : null;
    },
    [personName, agentName, spaceMap],
  );

  return useMemo(
    () => ({
      viewerId,
      people,
      agents,
      spaces: spaces.data ?? [],
      spaceById,
      personName,
      personAvatar,
      agentName,
      name,
      someone: t('someone'),
      ready: !!spaces.data && !!members.data,
    }),
    [viewerId, people, agents, spaces.data, spaceById, personName, personAvatar, agentName, name, t, members.data],
  );
}
