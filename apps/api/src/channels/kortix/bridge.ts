/**
 * The seam between a person's channel post and the agents it addresses
 * (Channels v2, D2/D3). The routes call `dispatchPostedMessage` after a
 * person's post commits. The agent bridge fills it: it decides which agents
 * wake (an `@mention`, any message in a 1:1 agent DM, a reply in a thread the
 * agent already answers in), records each wake with the run helpers below and
 * routes the message to the agent's session.
 *
 * The rules are in bridge-rules.ts, the intake in bridge-dispatch.ts, the
 * route into the session in port.ts, the run lifecycle in runs-lifecycle.ts
 * and bridge-turn.ts, and the agent's side (`kortix messages`) in
 * agent-service.ts and agent-routes.ts.
 */
import type { ChannelMessage } from '@kortix/api-contract';
import { dispatchSafely } from './bridge-dispatch';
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
export async function dispatchPostedMessage(message: ChannelMessage, _actor: ChannelActor): Promise<void> {
  await dispatchSafely(message);
}
