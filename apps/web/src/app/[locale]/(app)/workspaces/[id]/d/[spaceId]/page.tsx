'use client';

import { notFound, useParams } from 'next/navigation';

import { SpaceFileView } from '@/features/drives/space-file-view';
import { SpaceFolderView } from '@/features/drives/space-folder-view';
import { useFeatureFlag } from '@kortix/sdk/react';
import { SpaceView } from '@kortix/ui/workspace';

/**
 * /workspaces/[id]/d/[spaceId] — a direct message between people (flag
 * `channels`): the same conversation, threads and tabs as a channel.
 */
export default function DirectMessagePage() {
  const { id, spaceId } = useParams<{ id: string; spaceId: string }>();
  const channels = useFeatureFlag(id, 'channels');
  if (!channels.isLoading && !channels.enabled) notFound();
  if (!channels.enabled) return null;
  return (
    <SpaceView
      projectId={id}
      target={{ kind: 'direct', spaceId: decodeURIComponent(spaceId) }}
      renderFolder={(folder) => <SpaceFolderView projectId={id} {...folder} />}
      renderFile={(file) => <SpaceFileView projectId={id} {...file} />}
    />
  );
}
