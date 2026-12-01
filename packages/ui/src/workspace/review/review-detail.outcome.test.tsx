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
      advanced: {
        headRef: 'h',
        baseRef: 'main',
        headSha: '',
        baseSha: '',
        additions: 3,
        deletions: 1,
        files: [{ path: 'src/pricing.ts', status: 'modified', additions: 3, deletions: 1 }],
        mergeMode: 'merge',
      },
    }),
    actions(),
  );
  try {
    expect(host.querySelector('h1')?.textContent).toBe('Pricing page offers yearly billing');
    const order = [...host.querySelectorAll('[data-pane-part]')].map((el) => el.getAttribute('data-pane-part'));
    expect(order).toEqual(['properties', 'risk', 'what-changed', 'checked', 'changes']);
    expect(host.querySelector('[data-testid="change-refs"]')?.textContent).toContain('main');
    expect(host.querySelector('[data-testid="change-counts"]')?.textContent).toContain('+3');
    // One property row: status, risk, time, refs and counts; no author.
    expect(host.querySelector('[data-testid="change-status"]')?.textContent).toBe('Open');
    const badge = host.querySelector('[data-testid="risk-badge"]')!;
    expect(badge.getAttribute('data-risk')).toBe('medium');
    expect(badge.textContent).toContain('Medium risk');
    expect(badge.querySelector('[data-risk-glyph="medium"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="change-author"]')).toBeNull();
    const row = host.querySelector('[data-pane-part="properties"]')!;
    expect([...row.children].map((el) => el.getAttribute('data-testid'))).toEqual([
      'change-status',
      'risk-badge',
      'change-time',
      'change-refs',
      'change-counts',
    ]);
    expect(row.textContent).not.toContain('Growth agent');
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
    expect(icon('reports/q3/summary.pdf')).toBe('pdf');
    expect(icon('proposal.docx')).toBe('doc');
    expect(icon('decks/kickoff.pptx')).toBe('slides');
    expect(icon('data/forecast.xlsx')).toBe('sheet');
    expect(icon('data/leads.csv')).toBe('sheet');
    expect(icon('site/index.html')).toBe('web');
    expect(icon('notes/README.md')).toBe('text');
    expect(icon('img/hero.png')).toBe('image');
    // Each family has its own colour.
    const tone = (path: string) =>
      rows.find((r) => r.dataset.outputFile === path)?.querySelector('svg[data-file-kind]')?.getAttribute('class');
    expect(tone('reports/q3/summary.pdf')).toContain('text-kortix-red');
    expect(tone('proposal.docx')).toContain('text-kortix-blue');
    expect(tone('data/forecast.xlsx')).toContain('text-kortix-green');
    expect(tone('decks/kickoff.pptx')).toContain('text-kortix-orange');
    expect(tone('img/hero.png')).toContain('text-kortix-purple');
    expect(tone('notes/README.md')).toContain('text-muted-foreground');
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
    // The status says it; no note repeats it.
    const status = host.querySelector('[data-testid="change-status"]')!;
    expect(status.getAttribute('data-status')).toBe('undone');
    expect(status.textContent).toBe('Merge undone');
    expect(host.querySelector('[data-testid="merge-note"]')).toBeNull();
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
    // Both outputs are previewable: each is a tile, and the tile opens the preview.
    expect(host.querySelectorAll('[data-output-tiles] [data-output-file]')).toHaveLength(2);
    const row = host.querySelector<HTMLButtonElement>('button[data-output-file="reports/q3.pdf"]');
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

test('the risk glyph reads like a priority: dashes, one or two of three bars, a red square for high', async () => {
  const { RiskSignal } = await import('./risk-badge');
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <IntlTestProvider>
        {(['none', 'low', 'medium', 'high'] as const).map((level) => (
          <RiskSignal key={level} risk={level} pending small />
        ))}
        <RiskSignal risk="high" pending={false} small />
      </IntlTestProvider>,
    ),
  );
  try {
    const glyph = (level: string) => host.querySelectorAll(`[data-risk-glyph="${level}"]`)[0]!;
    // Not rated: three dashes on one line, muted.
    const dashes = [...glyph('none').querySelectorAll('rect')];
    expect(dashes).toHaveLength(3);
    expect(new Set(dashes.map((d) => d.getAttribute('y')))).toEqual(new Set(['7.25']));
    expect(glyph('none').querySelector('svg')?.getAttribute('class')).toContain('text-muted-foreground');
    // Low and medium: three ascending bars, one or two filled, in ink.
    expect(glyph('low').querySelectorAll('rect')).toHaveLength(3);
    expect(glyph('low').querySelectorAll('rect[data-filled]')).toHaveLength(1);
    expect(glyph('medium').querySelectorAll('rect[data-filled]')).toHaveLength(2);
    expect(glyph('medium').querySelector('svg')?.getAttribute('class')).toContain('text-foreground');
    const heights = [...glyph('medium').querySelectorAll('rect')].map((r) => Number(r.getAttribute('height')));
    expect(heights).toEqual([...heights].sort((a, b) => a - b));
    // High: one rounded square with "!", the only colour.
    const high = glyph('high');
    expect(high.querySelectorAll('rect')).toHaveLength(2);
    expect(high.querySelector('circle')).not.toBeNull();
    expect(high.querySelector('svg')?.getAttribute('class')).toContain('text-kortix-red');
    expect(high.getAttribute('aria-label')).toBe('High risk');
    // A settled change draws it muted.
    const settled = host.querySelectorAll('[data-risk-glyph="high"]')[1]!;
    expect(settled.querySelector('svg')?.getAttribute('class')).toContain('text-muted-foreground');
  } finally {
    act(() => root.unmount());
  }
});

