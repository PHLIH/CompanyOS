import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { qk } from '@kortix/sdk/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Window } from 'happy-dom';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import type { FileSource } from '../viewer';

/**
 * The preview's file source on a workspace served from its config volume
 * (Config Volume Plan P3.10): the API refuses every file write there (`409
 * served_from_config_volume`), so the preview offers no edit and no save. A
 * git workspace keeps both for a member who may write.
 */

const browser = new Window({ url: 'http://localhost/workspaces/p1/files' });
const originals = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({
  window: browser, document: browser.document, navigator: browser.navigator,
  HTMLElement: browser.HTMLElement, Element: browser.Element, Node: browser.Node,
  MutationObserver: browser.MutationObserver, IS_REACT_ACT_ENVIRONMENT: true,
})) {
  originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { configurable: true, value });
}

const fetchSpy = spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 500 }));

// The member may write files: the permission answer this test does not fetch.
const permissions = await import('../../internal/lib/use-project-can');
mock.module('../../internal/lib/use-project-can', () => ({
  ...permissions,
  useProjectCan: () => ({ allowed: true, isLoading: false }),
}));

const { useProjectFileSource } = await import('./file-source');
const { ProjectFilesProvider } = await import('./context');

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

/** The file source the preview gets on workspace `p1`, served from its config volume or not. */
async function previewSource(served: boolean): Promise<FileSource> {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(qk.project.summary('p1'), { project_id: 'p1', default_branch: 'main', experimental: { config_volume: served } });
  let source: FileSource | null = null;
  function Probe() {
    source = useProjectFileSource();
    return null;
  }
  await act(async () => {
    root = createRoot(container);
    root.render(
      <QueryClientProvider client={queryClient}>
        <ProjectFilesProvider value={{ projectId: 'p1', ref: 'main', defaultBranch: 'main' }}>
          <Probe />
        </ProjectFilesProvider>
      </QueryClientProvider>,
    );
  });
  if (!source) throw new Error('the probe did not render');
  return source;
}

test('a workspace served from its config volume previews read-only: no edit, no save', async () => {
  const source = await previewSource(true);
  expect(source.editablePreview).toBe(false);
  expect(source.save).toBeUndefined();
});

test('a git workspace preview stays editable for a member who may write', async () => {
  const source = await previewSource(false);
  expect(source.editablePreview).toBe(true);
  expect(typeof source.save).toBe('function');
});
