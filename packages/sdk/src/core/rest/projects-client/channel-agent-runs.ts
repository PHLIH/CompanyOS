/**
 * Channels v2: Stop and Retry of an agent run (`channel_agent_runs`), the
 * controls under a message an agent works on. A person who may read the run's
 * channel calls them (apps/api `channels/kortix/agent-routes.ts`).
 *
 * Errors are `ApiError`: `404 run_not_found`, `409 run_finished` (Stop of an
 * ended run), `409 run_active` (Retry of a queued or working run), `409
 * message_deleted`, `409 rate_limit`, `403 feature_disabled`.
 */

import { backendApi } from '../../http/api-client';
import type { ChannelAgentRun } from './channel-messages';
import { unwrap } from './shared';

function runPath(projectId: string, runId: string): string {
  return `/workspaces/${encodeURIComponent(projectId)}/channel-agent-runs/${encodeURIComponent(runId)}`;
}

/** Stop a queued or working run: its turn is aborted as the session's Stop button aborts it. Returns the stopped run. */
export async function stopChannelAgentRun(projectId: string, runId: string): Promise<ChannelAgentRun> {
  return unwrap(await backendApi.post<{ run: ChannelAgentRun }>(`${runPath(projectId, runId)}/stop`, {})).run;
}

/** Wake the run's agent again on the same message. Returns the new run. */
export async function retryChannelAgentRun(projectId: string, runId: string): Promise<ChannelAgentRun> {
  return unwrap(await backendApi.post<{ run: ChannelAgentRun }>(`${runPath(projectId, runId)}/retry`, {})).run;
}
