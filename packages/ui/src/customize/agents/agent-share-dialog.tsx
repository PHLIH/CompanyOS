'use client';

import { getProjectDetail } from '@kortix/sdk';
import { contract, qk } from '@kortix/sdk/react';
import { useQuery } from '@tanstack/react-query';

import { agentDisplayName } from '../../internal/components/agent-mark';
import { ResourceShareDialog } from '../access/relations/resource-share-dialog';
import { toArray } from '../shared/utils';

/**
 * Who has this agent, and at which level: Can use, Can edit, Owner. The
 * header's Share button opens it. The rows are the access model's relations
 * on the agent (apps/api/src/access/), the same ones `authorize` reads, so a
 * person given Can edit here edits the agent through every surface: the page,
 * the API, the CLI, a change request.
 *
 * A person needs a workspace role to use anything; that role is set on the
 * workspace's Members page. This dialog only says which agents they reach.
 */
export function AgentShareDialog({
  projectId,
  agentName,
  open,
  onOpenChange,
}: {
  projectId: string;
  agentName: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const detail = useQuery({ queryKey: qk.project.detail(projectId), queryFn: () => getProjectDetail(projectId), enabled: open, ...contract('config') });
  const title = toArray(detail.data?.config?.agents).find((a) => a.name === agentName)?.title;
  return (
    <ResourceShareDialog
      projectId={projectId}
      resource={{ type: 'agent', id: agentName }}
      name={agentDisplayName(agentName, title)}
      levels={['user', 'editor', 'owner']}
      open={open}
      onOpenChange={onOpenChange}
    />
  );
}
