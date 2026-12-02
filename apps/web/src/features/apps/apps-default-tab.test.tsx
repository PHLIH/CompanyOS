import { afterEach, expect, mock, test } from 'bun:test';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Window } from 'happy-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { qk } from '../../../../../packages/sdk/src/react/query-keys';
import type { App, Artifact } from '@kortix/sdk';
import { TooltipProvider } from '@kortix/ui/tooltip';

// Mount the production components. Only routing, shell context and permission
// probes are substituted; inventory and flag reads use real SDK hooks/cache data.
const win = new Window();
Object.assign(globalThis, { window: win, document: win.document, navigator: win.navigator });
// Base UI's floating layers read DOM classes from globals.
for (const name of ['Element', 'HTMLElement', 'Node', 'ShadowRoot', 'DocumentFragment', 'customElements']) {
  Object.assign(globalThis, { [name]: Reflect.get(win, name) });
}
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
const projectId = 'project-apps-ga';
mock.module('next/navigation', () => ({
  useParams: () => ({ id: projectId }),
  usePathname: () => `/workspaces/${projectId}/apps`,
  useSearchParams: () => new URLSearchParams(),
}));
const realUiProvider = { ...(await import('@kortix/ui/providers/ui-provider')) };
mock.module('@kortix/ui/providers/ui-provider', () => ({
  ...realUiProvider,
  useUiParams: () => ({ id: projectId }),
  useUiPathname: () => `/workspaces/${projectId}/apps`,
  useUiSearchParams: () => new URLSearchParams(),
}));
mock.module('next/link', () => ({
  default: ({ href, children, prefetch: _prefetch, ...props }: React.PropsWithChildren<{ href: string; prefetch?: boolean }>) =>
    React.createElement('a', { href, ...props }, children),
}));
const hooks = await import('@kortix/ui/internal/hooks/index');
mock.module('@kortix/ui/internal/hooks/index', () => ({ ...hooks, useIsMobile: () => false }));
const sidebar = await import('@kortix/ui/sidebar');
mock.module('@kortix/ui/sidebar', () => ({
  ...sidebar,
  useSidebar: () => ({ setOpenMobile: () => {} }),
  useOptionalSidebar: () => null,
  SidebarMenuItem: ({ children }: React.PropsWithChildren) => React.createElement('li', null, children),
  SidebarMenuButton: ({ children }: React.PropsWithChildren) => children,
}));
mock.module('@kortix/ui/internal/layout/sidebar-toggle', () => ({ SidebarToggle: () => null }));
const projectCan = await import('@kortix/ui/internal/lib/use-project-can');
mock.module('@kortix/ui/internal/lib/use-project-can', () => ({
  ...projectCan,
  useProjectCan: () => ({ allowed: true }),
}));

// Opening an App is outside the filter contract under test.
mock.module('./app-detail', () => ({ AppDetailModal: () => null }));

const viewModule = await import('./apps-view');
let mounted: Root | undefined;
let client: QueryClient | undefined;
afterEach(() => {
  act(() => mounted?.unmount());
  mounted = undefined;
  client?.clear();
  win.document.body.replaceChildren();
});

const app: App = {
  app_id: 'synthetic-app', account_id: 'synthetic-account', project_id: projectId,
  slug: 'seed', name: 'Seed App', url: 'https://seed.example.test', access_mode: 'project',
  access_revision: 1, desired_state: 'running', active_deployment_id: null,
  machine: { cpu: 1, memory_gb: 2, disk_gb: 10 }, idle_timeout_seconds: 300,
  last_request_at: null, display: { listed: true, preview: 'none' },
  created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
};
const artifact: Artifact = {
  artifact_id: 'synthetic-doc', project_id: projectId, title: 'Seed Doc', description: null,
  type: 'doc', kind: 'doc', path: 'seed.md', entry: 'seed.md', visibility: 'project',
  shared_with_user_ids: [], pinned: false, created_by: { user_id: 'synthetic-user', name: 'Seed User', email: null, avatar_url: null },
  created_by_session_id: null, can_manage: true, view_url: '', web_url: '',
  public_url: null, public_content_url: null,
  created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
};

async function mount(apps: App[], artifacts: Artifact[]) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { enabled: false, retry: false, staleTime: Infinity } } });
  client = queryClient;
  queryClient.setQueryData(qk.project.apps(projectId), apps);
  queryClient.setQueryData(qk.project.artifactList(projectId, JSON.stringify({ scope: 'all', limit: 200 })), artifacts);
  const host = document.createElement('div');
  document.body.append(host);
  mounted = createRoot(host);
  await act(async () => mounted?.render(
    <QueryClientProvider client={queryClient}><TooltipProvider><viewModule.AppsView projectId={projectId} /></TooltipProvider></QueryClientProvider>,
  ));
  return host;
}
function selected(host: Element, tab: string) {
  return host.querySelector(`[data-testid="apps-tab-${tab}"]`)?.getAttribute('data-state');
}
async function click(host: Element, tab: string) {
  const target = host.querySelector(`[data-testid="apps-tab-${tab}"]`);
  expect(target).not.toBeNull();
  if (target instanceof win.HTMLElement) {
    await act(async () => target.click());
  }
}

test('Apps is selected on entry; All and Docs remain explicit alternate filters', async () => {
  const host = await mount([app], [artifact]);
  expect(selected(host, 'app')).toBe('active');
  expect(host.textContent).toContain('Seed App');
  expect(host.querySelector('[data-testid="library-artifact"]')).toBeNull();
  await click(host, 'all');
  expect(selected(host, 'all')).toBe('active');
  expect(host.textContent).toContain('Seed App');
  expect(host.querySelector('[data-testid="library-artifact"]')?.textContent).toContain('Seed Doc');
  await click(host, 'doc');
  expect(selected(host, 'doc')).toBe('active');
  expect(host.textContent).not.toContain('Seed App');
  expect(host.textContent).toContain('Seed Doc');
});

test('artifact-only projects keep Apps selected and offer All without silently showing artifacts', async () => {
  const host = await mount([], [artifact]);
  expect(selected(host, 'app')).toBe('active');
  expect(host.textContent).toContain('Apps you publish will show up here');
  expect(host.querySelector('[data-testid="library-artifact"]')).toBeNull();
  await click(host, 'all');
  expect(host.textContent).toContain('Seed Doc');
});

test('an empty project keeps the product empty state', async () => {
  const host = await mount([], []);
  expect(host.textContent).toContain('Apps you publish will show up here');
  expect(host.querySelector('[data-testid="library-artifact"]')).toBeNull();
});

test('a removed artifact kind falls back to All, not a missing tab', async () => {
  const host = await mount([app], [artifact]);
  await click(host, 'doc');
  await act(async () => {
    client?.setQueryData(qk.project.artifactList(projectId, JSON.stringify({ scope: 'all', limit: 200 })), []);
    // React Query batches observer updates onto the next task.
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(selected(host, 'all')).toBe('active');
  expect(host.textContent).toContain('Seed App');
  expect(host.querySelector('[data-testid="apps-tab-doc"]')).toBeNull();
});

test('returning to the page starts on Apps again after choosing All', async () => {
  const host = await mount([app], [artifact]);
  await click(host, 'all');
  await act(async () => mounted?.unmount());
  client?.clear();
  const reopened = await mount([app], [artifact]);
  expect(selected(reopened, 'app')).toBe('active');
  expect(reopened.querySelector('[data-testid="library-artifact"]')).toBeNull();
});
