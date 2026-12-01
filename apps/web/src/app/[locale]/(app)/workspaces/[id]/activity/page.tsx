'use client';

import { notFound, useParams } from 'next/navigation';

import { useFeatureFlag } from '@kortix/sdk/react';
import { ChannelsInbox } from '@kortix/ui/workspace';

/**
 * /workspaces/[id]/activity — the Channels inbox (flag `channels`): mentions,
 * replies in the person's threads, DMs and reactions to their messages.
 */
export default function ChannelsInboxPage() {
  const { id } = useParams<{ id: string }>();
  const channels = useFeatureFlag(id, 'channels');
  if (!channels.isLoading && !channels.enabled) notFound();
  if (!channels.enabled) return null;
  return <ChannelsInbox projectId={id} />;
}
