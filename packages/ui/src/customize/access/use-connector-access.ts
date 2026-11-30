'use client';

/**
 * What agents may do on connectors: per agent × connector, the accounts it
 * runs as and the rule set of each (`agent_connector_access`). The agent
 * page's Connectors view and a connector's Agents tab read the same cells, so
 * they always agree, and write through the one `setAgentConnectorAccess`.
 */

import {
  getAgentConfig,
  getAgentConnectorAccess,
  getConnectorAccessView,
  listConnectorAccess,
  setAgentConnectorAccess,
  setAgentScope,
  type AgentConnectorAccessInput,
} from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { withConnectorGrant } from '../connectors/agent-access';

const accessKey = (projectId: string) => ['connector-access', projectId] as const;

export function useAgentConnectorAccess(projectId: string, agentName: string) {
  return useQuery({
    queryKey: [...accessKey(projectId), 'agent', agentName],
    queryFn: () => getAgentConnectorAccess(projectId, agentName),
    retry: false,
  });
}

/** Every connector × every agent, in one request: the Connectors table reads it. */
export function useConnectorAccessView(projectId: string) {
  return useQuery({
    queryKey: [...accessKey(projectId), 'view'],
    queryFn: () => getConnectorAccessView(projectId),
    retry: false,
  });
}

export function useConnectorAccess(projectId: string, slug: string) {
  return useQuery({
    queryKey: [...accessKey(projectId), 'connector', slug],
    queryFn: () => listConnectorAccess(projectId, slug),
    retry: false,
  });
}

/**
 * Save one agent × connector. `remove` drops its access rows and takes the
 * connector out of its kortix.yaml grant too (read from the merged agent
 * config, imports included), so the connector leaves the agent entirely.
 */
export function useSaveConnectorAccess(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      agent: string;
      slug: string;
      accounts: AgentConnectorAccessInput[];
      /** The project's connector slugs, to list the rest when the grant is `all`. */
      remove?: { allSlugs: readonly string[] };
    }) => {
      await setAgentConnectorAccess(projectId, input.agent, input.slug, input.accounts);
      if (!input.remove) return;
      const { block } = await getAgentConfig(projectId, input.agent);
      const current = block?.connectors;
      const list = current === 'all' ? 'all' : Array.isArray(current) ? current : [];
      if (list !== 'all' && !list.includes(input.slug)) return;
      await setAgentScope(projectId, input.agent, {
        connectors: withConnectorGrant({ connectors: list, policySets: {}, kortix: 'off' }, input.slug, false, input.remove.allSlugs),
      });
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: accessKey(projectId) });
      void queryClient.invalidateQueries({ queryKey: qk.project.detail(projectId) });
    },
  });
}
