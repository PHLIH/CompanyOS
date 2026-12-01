import { expect, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Window } from 'happy-dom';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { IntlTestProvider } from '../../test-utils/intl';
import { TestUiHost } from '../../test-utils/ui-host';
import type { ReviewActions } from './review-detail';
import type { ReviewItem } from './types';

const win = new Window();
Object.assign(globalThis, {
  window: win,
  document: win.document,
  navigator: win.navigator,
  MutationObserver: win.MutationObserver,
  getComputedStyle: win.getComputedStyle.bind(win),
  requestAnimationFrame: win.requestAnimationFrame.bind(win),
  cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
  HTMLElement: win.HTMLElement,
  Element: win.Element,
  Node: win.Node,
  ShadowRoot: win.ShadowRoot,
  // A menu row dispatches its select event: it must be the DOM's own class.
  Event: win.Event,
  CustomEvent: win.CustomEvent,
});
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
globalThis.ResizeObserver = class {
  observe() {}
  disconnect() {}
  unobserve() {}
} as typeof ResizeObserver;
const { ReviewDetail } = await import('./review-detail');

type Change = Extract<ReviewItem, { kind: 'change' }>;

const change = (status: ReviewItem['status'], risk: ReviewItem['risk'], extra: Record<string, unknown> = {}): Change =>
  ({
    id: 'cr:cr-7',
    kind: 'change',
    status,
    risk,
    title: 'Add yearly billing',
    summary: '',
    agent: 'Growth agent',
    project: 'Synthetic',
    createdAt: '2026-11-30T00:00:00Z',
    primaryAction: 'Merge',
    secondaryAction: 'Ask for changes',
    detail: {
      crId: 'cr-7',
      number: 7,
      whatChanged: ['Adds a yearly toggle'],
      impact: '',
      verification: [],
      requestedChanges: [],
      riskReasons: [],
      advanced: { headRef: 'h', baseRef: 'main', headSha: '', baseSha: '', additions: 3, deletions: 1, files: [], mergeMode: 'merge' },
      ...extra,
    },
  }) as unknown as Change;

function actions(over: Partial<ReviewActions> = {}): ReviewActions {
  return { resolve: () => undefined, decideAction: () => undefined, allows: () => true, connected: true, ...over };
}

async function mount(item: ReviewItem, acts: ReviewActions) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    root.render(
      <QueryClientProvider client={qc}>
        <IntlTestProvider>
          <TestUiHost>
            <ReviewDetail item={item} actions={acts} onBack={() => undefined} onResolved={() => undefined} />
          </TestUiHost>
        </IntlTestProvider>
      </QueryClientProvider>,
    ),
  );
  return { host, unmount: () => act(() => root.unmount()) };
}

const buttons = (host: HTMLElement) => [...host.querySelectorAll('button')].map((b) => b.textContent?.trim());

test('the pane leads with the result, then refs, properties, risk, outputs, checks and the diff list, unfolded', async () => {
  const { host, unmount } = await mount(
    change('needs_you', 'medium', {
      outcomeSummary: 'Pricing page offers yearly billing',
      previewUrl: 'https://preview.example.test/pricing',
      checked: ['Page builds'],
      riskReasons: [{ code: 'runs_code', count: 2, paths: [] }],
    }),
    actions(),
  );
  try {
    expect(host.querySelector('h1')?.textContent).toBe('Pricing page offers yearly billing');
    const order = [...host.querySelectorAll('[data-pane-part]')].map((el) => el.getAttribute('data-pane-part'));
    expect(order).toEqual(['meta', 'properties', 'risk', 'what-changed', 'checked', 'changes']);
    expect(host.querySelector('[data-pane-part="meta"]')?.textContent).toContain('main');
    expect(host.querySelector('[data-testid="change-counts"]')?.textContent).toContain('+3');
    // The property row: status, risk, author, time.
    expect(host.querySelector('[data-testid="change-status"]')?.textContent).toBe('Open');
    const badge = host.querySelector('[data-testid="risk-badge"]')!;
    expect(badge.getAttribute('data-risk')).toBe('medium');
    expect(badge.textContent).toContain('Medium risk');
    expect(badge.querySelector('[data-risk-glyph="medium"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="change-author"]')?.textContent).toBe('Growth agent');
    const risk = host.querySelector('[data-testid="risk-summary"]')!;
    expect(risk.textContent).toContain('Read what changed');
    expect(risk.textContent).toContain('Changes code that runs');
    expect(host.textContent).toContain('Reported by the agent');
    // The preview is a link row in What changed, named by its host.
    const link = host.querySelector('[data-output-link]')!;
    expect(link.textContent).toContain('preview.example.test');
    expect(link.querySelector('a')?.getAttribute('href')).toBe('https://preview.example.test/pricing');
    // No fold: the diff list is in the page.
    expect(host.textContent).not.toContain('How it was built');
    expect(host.querySelector('[data-slot="collapsible-trigger"]')).toBeNull();
    // One primary, one secondary in the toolbar; Dismiss is not a button there.
    expect(buttons(host)).toEqual(expect.arrayContaining(['Ask for changes', 'Merge']));
    expect(buttons(host)).not.toContain('Dismiss');
  } finally {
    unmount();
  }
});

