import { expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { IntlTestProvider } from '../../test-utils/intl';
import { TestUiHost } from '../../test-utils/ui-host';
import type { ReviewItem } from './types';

const win = new Window();
Object.assign(globalThis, {
  window: win,
  document: win.document,
  navigator: win.navigator,
  MutationObserver: win.MutationObserver,
  KeyboardEvent: win.KeyboardEvent,
  getComputedStyle: win.getComputedStyle.bind(win),
  requestAnimationFrame: win.requestAnimationFrame.bind(win),
  cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
  HTMLElement: win.HTMLElement,
  Element: win.Element,
  Node: win.Node,
  ShadowRoot: win.ShadowRoot,
});
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
  value: true,
  configurable: true,
});
win.HTMLElement.prototype.getBoundingClientRect = () => new win.DOMRect(0, 0, 1200, 900);
globalThis.ResizeObserver = class {
  observe() {}
  disconnect() {}
  unobserve() {}
} as typeof ResizeObserver;
const { ReviewCenter } = await import('./review-center');

const change = (n: number, risk: ReviewItem['risk'], extra: Record<string, unknown> = {}): ReviewItem =>
  ({
    id: `cr:cr-${n}`,
    kind: 'change',
    status: 'needs_you',
    risk,
    title: `Change ${n}`,
    summary: '',
    agent: '',
    project: 'Synthetic',
    createdAt: '2026-11-30T00:00:00Z',
    detail: {
      crId: `cr-${n}`,
      number: n,
      whatChanged: [],
      impact: '',
      verification: [],
      requestedChanges: [],
      advanced: { headRef: 'h', baseRef: 'main', headSha: '', baseSha: '', additions: 3, deletions: 1, files: [], mergeMode: 'merge' },
      ...extra,
    },
  }) as unknown as ReviewItem;

async function mount(items: ReviewItem[], onMergeLowRisk?: (id: string) => Promise<void>) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <IntlTestProvider>
        <TestUiHost>
          <ReviewCenter initialItems={items} onAct={() => undefined} onMergeLowRisk={onMergeLowRisk} />
        </TestUiHost>
      </IntlTestProvider>,
    ),
  );
  return { host, root };
}

test('low-risk changes that merge cleanly lead the list under Low risk, with Merge all', async () => {
  const { host, root } = await mount(
    [
      change(1, 'medium', { ready: true, riskReasons: [{ code: 'runs_code', count: 2, paths: [] }] }),
      change(2, 'low', { ready: true, riskReasons: [] }),
      change(3, 'low', { ready: false, blocked: { code: 'conflict', count: 2 }, riskReasons: [] }),
    ],
    async () => undefined,
  );
  try {
    const section = host.querySelector('section[aria-label="Low risk"]');
    expect(section).not.toBeNull();
    // Only the clean low-risk change is in it; the conflicted one is not.
    expect(section!.textContent).toContain('Change 2');
    expect(section!.textContent).not.toContain('Change 3');
    expect(section!.textContent).toContain('Merge all');
    // The medium one says why, in plain words.
    expect(host.textContent).toContain('Changes code that runs');
    expect(host.textContent).toContain('Edits the same 2 files as a newer change');
  } finally {
    act(() => root.unmount());
  }
});

test('no Low risk section without a merge path or with no clean low-risk change', async () => {
  const a = await mount([change(2, 'low', { ready: true, riskReasons: [] })]);
  expect(a.host.querySelector('section[aria-label="Low risk"]')).toBeNull();
  act(() => a.root.unmount());
  const b = await mount([change(1, 'medium', { ready: true, riskReasons: [] })], async () => undefined);
  expect(b.host.querySelector('section[aria-label="Low risk"]')).toBeNull();
  act(() => b.root.unmount());
});

test('Merge all keeps a refused change in the list with its reason in plain words', async () => {
  const refusal = Object.assign(new Error('fatal: base moved, push rejected'), {
    status: 409,
    code: 'CR_HEAD_MOVED',
    data: { code: 'CR_HEAD_MOVED' },
  });
  const { host, root } = await mount(
    [change(2, 'low', { ready: true, riskReasons: [] }), change(4, 'low', { ready: true, riskReasons: [] })],
    async (id) => {
      if (id === 'cr:cr-4') throw refusal;
    },
  );
  try {
    const mergeAll = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Merge all');
    await act(async () => mergeAll!.click());
    const confirm = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Merge 2 changes');
    expect(confirm).toBeDefined();
    await act(async () => confirm!.click());
    expect(host.textContent).toContain('The agent updated this change after you opened it.');
    expect(host.textContent).not.toContain('fatal');
  } finally {
    act(() => root.unmount());
  }
});
