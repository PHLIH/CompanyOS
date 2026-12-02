'use client';

import type { AdminConnector } from '@kortix/sdk';

import { ConnectorAgents as ConnectorAgentRows } from '../../access/agent-connections';
import { useAgentAccess } from '../use-agent-access';

/**
 * Agents: which agents work through this connector, as which accounts, and
 * what runs without asking: the same rows an agent's own Connectors view shows
 * (`access/agent-connections.tsx`). Editing needs `project.agent.write` and
 * `project.connector.write`; a reader still sees who has access.
 */
export function ConnectorAgents({ projectId, connector }: { projectId: string; connector: AdminConnector }) {
  const access = useAgentAccess(projectId);
  return <ConnectorAgentRows projectId={projectId} slug={connector.slug} canEdit={access.canEdit} />;
}