test('the header is a breadcrumb: the number, then the title, with no workspace name or state chip', async () => {
  const { host, unmount } = await mount(change('needs_you', 'low'), actions());
  try {
    const header = host.querySelector('header')!;
    const crumb = header.querySelector('[data-testid="pane-crumb"]')!;
    expect(crumb.textContent).toBe('#7Add yearly billing');
    expect(header.textContent).not.toContain('Synthetic');
    expect(header.textContent).not.toContain('Open');
    expect(header.querySelector('[data-testid="risk-badge"]')).toBeNull();
    // Close stands apart from the actions.
    expect(header.querySelector('[aria-label="Close"]')).not.toBeNull();
  } finally {
    unmount();
  }
});

test('the ⋯ menu holds Open session and Dismiss, and Dismiss resolves the change', async () => {
  const resolved: string[] = [];
  const opened: string[] = [];
  const item = { ...change('needs_you', 'low'), sessionId: 'ses-1' } as Change;
  const { host, unmount } = await mount(
    item,
    actions({ resolve: (_id, status) => resolved.push(status), openSession: (id) => opened.push(id) }),
  );
  try {
    expect(buttons(host)).not.toContain('Open session');
    const trigger = host.querySelector<HTMLElement>('[data-testid="change-overflow"]')!;
    expect(trigger.getAttribute('aria-label')).toBe('More actions');
    await act(async () => {
      trigger.click();
    });
    const dismiss = document.querySelector<HTMLElement>('[data-testid="change-dismiss"]')!;
    expect(dismiss.textContent).toContain('Dismiss');
    expect(dismiss.textContent).toContain('Close without merging. You can reopen it.');
    expect(document.body.textContent).toContain('Open session');
    await act(async () => dismiss.click());
    expect(resolved).toEqual(['dismissed']);
  } finally {
    unmount();
  }
});

test('a viewer who may not dismiss and has no session gets no ⋯ menu', async () => {
  const { host, unmount } = await mount(
    change('needs_you', 'low'),
    actions({ allows: (_item, verdict) => verdict !== 'dismiss' }),
  );
  try {
    expect(host.querySelector('[data-testid="change-overflow"]')).toBeNull();
  } finally {
    unmount();
  }
});

test('each "path: description" line is a file row with its type glyph; a line without a path stays text', async () => {
  const { host, unmount } = await mount(
    change('needs_you', 'low', {
      whatChanged: [
        'reports/q3/summary.pdf: Quarterly summary for the board',
        'proposal.docx: Draft proposal',
        'decks/kickoff.pptx: Kickoff slides',
        'data/forecast.xlsx: Forecast model',
        'data/leads.csv: Cleaned lead list',
        'site/index.html: Landing page',
        'notes/README.md: How to run it',
        'img/hero.png: Hero image',
        'img/team.jpg: Team photo',
        'bin/tool.wasm: Build output',
        'Rewrote the intro to be shorter',
      ],
    }),
    actions(),
  );
  try {
    const rows = [...host.querySelectorAll<HTMLElement>('[data-output-file]')];
    const icon = (path: string) => rows.find((r) => r.dataset.outputFile === path)?.dataset.fileIcon;
    expect(rows).toHaveLength(8);
    expect(icon('reports/q3/summary.pdf')).toBe('FilePdfIcon');
    expect(icon('proposal.docx')).toBe('FileDocIcon');
    expect(icon('decks/kickoff.pptx')).toBe('FilePptIcon');
    expect(icon('data/forecast.xlsx')).toBe('FileXlsIcon');
    expect(icon('data/leads.csv')).toBe('FileCsvIcon');
    expect(icon('site/index.html')).toBe('FileHtmlIcon');
    expect(icon('notes/README.md')).toBe('FileMdIcon');
    expect(icon('img/hero.png')).toBe('FilePngIcon');
    // Name in ink, its folder and the note muted.
    const pdf = rows[0];
    expect(pdf.querySelector('.font-medium')?.textContent).toBe('summary.pdf');
    expect(pdf.textContent).toContain('reports/q3');
    expect(pdf.textContent).toContain('Quarterly summary for the board');
    // Past eight rows the rest fold into a count; the plain line stays text.
    expect(host.textContent).toContain('2 more files');
    const text = host.querySelector('[data-pane-part="what-changed"] ul.list-disc');
    expect(text?.textContent).toBe('Rewrote the intro to be shorter');
  } finally {
    unmount();
  }
});