test('the property row is icon and word, with no pill: status per state, risk and time', async () => {
  const cases = [
    [change('needs_you', 'low'), 'open', 'Open'],
    [change('approved', 'low'), 'merged', 'Merged'],
    [change('dismissed', 'low'), 'dismissed', 'Dismissed'],
    [change('approved', 'low', { revertedAt: '2026-12-01T10:00:00Z' }), 'undone', 'Merge undone'],
  ] as const;
  for (const [item, state, label] of cases) {
    const { host, unmount } = await mount(item, actions({ undoMerge: () => undefined, mergeAgain: () => undefined }));
    try {
      const row = host.querySelector('[data-pane-part="properties"]')!;
      const status = row.querySelector('[data-testid="change-status"]')!;
      expect(status.getAttribute('data-status')).toBe(state);
      expect(status.textContent).toBe(label);
      expect(status.querySelector('svg')).not.toBeNull();
      // No pill around a property: the only badges are the two refs.
      const props = [...row.children].filter((el) => el.getAttribute('data-testid') !== 'change-refs');
      for (const el of props) {
        expect(el.querySelector('[data-slot="badge"]')).toBeNull();
        expect(el.outerHTML).not.toContain('ring-1');
        expect(el.outerHTML).not.toContain('border');
      }
    } finally {
      unmount();
    }
  }
  const { host, unmount } = await mount(change('needs_you', 'medium'), actions());
  try {
    const open = host.querySelector('[data-testid="change-status"] svg')!;
    expect(open.getAttribute('class')).toContain('text-kortix-blue');
    expect(open.querySelector('circle')?.getAttribute('fill')).toBe('none');
    expect(host.querySelector('[data-testid="risk-badge"]')?.textContent).toBe('Medium risk');
  } finally {
    unmount();
  }
});

test('the refs are two secondary mono badges joined by an arrow; a long head is cut', async () => {
  const head = 'kortix/session-3f2b9c1e-8a77-4c1d-9e0f-2b6a1c9d7e55';
  const { host, unmount } = await mount(
    change('needs_you', 'low', {
      advanced: { headRef: head, baseRef: 'main', headSha: '', baseSha: '', additions: 3, deletions: 1, files: [], mergeMode: 'merge' },
    }),
    actions(),
  );
  try {
    const refs = host.querySelector('[data-testid="change-refs"]')!;
    const base = refs.querySelector('[data-ref="base"]')!;
    const tip = refs.querySelector('[data-ref="head"]')!;
    for (const badge of [base, tip]) {
      expect(badge.getAttribute('data-slot')).toBe('badge');
      expect(badge.className).toContain('bg-secondary');
      expect(badge.className).toContain('font-mono');
    }
    expect(base.textContent).toBe('main');
    expect(tip.textContent).toBe(head);
    expect(tip.querySelector('.truncate')).not.toBeNull();
    const arrow = refs.querySelector('svg[aria-label="into"]')!;
    expect(arrow.getAttribute('class')).toContain('size-3.5');
    expect(refs.textContent).not.toContain('←');
  } finally {
    unmount();
  }
});

