import { describe, expect, test } from 'bun:test';

import type { GitHostingProviderStatus } from '@kortix/sdk';

import { destinationReady, emptyDestination, providerAvailability, validRepositoryName } from './git-destination';

const status = (over: Partial<GitHostingProviderStatus>): GitHostingProviderStatus => ({
  provider: 'gitlab',
  configured: true,
  connected: false,
  connection_id: null,
  ...over,
});

describe('providerAvailability', () => {
  const inWorkspace = { hasWorkspace: true, githubAppFallback: false };

  test('no OAuth app on the instance: setup unavailable, never a Connect button', () => {
    expect(providerAvailability('gitlab', status({ configured: false }), inWorkspace)).toBe('unavailable');
    expect(providerAvailability('bitbucket', undefined, inWorkspace)).toBe('unavailable');
  });

  test('GitHub without its OAuth app uses the Kortix GitHub App where the caller allows it', () => {
    const github = status({ provider: 'github', configured: false });
    expect(providerAvailability('github', github, { hasWorkspace: true, githubAppFallback: true })).toBe('app');
    expect(providerAvailability('github', github, inWorkspace)).toBe('unavailable');
  });

  test('a first create has no workspace to hold the connection', () => {
    expect(providerAvailability('gitlab', status({}), { hasWorkspace: false, githubAppFallback: false })).toBe(
      'no-workspace',
    );
  });

  test('connected needs both the flag and a connection id', () => {
    expect(providerAvailability('gitlab', status({ connected: true }), inWorkspace)).toBe('disconnected');
    expect(providerAvailability('gitlab', status({ connected: true, connection_id: 'c1' }), inWorkspace)).toBe(
      'connected',
    );
  });
});

describe('destinationReady', () => {
  const connected = { ...emptyDestination('bitbucket'), connectionId: 'c1' };

  test('nothing is ready before the connection', () => {
    expect(destinationReady(null)).toBe(false);
    expect(destinationReady({ ...emptyDestination('gitlab'), newName: 'api', mode: 'new' })).toBe(false);
  });

  test('existing needs a picked repository, new needs a valid name', () => {
    expect(destinationReady(connected)).toBe(false);
    expect(
      destinationReady({ ...connected, repository: { full_name: 'a/b', clone_url: 'https://bitbucket.org/a/b.git' } }),
    ).toBe(true);
    expect(destinationReady({ ...connected, mode: 'new', newName: 'api' })).toBe(true);
    expect(destinationReady({ ...connected, mode: 'new', newName: 'my api' })).toBe(false);
  });
});

test('validRepositoryName accepts what all three providers accept', () => {
  for (const name of ['api', 'my-api_2', 'site.io']) expect(validRepositoryName(name)).toBe(true);
  for (const name of ['', ' ', '.', '..', 'a/b', 'a b', 'x'.repeat(101)]) expect(validRepositoryName(name)).toBe(false);
});
