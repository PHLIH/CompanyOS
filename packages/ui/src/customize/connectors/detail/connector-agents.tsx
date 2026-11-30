'use client';

import type { AdminConnector } from '@kortix/sdk';

import { ConnectorAgentAccessList } from '../../access/connector-access';
import { useAgentAccess } from '../use-agent-access';

/**
 * Agents: which agents work through this connector, as which accounts, under
 * which rules: the same blocks an agent's own Connectors view shows
 * (`access/connector-access.tsx`). Editing needs `project.agent.write` and
 * `project.connector.write`; a reader still sees who has access.
 */
export function ConnectorAgents({ projectId, connector }: { projectId: string; connector: AdminConnector }) {
  const access = useAgentAccess(projectId);
  return <ConnectorAgentAccessList projectId={projectId} slug={connector.slug} canEdit={access.canEdit} />;
}