test('the time property carries the full timestamp in the reader\'s zone', async () => {
  const { formatFullTimestamp } = await import('./review-detail');
  expect(formatFullTimestamp('2026-12-01T08:32:00Z', 'en-GB', 'Asia/Kolkata')).toBe('1 Dec 2026, 14:02 UTC+5:30');
  expect(formatFullTimestamp('not a date')).toBeNull();
  const { host, unmount } = await mount(change('needs_you', 'low'), actions());
  try {
    const time = host.querySelector<HTMLElement>('[data-testid="change-time"]')!;
    expect(time.tagName).toBe('TIME');
    expect(time.getAttribute('datetime')).toBe('2026-11-30T00:00:00Z');
    await act(async () => {
      time.dispatchEvent(new win.FocusEvent('focus', { bubbles: false }) as unknown as Event);
      time.dispatchEvent(new win.FocusEvent('focusin', { bubbles: true }) as unknown as Event);
    });
    const tip = document.body.querySelector('[data-slot="tooltip-content"]');
    expect(tip?.textContent).toBe(formatFullTimestamp('2026-11-30T00:00:00Z') ?? 'invalid');
  } finally {
    unmount();
  }
});

test('previewable outputs are a grid of tiles, capped with "+N more"; a tile and "+N more" open the preview', async () => {
  const { ProjectFilesProvider } = await import('../../files/project/context');
  const paths = [
    'out/a.pdf',
    'out/b.docx',
    'out/c.pptx',
    'out/d.xlsx',
    'out/e.png',
    'out/f.md',
    'out/g.csv',
    'out/h.html',
  ];
  const item = change('needs_you', 'low', {
    whatChanged: [...paths.map((p) => `${p}: Output ${p.slice(4, 5)}`), 'src/build.py: Build script'],
    advanced: {
      headRef: 'h',
      baseRef: 'main',
      headSha: 'b'.repeat(40),
      baseSha: '',
      additions: 0,
      deletions: 0,
      files: [...paths, 'src/build.py'].map((path) => ({ path, status: 'added', additions: 0, deletions: 0 })),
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
  try {
    const grid = host.querySelector('[data-output-tiles]')!;
    const tiles = [...grid.querySelectorAll<HTMLElement>('[data-output-file]')];
    // Six cells: five tiles and "+3 more".
    expect(tiles.map((t) => t.dataset.outputFile)).toEqual(paths.slice(0, 5));
    expect(grid.querySelector('[data-output-more]')?.textContent).toBe('+3 more');
    // Under the frame: the coloured type icon and the file name, nothing else.
    const first = tiles[0];
    expect(first.querySelector('svg[data-file-kind="pdf"]')).not.toBeNull();
    expect(first.textContent).toBe('a.pdf');
    expect(first.getAttribute('title')).toBe('out/a.pdf');
    // Code is not a tile: it stays a compact row.
    expect(grid.querySelector('[data-output-file="src/build.py"]')).toBeNull();
    expect(host.querySelector('li[data-output-file="src/build.py"]')).not.toBeNull();
    // A tile opens the full-screen preview at its file.
    await act(async () => tiles[2].click());
    expect(dialog()!.querySelector('[data-file-position]')?.textContent).toBe('3 of 9');
    expect(dialog()!.querySelector('[data-file-type]')?.textContent).toBe('PPTX');
    await act(async () => {
      window.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }) as unknown as Event);
    });
    expect(dialog()).toBeNull();
    // "+3 more" opens the preview at the first output the grid does not show.
    await act(async () => grid.querySelector<HTMLButtonElement>('[data-output-more]')!.click());
    expect(dialog()!.querySelector('[data-file-position]')?.textContent).toBe('6 of 9');
    expect(dialog()!.querySelector('[data-file-type]')?.textContent).toBe('MD');
  } finally {
    act(() => root.unmount());
  }
});

async function mountWithDiff(item: Change, files: { path: string; status: string }[], patch: string) {
  const { ProjectFilesProvider } = await import('../../files/project/context');
  const { changeRequestKeys } = await import('../../files/project/hooks/use-change-requests');
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, enabled: false } } });
  qc.setQueryData(changeRequestKeys.diff('project-1', 'cr-7'), {
    files: files.map((f) => ({ ...f, additions: 2, deletions: 0 })),
    patch,
    files_changed: files.length,
    additions: 2 * files.length,
    deletions: 0,
    head_sha: 'c'.repeat(40),
  });
  // No observer: the Changes list mounts at once.
  const io = globalThis.IntersectionObserver;
  // @ts-expect-error -- removed for this render only
  delete globalThis.IntersectionObserver;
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
  if (io) globalThis.IntersectionObserver = io;
  return { host, unmount: () => act(() => root.unmount()) };
}