test('a change whose agent reported nothing lists the files it adds as its outputs', async () => {
  const { host, unmount } = await mount(
    { ...change('needs_you', 'low', {
      // The SDK's fallback when the agent reported nothing: the row's summary.
      whatChanged: ['#7 · h → main'],
      advanced: {
        headRef: 'h',
        baseRef: 'main',
        headSha: '',
        baseSha: '',
        additions: 40,
        deletions: 2,
        mergeMode: 'merge',
        files: [
          { path: 'out/report.pdf', status: 'added', additions: 0, deletions: 0 },
          { path: 'out/table.csv', status: 'added', additions: 30, deletions: 0 },
          { path: 'src/app.ts', status: 'modified', additions: 10, deletions: 2 },
        ],
      },
    }), summary: 'Proposed from a session' } as Change,
    actions(),
  );
  try {
    const rows = [...host.querySelectorAll<HTMLElement>('[data-output-file]')].map((r) => r.dataset.outputFile);
    expect(rows).toEqual(['out/report.pdf', 'out/table.csv']);
    expect(host.querySelector('[data-pane-part="what-changed"]')?.textContent).not.toContain('→ main');
    // A row that names a file in the diff shows its changes.
    const row = host.querySelector('[data-output-file="out/report.pdf"] button');
    expect(row?.getAttribute('aria-label')).toBe('Show the changes to report.pdf');
  } finally {
    unmount();
  }
});

test('parseOutcomeLine reads a path and its note, and leaves a sentence alone', async () => {
  const { parseOutcomeLine } = await import('./review-detail');
  expect(parseOutcomeLine('docs/plan.md: The plan')).toEqual({ path: 'docs/plan.md', description: 'The plan' });
  expect(parseOutcomeLine('`index.html`: Landing page')).toEqual({ path: 'index.html', description: 'Landing page' });
  expect(parseOutcomeLine('- out/a.pdf')).toEqual({ path: 'out/a.pdf' });
  expect(parseOutcomeLine('New page community/board.md: purpose, members')).toEqual({
    path: 'community/board.md',
    description: 'New page · purpose, members',
  });
  expect(parseOutcomeLine('Format script in package.json')).toEqual({
    path: 'package.json',
    description: 'Format script in package.json',
  });
  expect(parseOutcomeLine('Note: nothing else changed')).toBeNull();
  expect(parseOutcomeLine('Adds a yearly toggle')).toBeNull();
  expect(parseOutcomeLine('Bumped the plan to v2.0')).toBeNull();
  expect(parseOutcomeLine('See https://example.test: docs')).toBeNull();
});

test('without an outcome summary the title is the result sentence', async () => {
  const { host, unmount } = await mount(change('needs_you', 'low'), actions());
  try {
    expect(host.querySelector('h1')?.textContent).toBe('Add yearly billing');
    const risk = host.querySelector('[data-testid="risk-summary"]')!;
    expect(risk.textContent).toBe('Safe to merge without reading');
    expect(host.querySelector('[data-risk-glyph="low"]')).not.toBeNull();
  } finally {
    unmount();
  }
});

test('high risk tells the reader to ask someone who knows the area', async () => {
  const { host, unmount } = await mount(
    change('needs_you', 'high', { riskReasons: [{ code: 'grant_change', count: 1, paths: [] }] }),
    actions(),
  );
  try {
    const risk = host.querySelector('[data-testid="risk-summary"]')!;
    expect(risk.textContent).toContain('Ask someone who knows this area, or open the session');
    expect(risk.textContent).toContain('Changes what an agent is allowed to do');
    expect(host.querySelector('[data-risk-glyph="high"]')).not.toBeNull();
  } finally {
    unmount();
  }
});

test('a merged change offers Undo merge, which asks the host to confirm', async () => {
  const undone: string[] = [];
  const { host, unmount } = await mount(
    change('approved', 'low'),
    actions({ undoMerge: (item) => undone.push(item.detail.crId!), mergeAgain: () => undefined }),
  );
  try {
    const undo = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Undo merge'));
    expect(undo).toBeDefined();
    await act(async () => undo!.click());
    expect(undone).toEqual(['cr-7']);
    expect(buttons(host)).not.toContain('Merge again');
  } finally {
    unmount();
  }
});

test('an undone merge reads "Merge undone" and offers Merge again', async () => {
  const again: string[] = [];
  const { host, unmount } = await mount(
    change('approved', 'low', { revertedAt: '2026-12-01T10:00:00Z' }),
    actions({ undoMerge: () => undefined, mergeAgain: (item) => again.push(item.detail.crId!) }),
  );
  try {
    expect(host.querySelector('[data-testid="merge-note"]')?.textContent).toBe('Merge undone');
    const button = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Merge again'));
    await act(async () => button!.click());
    expect(again).toEqual(['cr-7']);
    expect(buttons(host).some((label) => label?.includes('Undo merge'))).toBe(false);
  } finally {
    unmount();
  }
});

