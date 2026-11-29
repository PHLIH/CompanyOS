/**
 * Which keys an agent session may mint (`keys.create`), after a person approved
 * the call. Read twice: by the agent rule gate before it holds the call, so an
 * impossible mint is refused at once instead of asking a person for nothing,
 * and by the mint route when the approved call runs.
 *
 *   My Kortix       acts as its person, so it mints what that person may:
 *                   `acts_as: me` (a key that acts as the person; only the
 *                   person may approve it), `agent` (any keyable agent) or
 *                   `bot`.
 *   any other agent acts as itself, so its key acts as that same agent.
 */
import { isMyKortixAgentName } from '@kortix/shared';

export interface AgentKeyMintRefusal {
  status: 400 | 403;
  code: 'agent_key_acts_as_minter' | 'agent_not_keyable';
  error: string;
}

/** The refusal of an agent's mint request, or null when the request may be held and run. */
export function agentKeyMintRefusal(minterAgent: string | null, body: Record<string, unknown>): AgentKeyMintRefusal | null {
  const actsAs = body.acts_as ?? 'me';
  const named = typeof body.agent === 'string' && body.agent.trim() ? body.agent.trim() : null;
  if (minterAgent && isMyKortixAgentName(minterAgent)) {
    if (actsAs === 'agent' && isMyKortixAgentName(named)) {
      return { status: 400, code: 'agent_not_keyable', error: 'My Kortix acts as the person who runs it, so it has no key of its own. Send acts_as "me" for a key that acts as you.' };
    }
    return null;
  }
  if (actsAs !== 'agent' || !minterAgent || (named !== null && named !== minterAgent)) {
    return {
      status: 403,
      code: 'agent_key_acts_as_minter',
      error: `An agent's key acts as that agent: send acts_as "agent"${minterAgent ? ` and agent "${minterAgent}"` : ''}.`,
    };
  }
  return null;
}

/** True when a person approved this run of the minter's call and the minter acts as that person (My Kortix). */
export function mintActsAsApprover(minterAgent: string | null, minterUserId: string, approvedBy: string | null): boolean {
  return Boolean(minterAgent && isMyKortixAgentName(minterAgent) && approvedBy && approvedBy === minterUserId);
}