test('Changes lists only text and code, in one bordered list with no chevron; a row folds its diff', async () => {
  const files = [
    { path: 'out/a.pdf', status: 'added' },
    { path: 'out/b.docx', status: 'added' },
    { path: 'out/c.png', status: 'added' },
    { path: 'notes/plan.md', status: 'added' },
    { path: 'src/build.py', status: 'added' },
  ];
  const { host, unmount } = await mountWithDiff(
    change('needs_you', 'low', { whatChanged: files.map((f) => `${f.path}: Output`) }),
    files,
    // No patch text: the open rows say so instead of mounting the diff view.
    '',
  );
  try {
    const section = host.querySelector('[data-pane-part="changes"]')!;
    const rows = [...section.querySelectorAll<HTMLElement>('[data-change-file]')];
    expect(rows.map((r) => r.dataset.changeFile)).toEqual(['notes/plan.md', 'src/build.py']);
    // One rounded bordered container, rows divided inside it.
    const list = rows[0].parentElement!;
    for (const cls of ['rounded-lg', 'border', 'divide-y']) expect(list.className).toContain(cls);
    expect(rows[0].className).not.toContain('border-b');
    // No chevron: the row's only glyphs are none; the whole row folds the diff.
    const toggle = rows[1].querySelector<HTMLElement>('[aria-expanded]')!;
    expect(toggle.querySelector('svg')).toBeNull();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    await act(async () => toggle.click());
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    // The full-screen preview still pages through every output.
    await act(async () => host.querySelector<HTMLButtonElement>('button[data-output-file="out/a.pdf"]')!.click());
    expect(document.body.querySelector('[data-file-position]')?.textContent).toBe('1 of 5');
  } finally {
    unmount();
  }
});

test('a change whose files are all previewed in What changed has no Changes section', async () => {
  const files = [
    { path: 'out/a.pdf', status: 'added' },
    { path: 'out/b.xlsx', status: 'added' },
  ];
  const { host, unmount } = await mountWithDiff(
    change('needs_you', 'low', { whatChanged: files.map((f) => `${f.path}: Output`) }),
    files,
    '',
  );
  try {
    expect(host.querySelector('[data-pane-part="changes"]')).toBeNull();
    expect(host.querySelectorAll('[data-output-tiles] [data-output-file]')).toHaveLength(2);
  } finally {
    unmount();
  }
});

test('the risk guidance is an Alert in the level\'s tone, led by the risk glyph', async () => {
  const tone = { low: 'bg-kortix-blue/15', medium: 'bg-kortix-orange/15', high: 'bg-kortix-red/15' } as const;
  for (const level of ['low', 'medium', 'high'] as const) {
    const { host, unmount } = await mount(
      change('needs_you', level, { riskReasons: level === 'low' ? [] : [{ code: 'runs_code', count: 1, paths: [] }] }),
      actions(),
    );
    try {
      const alert = host.querySelector('[data-testid="risk-summary"]')!;
      expect(alert.getAttribute('data-slot')).toBe('alert');
      expect(alert.className).toContain(tone[level]);
      expect(alert.querySelector('[data-slot="alert-media"] svg')).not.toBeNull();
      expect(alert.querySelector('[data-slot="alert-glyph"]')).toBeNull();
    } finally {
      unmount();
    }
  }
});

test('ref badges are a fill with no ring; tiles are one radius step up with a 20 px type icon', async () => {
  const files = [{ path: 'out/a.pdf', status: 'added' }];
  const { host, unmount } = await mountWithDiff(
    change('needs_you', 'low', { whatChanged: ['out/a.pdf: Output'] }),
    files,
    '',
  );
  try {
    for (const badge of host.querySelectorAll('[data-ref]')) expect(badge.className).toContain('ring-0');
    const tile = host.querySelector('button[data-output-file="out/a.pdf"]')!;
    expect(tile.querySelector('.aspect-4\\/3')?.className).toContain('rounded-lg');
    const icon = [...tile.querySelectorAll('svg[data-file-kind]')].at(-1)!;
    expect(icon.getAttribute('class')).toContain('size-5');
  } finally {
    unmount();
  }
});
