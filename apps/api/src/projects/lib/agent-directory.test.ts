import { describe, expect, test } from 'bun:test';
import type { AgentSpec, LoadedAgents } from '../agents/types';
import { agentPauseReason, agentDirectoryFromAgents, notCallableReason, pausedAgents } from './agent-directory';

function spec(name: string, extra: Partial<AgentSpec> = {}): AgentSpec {
  return { name, path: `kortix.yaml#agents.${name}`, enabled: true, connectors: [], permissions: [], env: [], model: null, ...extra } as AgentSpec;
}

/** A `mode: primary` agent: people call it. */
const primary = (name: string, extra: Partial<AgentSpec> = {}) => spec(name, { primary: true, ...extra });

describe('agentDirectoryFromAgents', () => {
  test('lists only mode primary agents; mode all, subagent and hidden agents stay out', () => {
    const loaded: LoadedAgents = {
      specs: [
        primary('marketing', { model: 'anthropic/claude-opus-5-5' }),
        spec('nightly'),
        spec('writer', { subagent: true }),
        primary('secret', { hidden: true }),
        primary('sales'),
      ],
      errors: [],
      defaultAgent: 'sales',
    };
    const entries = agentDirectoryFromAgents(loaded, new Map([['sales', 'space-1']]));
    expect(entries.map((b) => b.name)).toEqual(['marketing', 'sales']);
    expect(entries[0]).toEqual({
      name: 'marketing',
      display_name: 'marketing',
      model: 'anthropic/claude-opus-5-5',
      status: 'active',
      is_default: false,
      builtin: false,
      chat_space_id: null,
    });
    expect(entries[1]).toMatchObject({ is_default: true, chat_space_id: 'space-1' });
  });

  test('a workspace with no primary agent lists no agent of kortix.yaml', () => {
    const entries = agentDirectoryFromAgents({ specs: [spec('nightly'), spec('writer', { subagent: true })], errors: [], defaultAgent: 'nightly' }, new Map());
    expect(entries).toEqual([]);
  });

  test('a disabled agent is listed as off', () => {
    const entries = agentDirectoryFromAgents({ specs: [primary('legacy', { enabled: false })], errors: [] }, new Map());
    expect(entries[0]?.status).toBe('off');
  });

  test('My Kortix comes first, named My Kortix, only when builtin_agents.my_kortix is on', () => {
    const specs = [primary('marketing'), spec('nightly')];
    const on = agentDirectoryFromAgents({ specs, errors: [], builtinAgents: { my_kortix: true } as LoadedAgents['builtinAgents'] }, new Map([['mykortix', 'dm-1']]));
    expect(on.map((b) => [b.name, b.display_name, b.builtin, b.chat_space_id])).toEqual([
      ['mykortix', 'My Kortix', true, 'dm-1'],
      ['marketing', 'marketing', false, null],
    ]);
    const off = agentDirectoryFromAgents({ specs, errors: [] }, new Map());
    expect(off.map((b) => b.name)).toEqual(['marketing']);
  });

  test('a declared mykortix agent is never listed twice', () => {
    const entries = agentDirectoryFromAgents({ specs: [primary('mykortix')], errors: [], builtinAgents: { my_kortix: true } as LoadedAgents['builtinAgents'] }, new Map());
    expect(entries.map((b) => [b.name, b.builtin])).toEqual([['mykortix', true]]);
  });
});

describe('notCallableReason', () => {
  const loaded: LoadedAgents = { specs: [primary('sales'), spec('nightly')], errors: [], builtinAgents: { my_kortix: true } as LoadedAgents['builtinAgents'] };

  test('a primary agent and My Kortix are callable', () => {
    expect(notCallableReason(loaded, 'sales')).toBeNull();
    expect(notCallableReason(loaded, 'mykortix')).toBeNull();
  });

  test('a declared agent without mode primary names the fix', () => {
    expect(notCallableReason(loaded, 'nightly')).toContain('Set `mode: primary`');
  });

  test('an unknown name is not found', () => {
    expect(notCallableReason(loaded, 'ghost')).toBe('No agent "ghost" in this project.');
  });
});

describe('agent pause', () => {
  test('a paused agent lists as paused; a disabled one stays off', () => {
    const loaded: LoadedAgents = { specs: [primary('marketing'), primary('legacy', { enabled: false })], errors: [] };
    const entries = agentDirectoryFromAgents(loaded, new Map(), new Set(['marketing', 'legacy']));
    expect(entries.map((b) => b.status)).toEqual(['paused', 'off']);
  });

  test('agentPauseReason holds a paused agent only while channels is on', () => {
    const on = { experimental: { channels: true }, paused_agents: ['marketing'] };
    expect(agentPauseReason(on, 'marketing')).toBe('agent marketing is paused');
    expect(agentPauseReason(on, 'sales')).toBeNull();
    expect(agentPauseReason(on, null)).toBeNull();
    expect(agentPauseReason({ paused_agents: ['marketing'] }, 'marketing')).toBeNull();
  });

  test('pausedAgents ignores a malformed value', () => {
    expect([...pausedAgents({ paused_agents: ['a', 3, null, 'b'] })]).toEqual(['a', 'b']);
    expect(pausedAgents({ paused_agents: 'a' }).size).toBe(0);
    expect(pausedAgents(null).size).toBe(0);
  });
});
