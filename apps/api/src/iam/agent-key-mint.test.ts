import { describe, expect, test } from 'bun:test';
import { agentKeyMintRefusal, mintActsAsApprover } from './agent-key-mint';

const PERSON = '11111111-1111-4111-8111-111111111111';
const ADMIN = '22222222-2222-4222-8222-222222222222';

describe('agentKeyMintRefusal', () => {
  test('My Kortix may mint a key that acts as its person, an agent or a bot', () => {
    expect(agentKeyMintRefusal('mykortix', { acts_as: 'me', name: 'k' })).toBeNull();
    expect(agentKeyMintRefusal('mykortix', { name: 'k' })).toBeNull();
    expect(agentKeyMintRefusal('mykortix', { acts_as: 'agent', agent: 'reviewer', name: 'k' })).toBeNull();
    expect(agentKeyMintRefusal('mykortix', { acts_as: 'bot', bot: 'ci', name: 'k' })).toBeNull();
  });

  test('My Kortix has no key of its own, under its slug or the legacy one', () => {
    expect(agentKeyMintRefusal('mykortix', { acts_as: 'agent', agent: 'mykortix' })?.code).toBe('agent_not_keyable');
    expect(agentKeyMintRefusal('meta', { acts_as: 'agent', agent: 'meta' })?.code).toBe('agent_not_keyable');
  });

  test('any other agent mints only a key that acts as itself', () => {
    expect(agentKeyMintRefusal('reviewer', { acts_as: 'agent' })).toBeNull();
    expect(agentKeyMintRefusal('reviewer', { acts_as: 'agent', agent: 'reviewer' })).toBeNull();
    for (const body of [{ acts_as: 'me' }, {}, { acts_as: 'bot', bot: 'ci' }, { acts_as: 'agent', agent: 'deployer' }]) {
      expect(agentKeyMintRefusal('reviewer', body)).toMatchObject({ status: 403, code: 'agent_key_acts_as_minter' });
    }
  });

  test('a session with no agent grant mints nothing', () => {
    expect(agentKeyMintRefusal(null, { acts_as: 'agent', agent: 'reviewer' })?.code).toBe('agent_key_acts_as_minter');
  });
});

describe('mintActsAsApprover', () => {
  test('only the person My Kortix acts as may approve a key that acts as them', () => {
    expect(mintActsAsApprover('mykortix', PERSON, PERSON)).toBe(true);
    expect(mintActsAsApprover('mykortix', PERSON, ADMIN)).toBe(false);
    expect(mintActsAsApprover('mykortix', PERSON, null)).toBe(false);
    expect(mintActsAsApprover('reviewer', PERSON, PERSON)).toBe(false);
  });
});
