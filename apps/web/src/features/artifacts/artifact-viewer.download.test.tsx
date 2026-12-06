// KRTX-5429: the HTML artifact viewer's ⋯ menu has "Download original". It saves the artifact
// as stored in Files at the version on screen: a single file as its own bytes and name, a folder
// of several files as a zip of the folder. A failed read shows an error, never a download.
// The viewer renders through its public component; the SDK data hooks, the file read and the
// browser download are the seams.
import { afterEach, expect, mock, test } from 'bun:test';
import { act, createElement, Fragment, type ReactNode } from 'react';
import type { ArtifactDetail } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Window } from 'happy-dom';
import JSZip from 'jszip';

const win = new Window({ width: 1440, height: 900, url: 'http://localhost:3000' });
const define = (key: string, value: unknown) => Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
for (const key of Object.getOwnPropertyNames(win)) {
  if (/^[A-Z]/.test(key) && (!(key in globalThis) || key.endsWith('Event'))) define(key, Reflect.get(win, key));
}
Object.entries({
  IS_REACT_ACT_ENVIRONMENT: true,
  window: win,
  document: win.document,
  navigator: win.navigator,
  location: win.location,
  requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  getComputedStyle: win.getComputedStyle.bind(win),
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
}).forEach(([key, value]) => define(key, value));

// The menu renders inline (a portal needs pointer events happy-dom does not drive); an item is a
// button that runs its `onSelect`, as a click on the real item does.
const realDropdownMenu = await import('@kortix/ui/dropdown-menu');
mock.module('@kortix/ui/dropdown-menu', () => ({
  ...realDropdownMenu,
  DropdownMenu: ({ children }: { children?: ReactNode }) => createElement(Fragment, null, children),
  DropdownMenuTrigger: ({ children }: { children?: ReactNode }) => createElement(Fragment, null, children),
  DropdownMenuContent: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DropdownMenuItem: ({ children, onSelect, asChild }: { children?: ReactNode; onSelect?: () => void; asChild?: boolean }) =>
    asChild ? createElement(Fragment, null, children) : createElement('button', { type: 'button', onClick: () => onSelect?.() }, children),
}));

mock.module('next/navigation', () => ({
  useRouter: () => ({ push: () => {}, replace: () => {}, prefetch: () => {}, back: () => {} }),
  usePathname: () => '/workspaces/p-1/artifacts/a-1',
  useParams: () => ({}),
}));
mock.module('./artifact-folder-tree', () => ({ ArtifactFolderPath: () => null }));
mock.module('./ask-agent-sheet', () => ({ AskAgentSheet: () => null }));
const realArtifactsUi = await import('@kortix/ui/artifacts');
mock.module('@kortix/ui/artifacts', () => ({ ...realArtifactsUi, ArtifactFrame: () => null }));

let artifact: ArtifactDetail;
const realSdkReact = await import('@kortix/sdk/react');
const idle = { mutate: () => {}, mutateAsync: async () => {}, isPending: false };
mock.module('@kortix/sdk/react', () => ({
  ...realSdkReact,
  useArtifact: () => ({ data: artifact, isError: false, error: null, isFetching: false, refetch: async () => undefined }),
  useArtifacts: () => ({ data: [] }),
  useArtifactVersions: () => ({ data: [], isLoading: false }),
  useArtifactMutations: () => ({ update: idle, pin: idle, remove: idle, restore: idle }),
}));

// Files: path → bytes. A path missing from it answers like the content route's 404.
let files: Record<string, string> = {};
const reads: Array<{ path?: string; version?: string }> = [];
const realSdk = await import('@kortix/sdk');
mock.module('@kortix/sdk', () => ({
  ...realSdk,
  readArtifactFile: async (_projectId: string, _artifactId: string, options: { path?: string; version?: string } = {}) => {
    reads.push({ path: options.path, version: options.version });
    const bytes = files[options.path ?? ''];
    if (bytes === undefined) throw new realSdk.ApiError('File not found', { status: 404 });
    return new Blob([bytes], { type: 'text/html' });
  },
}));

// Each click ends in exactly one download or one error toast; `settled` resolves on it.
let settle = () => {};
const downloads: Array<{ blob: Blob; name: string }> = [];
mock.module('@kortix/ui/internal/lib/utils/download', () => ({
  downloadBlob: (blob: Blob, name: string) => {
    downloads.push({ blob, name });
    settle();
  },
}));
const errors: string[] = [];
const realToast = await import('@kortix/ui/toast');
mock.module('@kortix/ui/toast', () => ({ ...realToast, errorToast: (message: string) => {
    errors.push(message);
    settle();
  } }));

const { createRoot } = await import('react-dom/client');
const { ArtifactViewer } = await import('./artifact-viewer');

const container = document.createElement('div');
document.body.append(container);
let root = createRoot(container);

afterEach(async () => {
  await act(async () => root.unmount());
  root = createRoot(container);
  files = {};
  reads.length = 0;
  downloads.length = 0;
  errors.length = 0;
});

