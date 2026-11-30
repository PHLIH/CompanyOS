import { describe, expect, test } from 'bun:test';
import {
  AGENT_HOPS_MAX,
  AGENT_RUNS_PER_MINUTE,
  AGENTS_PER_MESSAGE_MAX,
  type AddressingInput,
  addressedAgents,
  agentHops,
  conversationKey,
  hopAllowed,
  rateAllowed,
  rootOfConversationKey,
} from './bridge-rules';

const PERSON = { kind: 'person' as const, userId: '11111111-1111-4111-8111-111111111111' };
const ROOT = '22222222-2222-4222-8222-222222222222';
const MESSAGE = '33333333-3333-4333-8333-333333333333';

const input = (over: Partial<AddressingInput> = {}): AddressingInput => ({
  spaceKind: 'channel',
  dmAgentName: null,
  author: PERSON,
  mentionedAgents: [],
  threadRootId: null,
  threadAgents: [],
  callable: new Set(['helper', 'writer', 'mykortix']),
  ...over,
});

describe('addressedAgents: who a message wakes (D2)', () => {
  test('a person mentioning a callable agent wakes it; a plain channel message wakes nobody', () => {
    expect(addressedAgents(input({ mentionedAgents: ['helper'] }))).toEqual({ agents: ['helper'], refused: [] });
    expect(addressedAgents(input())).toEqual({ agents: [], refused: [] });
  });

  test('a mention of an agent people may not call is refused, not woken', () => {
    expect(addressedAgents(input({ mentionedAgents: ['worker', 'helper'] }))).toEqual({
      agents: ['helper'],
      refused: [{ agent: 'worker', reason: 'not_callable' }],
    });
  });

  test('any message in a 1:1 agent DM wakes its agent, mention or not', () => {
    expect(addressedAgents(input({ spaceKind: 'dm', dmAgentName: 'helper' })).agents).toEqual(['helper']);
    expect(addressedAgents(input({ spaceKind: 'dm', dmAgentName: 'helper', mentionedAgents: ['writer'] })).agents).toEqual(['writer', 'helper']);
  });

  test('a person DM (direct) needs the mention', () => {
    expect(addressedAgents(input({ spaceKind: 'direct' })).agents).toEqual([]);
    expect(addressedAgents(input({ spaceKind: 'direct', mentionedAgents: ['writer'] })).agents).toEqual(['writer']);
  });

  test('a reply with no agent mention reaches the agents already in the thread; a mention narrows it to the named ones', () => {
    expect(addressedAgents(input({ threadRootId: ROOT, threadAgents: ['helper', 'writer'] })).agents).toEqual(['helper', 'writer']);
    expect(addressedAgents(input({ threadRootId: ROOT, threadAgents: ['helper'], mentionedAgents: ['writer'] })).agents).toEqual(['writer']);
  });

  test('an agent wakes only the agents it mentions, never itself, never through the thread or a DM', () => {
    const agent = { kind: 'agent' as const, agentName: 'helper' };
    expect(addressedAgents(input({ author: agent, mentionedAgents: ['helper', 'writer'] }))).toEqual({
      agents: ['writer'],
      refused: [{ agent: 'helper', reason: 'self' }],
    });
    expect(addressedAgents(input({ author: agent, threadRootId: ROOT, threadAgents: ['writer'] })).agents).toEqual([]);
    expect(addressedAgents(input({ author: agent, spaceKind: 'dm', dmAgentName: 'helper' })).agents).toEqual([]);
  });

  test('a system message wakes nobody', () => {
    expect(addressedAgents(input({ author: { kind: 'system' }, mentionedAgents: ['helper'] })).agents).toEqual([]);
  });

  test(`at most ${AGENTS_PER_MESSAGE_MAX} agents, each once`, () => {
    const names = Array.from({ length: 15 }, (_, i) => `a${i}`);
    const woken = addressedAgents(input({ mentionedAgents: [...names, 'a0'], callable: new Set(names) })).agents;
    expect(woken).toEqual(names.slice(0, AGENTS_PER_MESSAGE_MAX));
  });
});

describe('loop limits', () => {
  // A chain: person → helper → writer → helper → …; `request_message_id` links each post to the one it answers.
  const chain = (agents: number) => {
    const rows = new Map<string, { authorKind: string; requestMessageId: string | null }>();
    rows.set('m0', { authorKind: 'person', requestMessageId: null });
    for (let i = 1; i <= agents; i++) rows.set(`m${i}`, { authorKind: 'agent', requestMessageId: `m${i - 1}` });
    return rows;
  };

  test('hops count the agent posts back to the person’s message', () => {
    const rows = chain(3);
    expect(agentHops(rows.get('m3')!, (id) => rows.get(id) ?? null)).toBe(3);
    expect(agentHops(rows.get('m0')!, (id) => rows.get(id) ?? null)).toBe(0);
  });

  test(`an agent post ${AGENT_HOPS_MAX} hops deep wakes nobody`, () => {
    const rows = chain(AGENT_HOPS_MAX);
    const deep = agentHops(rows.get(`m${AGENT_HOPS_MAX}`)!, (id) => rows.get(id) ?? null);
    expect(hopAllowed(deep)).toBe(false);
    expect(hopAllowed(AGENT_HOPS_MAX - 1)).toBe(true);
  });

  test('a cycle in stored links ends', () => {
    const rows = new Map([
      ['a', { authorKind: 'agent', requestMessageId: 'b' }],
      ['b', { authorKind: 'agent', requestMessageId: 'a' }],
    ]);
    expect(agentHops(rows.get('a')!, (id) => rows.get(id) ?? null)).toBe(AGENT_HOPS_MAX + 1);
  });

  test(`at most ${AGENT_RUNS_PER_MINUTE} runs per agent per minute`, () => {
    expect(rateAllowed(AGENT_RUNS_PER_MINUTE - 1)).toBe(true);
    expect(rateAllowed(AGENT_RUNS_PER_MINUTE)).toBe(false);
  });
});

describe('conversationKey: one session per (thread, agent) (D3)', () => {
  test('a top-level channel message starts its own thread', () => {
    const key = conversationKey({ spaceKind: 'channel', threadRootId: null, messageId: MESSAGE, agentName: 'helper' });
    expect(key).toEqual({ threadId: `${MESSAGE}:helper`, replyRootId: MESSAGE });
    expect(rootOfConversationKey(key.threadId)).toBe(MESSAGE);
  });

  test('a reply continues its thread’s conversation; two agents in one thread are two conversations', () => {
    expect(conversationKey({ spaceKind: 'channel', threadRootId: ROOT, messageId: MESSAGE, agentName: 'helper' }).threadId).toBe(`${ROOT}:helper`);
    expect(conversationKey({ spaceKind: 'channel', threadRootId: ROOT, messageId: MESSAGE, agentName: 'writer' }).threadId).toBe(`${ROOT}:writer`);
  });

  test('the top level of an agent DM is one conversation; a thread under it is its own', () => {
    const top = conversationKey({ spaceKind: 'dm', threadRootId: null, messageId: MESSAGE, agentName: 'helper' });
    expect(top).toEqual({ threadId: 'dm:helper', replyRootId: null });
    expect(rootOfConversationKey(top.threadId)).toBeNull();
    expect(conversationKey({ spaceKind: 'dm', threadRootId: ROOT, messageId: MESSAGE, agentName: 'helper' })).toEqual({ threadId: `${ROOT}:helper`, replyRootId: ROOT });
  });
});
