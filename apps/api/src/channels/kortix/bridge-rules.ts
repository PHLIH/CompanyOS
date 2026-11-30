/**
 * Which agents a channel message wakes, and the limits that stop agents from
 * waking each other without end (Channels v2, decisions D2 and D3). Pure: the
 * bridge reads the facts (bridge-dispatch.ts), these functions decide.
 *
 * A person's message wakes:
 *   - every person-callable agent it `<@agent:NAME>`-mentions;
 *   - the agent of a 1:1 agent DM (`dm`), mention or not;
 *   - a reply with no agent mention: the agents already working in that thread.
 * An agent's message wakes only the callable agents it mentions, never itself:
 * agent → agent only by explicit mention. A system message wakes nobody.
 *
 * Loops: at most `AGENT_HOPS_MAX` agent posts in one request chain (a person's
 * message, the agent post that answers it, the agent post that answers that, …),
 * and at most `AGENT_RUNS_PER_MINUTE` runs of one agent per workspace per minute.
 */

/** Most agent posts in one request chain that may still wake another agent. */
export const AGENT_HOPS_MAX = 5;
/** Most runs one agent starts in one workspace per minute (Buzz: "bounds two agents that answer each other"). */
export const AGENT_RUNS_PER_MINUTE = 60;
/** Most agents one message wakes. */
export const AGENTS_PER_MESSAGE_MAX = 10;
/** Most earlier thread messages an envelope carries. */
export const THREAD_CONTEXT_MAX = 12;
/** Most characters of one earlier thread message in an envelope. */
export const THREAD_CONTEXT_CHARS = 1_000;

export type BridgeAuthor = { kind: 'person'; userId: string } | { kind: 'agent'; agentName: string } | { kind: 'system' };

export interface AddressingInput {
  spaceKind: 'channel' | 'dm' | 'direct';
  /** `dm` only: the DM's agent. */
  dmAgentName: string | null;
  author: BridgeAuthor;
  /** The message's `<@agent:NAME>` mentions, in order. */
  mentionedAgents: readonly string[];
  /** Null: a top-level message. */
  threadRootId: string | null;
  /** The agents with a session bound to this thread (a reply reaches them without a mention). */
  threadAgents: readonly string[];
  /** The agents people may call: My Kortix when on, then `mode: primary` agents. */
  callable: ReadonlySet<string>;
}

export interface Addressing {
  /** The agents to wake, in order, at most `AGENTS_PER_MESSAGE_MAX`. */
  agents: string[];
  /** Mentioned agents that are not woken, with why. */
  refused: Array<{ agent: string; reason: 'not_callable' | 'self' }>;
}

export function addressedAgents(input: AddressingInput): Addressing {
  const agents: string[] = [];
  const refused: Addressing['refused'] = [];
  const add = (name: string) => {
    if (!agents.includes(name) && agents.length < AGENTS_PER_MESSAGE_MAX) agents.push(name);
  };
  if (input.author.kind === 'system') return { agents, refused };
  const self = input.author.kind === 'agent' ? input.author.agentName : null;
  for (const name of input.mentionedAgents) {
    if (name === self) refused.push({ agent: name, reason: 'self' });
    else if (!input.callable.has(name)) refused.push({ agent: name, reason: 'not_callable' });
    else add(name);
  }
  if (input.author.kind === 'agent') return { agents, refused };
  if (input.spaceKind === 'dm' && input.dmAgentName && input.callable.has(input.dmAgentName)) add(input.dmAgentName);
  if (input.threadRootId && input.mentionedAgents.length === 0) {
    for (const name of input.threadAgents) if (input.callable.has(name)) add(name);
  }
  return { agents, refused };
}

/**
 * How many agent posts lead to `start` through `request_message_id` links, the
 * message itself included. `parentOf` returns a message's author and its
 * request, or null at a person's message or a missing link. Stops after
 * `AGENT_HOPS_MAX + 1` steps, so a cycle in stored data ends.
 */
export function agentHops(
  start: { authorKind: string; requestMessageId: string | null },
  parentOf: (messageId: string) => { authorKind: string; requestMessageId: string | null } | null,
): number {
  let hops = 0;
  let at: { authorKind: string; requestMessageId: string | null } | null = start;
  while (at && at.authorKind === 'agent' && hops <= AGENT_HOPS_MAX) {
    hops += 1;
    at = at.requestMessageId ? parentOf(at.requestMessageId) : null;
  }
  return hops;
}

/** Whether an agent message `hops` deep in its chain may still wake another agent. */
export function hopAllowed(hops: number): boolean {
  return hops < AGENT_HOPS_MAX;
}

/** Whether an agent that started `recentRuns` runs in this workspace in the last minute may start one more. */
export function rateAllowed(recentRuns: number): boolean {
  return recentRuns < AGENT_RUNS_PER_MINUTE;
}

/**
 * The conversation key of one agent in one place (`chat_threads.thread_id`,
 * under `platform_team_id` = the space): one session per (thread, agent), D3.
 * The top-level messages of a 1:1 agent DM are one conversation, so a DM reads
 * like a chat; a thread under a DM message is its own.
 */
export function conversationKey(input: { spaceKind: 'channel' | 'dm' | 'direct'; threadRootId: string | null; messageId: string; agentName: string }): {
  threadId: string;
  /** The thread the agent answers in by default; null: top level of the DM. */
  replyRootId: string | null;
} {
  if (input.spaceKind === 'dm' && !input.threadRootId) return { threadId: `dm:${input.agentName}`, replyRootId: null };
  const root = input.threadRootId ?? input.messageId;
  return { threadId: `${root}:${input.agentName}`, replyRootId: root };
}

/** The thread root a conversation key names, or null for a DM's top level. */
export function rootOfConversationKey(threadId: string): string | null {
  if (threadId.startsWith('dm:')) return null;
  const at = threadId.indexOf(':');
  return at > 0 ? threadId.slice(0, at) : null;
}
