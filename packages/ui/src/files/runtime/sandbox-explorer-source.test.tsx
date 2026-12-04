import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { configureKortix } from '@kortix/sdk';
import { qk, useRuntimeConnectionStore } from '@kortix/sdk/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Window } from 'happy-dom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

/**
 * The session file panel's preview source (`sandboxExplorerSource.useFileViewerSource`)
 * on a workspace with the `config_volume` flag on. While the box runs, the
 * preview reads the box: the mirror source (the project's files at the
 * session branch) is not in use, so its served check sends no root listing.
 * Once the box parks, the mirror source is the one in use, and its check sends
 * one listing at the session branch.
 */

const browser = new Window({ url: 'http://localhost/workspaces/p1/sessions/s1' });
const originals = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({
  window: browser, document: browser.document, navigator: browser.navigator,
  HTMLElement: browser.HTMLElement, Element: browser.Element, Node: browser.Node,
  MutationObserver: browser.MutationObserver, IS_REACT_ACT_ENVIRONMENT: true,
})) {
  originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { configurable: true, value });
}

const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (input: RequestInfo | URL) => {
  const path = new URL(String(input instanceof Request ? input.url : input)).pathname;
  return path.endsWith('/workspaces/p1/files')
    ? Response.json({ entries: [], truncated: false, next_cursor: null, source: 'config_volume' })
    : new Response('{}', { status: 500 });
}) as typeof fetch);
configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });

// The member may write files: the permission answer this test does not fetch.
const permissions = await import('../../internal/lib/use-project-can');
mock.module('../../internal/lib/use-project-can', () => ({
  ...permissions,
  useProjectCan: () => ({ allowed: true, isLoading: false }),
}));

const { sandboxExplorerSource } = await import('./sandbox-explorer-source');
const { ProjectFilesProvider } = await import('../project/context');

let root: Root | null = null;
let container: HTMLElement;

beforeEach(() => {
  fetchSpy.mockClear();
  container = document.createElement('div');
  document.body.appendChild(container);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = '';
});

afterAll(() => {
  fetchSpy.mockRestore();
  for (const [key, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

const settle = async () => {
  for (let i = 0; i < 5; i++) await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
};
/** The root listings sent for workspace `p1`, by the ref they name. */
const listingRefs = () =>
  fetchSpy.mock.calls
    .map(([input]) => String(input instanceof Request ? input.url : input))
    .filter((url) => url.includes('/workspaces/p1/files?'))
    .map((url) => new URL(url).searchParams.get('ref'));

test('box running: no root listing; box parked: one, at the session branch', async () => {
  useRuntimeConnectionStore.setState({ status: 'connected', healthy: true, parked: false });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(qk.project.summary('p1'), { project_id: 'p1', default_branch: 'main', experimental: { config_volume: true } });
  function Probe() {
    sandboxExplorerSource.useFileViewerSource();
    return null;
  }
  await act(async () => {
    root = createRoot(container);
    root.render(
      <QueryClientProvider client={queryClient}>
        <ProjectFilesProvider value={{ projectId: 'p1', ref: 'session-branch' }}>
          <Probe />
        </ProjectFilesProvider>
      </QueryClientProvider>,
    );
  });
  await settle();
  expect(listingRefs()).toEqual([]);

  await act(async () => {
    useRuntimeConnectionStore.setState({ parked: true });
  });
  await settle();
  expect(listingRefs()).toEqual(['session-branch']);
});