function htmlArtifact(overrides: Partial<ArtifactDetail> & { files?: string[]; versionId?: string | null }): ArtifactDetail {
  const { files: paths = [], versionId = null, ...rest } = overrides;
  return {
    artifact_id: 'a-1',
    project_id: 'p-1',
    title: 'Synthetic deck',
    description: null,
    type: 'html',
    kind: 'slides',
    path: '/workspace/decks/q3-deck.html',
    entry: 'q3-deck.html',
    visibility: 'project',
    shared_with_user_ids: [],
    pinned: false,
    created_by: { user_id: 'u-1', name: null, email: null, avatar_url: null },
    created_by_session_id: null,
    can_manage: true,
    can_edit: true,
    view_url: 'https://content.example.test/a-1/',
    web_url: 'http://localhost:3000/workspaces/p-1/artifacts/a-1',
    public_url: null,
    public_content_url: null,
    created_at: '2026-12-01T10:00:00.000Z',
    updated_at: '2026-12-01T10:00:00.000Z',
    entry_version: 'entry-1',
    version: {
      id: versionId,
      files: paths.map((path) => ({ path, size: 1, content_type: 'text/html' })),
      view_url: 'https://content.example.test/a-1/',
    },
    ...rest,
  };
}

async function render() {
  const viewer = createElement(ArtifactViewer, { projectId: 'p-1', artifactId: 'a-1' });
  await act(async () => root.render(createElement(QueryClientProvider, { client: new QueryClient() }, viewer)));
}

function menuItem(label: string) {
  return [...container.querySelectorAll('button')].find((button) => button.textContent?.trim() === label);
}

async function downloadOriginal() {
  const item = menuItem('Download original');
  if (!item) throw new Error('the menu has no Download original');
  await act(async () => {
    const settled = new Promise<void>((resolve) => (settle = resolve));
    item.click();
    await settled;
  });
}

test('a single-file HTML deck downloads its own bytes under its file name', async () => {
  const html = '<!doctype html><section>Slide 1</section><section>Slide 2</section>';
  files = { 'q3-deck.html': html };
  artifact = htmlArtifact({ files: ['q3-deck.html'] });
  await render();
  await downloadOriginal();

  expect(reads).toEqual([{ path: 'q3-deck.html', version: undefined }]);
  expect(downloads.map((d) => d.name)).toEqual(['q3-deck.html']);
  expect(await downloads[0]?.blob.text()).toBe(html);
  expect(errors).toEqual([]);
});

test('an old version on screen downloads that version', async () => {
  files = { 'q3-deck.html': '<p>older</p>' };
  artifact = htmlArtifact({ files: ['q3-deck.html'], versionId: 'commit-7' });
  await render();
  await downloadOriginal();

  expect(reads).toEqual([{ path: 'q3-deck.html', version: 'commit-7' }]);
  expect(await downloads[0]?.blob.text()).toBe('<p>older</p>');
});

test('a folder with only its index downloads the index under the folder name', async () => {
  files = { 'index.html': '<p>deck</p>' };
  artifact = htmlArtifact({ path: '/workspace/decks/board-deck', entry: 'index.html', files: ['index.html'] });
  await render();
  await downloadOriginal();

  expect(downloads.map((d) => d.name)).toEqual(['board-deck.html']);
  expect(await downloads[0]?.blob.text()).toBe('<p>deck</p>');
});

test('a folder with assets downloads every file in one zip named after the folder', async () => {
  files = { 'index.html': '<img src="assets/logo.svg">', 'assets/logo.svg': '<svg/>' };
  artifact = htmlArtifact({ path: '/workspace/decks/board-deck', entry: 'index.html', files: ['assets/logo.svg', 'index.html'] });
  await render();
  await downloadOriginal();

  expect(downloads.map((d) => d.name)).toEqual(['board-deck.zip']);
  const [zipped] = downloads;
  if (!zipped) throw new Error('nothing downloaded');
  const zip = await JSZip.loadAsync(await zipped.blob.arrayBuffer());
  expect(Object.keys(zip.files).filter((name) => !zip.files[name]?.dir).sort()).toEqual(['assets/logo.svg', 'index.html']);
  expect(await zip.file('index.html')?.async('string')).toBe('<img src="assets/logo.svg">');
  expect(await zip.file('assets/logo.svg')?.async('string')).toBe('<svg/>');
});

test('a failed read shows an error and downloads nothing', async () => {
  files = {};
  artifact = htmlArtifact({ files: ['q3-deck.html'] });
  await render();
  await downloadOriginal();

  expect(downloads).toEqual([]);
  expect(errors).toEqual(['Could not download “Synthetic deck”. Try again.']);
});

test('a doc keeps Export as PDF and has no Download original', async () => {
  artifact = htmlArtifact({ type: 'doc', kind: 'doc', path: '/workspace/notes/plan.md', entry: 'plan.md', files: ['plan.md'] });
  await render();

  expect(menuItem('Export as PDF')).toBeDefined();
  expect(menuItem('Download original')).toBeUndefined();
});