test('a change carried by another merge names it and offers no undo', async () => {
  const { host, unmount } = await mount(
    change('approved', 'low', { landedViaCrId: 'cr-8' }),
    actions({ undoMerge: () => undefined, mergeAgain: () => undefined, changeNumber: (id) => (id === 'cr-8' ? 8 : undefined) }),
  );
  try {
    expect(host.querySelector('[data-testid="merge-note"]')?.textContent).toBe('Merged as part of #8');
    expect(buttons(host).some((label) => label?.includes('Undo merge'))).toBe(false);
  } finally {
    unmount();
  }
});

test('a carrier not loaded reads "Merged as part of another change"; an auto-merge names the rule owner', async () => {
  const a = await mount(change('approved', 'low', { landedViaCrId: 'cr-99' }), actions({ undoMerge: () => undefined }));
  expect(a.host.querySelector('[data-testid="merge-note"]')?.textContent).toBe('Merged as part of another change');
  a.unmount();
  const b = await mount(change('approved', 'low', { autoMergedByName: 'Sam' }), actions({ undoMerge: () => undefined }));
  expect(b.host.querySelector('[data-testid="merge-note"]')?.textContent).toBe('Merged automatically · rule set by Sam');
  expect(buttons(b.host).some((label) => label?.includes('Undo merge'))).toBe(true);
  b.unmount();
});

test('a viewer who may not merge sees no Undo merge', async () => {
  const { host, unmount } = await mount(
    change('approved', 'low'),
    actions({ undoMerge: () => undefined, allows: (_item, verdict) => verdict !== 'approve' }),
  );
  try {
    expect(buttons(host).some((label) => label?.includes('Undo merge'))).toBe(false);
  } finally {
    unmount();
  }
});

test('an output row opens the full-screen preview at the head; the arrows step through outputs and Esc closes it', async () => {
  const { ProjectFilesProvider } = await import('../../files/project/context');
  const item = change('needs_you', 'low', {
    whatChanged: ['reports/q3.pdf: Board summary', 'plans/tasks.xlsx: Task tracker'],
    advanced: {
      headRef: 'h',
      baseRef: 'main',
      headSha: 'a'.repeat(40),
      baseSha: '',
      additions: 0,
      deletions: 0,
      files: [
        { path: 'reports/q3.pdf', status: 'added', additions: 0, deletions: 0 },
        { path: 'plans/tasks.xlsx', status: 'added', additions: 0, deletions: 0 },
        { path: 'old/draft.docx', status: 'deleted', additions: 0, deletions: 0 },
      ],
      mergeMode: 'merge',
    },
  });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, enabled: false } } });
  await act(async () =>
    root.render(
      <QueryClientProvider client={qc}>
        <IntlTestProvider>
          <TestUiHost>
            <ProjectFilesProvider value={{ projectId: 'project-1', ref: '' }}>
              <ReviewDetail item={item} actions={actions()} onBack={() => undefined} onResolved={() => undefined} />
            </ProjectFilesProvider>
          </TestUiHost>
        </IntlTestProvider>
      </QueryClientProvider>,
    ),
  );
  const dialog = () => document.body.querySelector<HTMLElement>('[data-file-preview-overlay][role="dialog"]');
  const key = (k: string) =>
    act(async () => {
      window.dispatchEvent(new win.KeyboardEvent('keydown', { key: k, bubbles: true }) as unknown as Event);
    });
  try {
    expect(dialog()).toBeNull();
    const row = host.querySelector<HTMLButtonElement>('[data-output-file="reports/q3.pdf"] [data-output-preview]');
    expect(row?.getAttribute('aria-label')).toBe('Preview q3.pdf');
    await act(async () => row!.click());
    expect(dialog()).not.toBeNull();
    // The deleted file is not an output to open: two, not three.
    expect(dialog()!.querySelector('[data-file-position]')?.textContent).toBe('1 of 2');
    expect(dialog()!.querySelector('[data-file-type]')?.textContent).toBe('PDF');
    // A fixed set of files at one commit: no history control.
    expect(dialog()!.textContent).not.toContain('History');
    await key('ArrowRight');
    expect(dialog()!.querySelector('[data-file-position]')?.textContent).toBe('2 of 2');
    expect(dialog()!.querySelector('[data-file-type]')?.textContent).toBe('XLSX');
    await key('Escape');
    expect(dialog()).toBeNull();
  } finally {
    act(() => root.unmount());
  }
});
