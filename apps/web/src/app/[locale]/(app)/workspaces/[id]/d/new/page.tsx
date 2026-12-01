'use client';

import { notFound, useParams } from 'next/navigation';

import { useFeatureFlag } from '@kortix/sdk/react';
import { NewMessage } from '@kortix/ui/workspace';

/**
 * /workspaces/[id]/d/new — "New message" (flag `channels`): pick people, and
 * the first send opens or reuses the DM with exactly them.
 */
export default function NewMessagePage() {
  const { id } = useParams<{ id: string }>();
  const channels = useFeatureFlag(id, 'channels');
  if (!channels.isLoading && !channels.enabled) notFound();
  if (!channels.enabled) return null;
  return <NewMessage projectId={id} />;
}
