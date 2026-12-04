import { beforeEach, expect, mock, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { emptyDestination } from '../git/git-destination';
import { INITIAL_FORM_STATE, type NewWorkspaceFormState } from './new-workspace-form';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

/**
 * KRTX-5409: Advanced on `/workspaces/new` (`forceChoice`) shows the git
 * account choice where managed git exists, keeps `Kortix managed` the default
 * even when the account has GitHub connections, and adds GitLab and Bitbucket.
 */

let installationReads = 0;

const real = await import('@kortix/sdk');
mock.module('@kortix/sdk', () => ({
  ...real,
  getManagedGitBackend: async () => ({ configured: true, operator: false }),
  listGitHubInstallations: async () => {
    installationReads += 1;
    return {
      installations: [{ installation_id: '84', owner_login: 'synthetic-org', owner_type: 'Organization' }],
      install_url: null,
    };
  },
}));

const { AdvancedFields } = await import('./advanced-fields');

async function renderFields(state: NewWorkspaceFormState, gitSourceWorkspaceId: string | null = null) {
  const changes: NewWorkspaceFormState[] = [];
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let renderer: ReactTestRenderer | undefined;
  await act(async () => {
    renderer = create(
      createElement(
        QueryClientProvider,
        { client },
        createElement(AdvancedFields, {
          state,
          accountId: 'synthetic-account',
          forceChoice: true,
          gitSourceWorkspaceId,
          onChange: (next: NewWorkspaceFormState) => changes.push(next),
        }),
      ),
    );
  });
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
  return { changes, text: JSON.stringify(renderer?.toJSON()) };
}

beforeEach(() => {
  installationReads = 0;
});

test('open Advanced with managed git: the choice shows and Kortix managed stays the default over a GitHub connection', async () => {
  const { changes, text } = await renderFields({ ...INITIAL_FORM_STATE, name: 'Harbor Lantern' });
  expect(installationReads).toBe(1);
  expect(text).toContain('Git account');
  expect(changes).toEqual([]);
});

test('own GitLab picked on a first workspace: the form says to connect after the create', async () => {
  const { text } = await renderFields({ ...INITIAL_FORM_STATE, name: 'Harbor Lantern', git: emptyDestination('gitlab') });
  expect(text).toContain('git-provider-after-create');
  expect(text).toContain('Create this workspace with Kortix managed first.');
});
