/**
 * The seam between a person's channel post and the agents it addresses
 * (Channels v2, D2/D3). The routes call `dispatchPostedMessage` after a
 * person's post commits. The agent bridge fills it: it decides which agents
 * wake (an `@mention`, any message in a 1:1 agent DM, a reply in a thread the
 * agent already answers in), records each wake with the run helpers below and
 * routes the message to the agent's session.
 *
 * Today it is a no-op: a post never wakes an agent.
 */
import type { ChannelMessage } from '@kortix/api-contract';
import type { ChannelActor } from './types';

export {
  ACTIVE_RUN_STATES,
  activeAgentRuns,
  createAgentRun,
  getAgentRun,
  isTerminalRunState,
  latestAgentRunOfSession,
  updateAgentRun,
} from './agent-runs';

/**
 * Called once per created person post, after its transaction commits, never
 * for an idempotent repeat. Must not throw into the request: the route logs a
 * rejection and still answers 201.
 */
export async function dispatchPostedMessage(_message: ChannelMessage, _actor: ChannelActor): Promise<void> {
  // The agent bridge lands here (routeChannelMessage per addressed agent).
}
