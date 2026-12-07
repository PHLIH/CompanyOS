/**
 * Review v2 rules with no JSX: which choice merges, which change takes a
 * reply, the refusal text of a risk change, the "merged automatically today"
 * receipt, and how comments on outputs become the reply's anchors.
 */
import { describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { anchorAt, sheetAnchorIn } from '../../files/viewer/comment-anchor';
import { commentAnchors, MAX_COMMENTS, type OutputComment } from './output-comments';
import { MOCK_ITEMS } from './mock-data';
import {
  canReplyOn,
  changeChoices,
  countAutoMergedSince,
  isAutoMerged,
  isMergeChoice,
  mergeNeedsConfirm,
  riskRefusalKey,
} from './review-v2';
import type { ReviewItem } from './types';

type Change = Extract<ReviewItem, { kind: 'change' }>;
const base = MOCK_ITEMS.find((item) => item.id === 'rv-change-1') as Change;
const change = (patch: Partial<Change> = {}, detail: Partial<Change['detail']> = {}): Change =>
  ({ ...base, sessionId: 's-1', status: 'needs_you', ...patch, detail: { ...base.detail, ...detail } }) as Change;

describe('choices', () => {
  test('"Merge", "Merge it" and "merge this change." run the real Merge; other labels do not', () => {
    for (const label of ['Merge', 'Merge it', 'merge this change.', ' Merge now! ']) expect(isMergeChoice(label)).toBe(true);
    for (const label of ['Merge the two sheets', 'Add a Gantt sheet', 'Do not merge']) expect(isMergeChoice(label)).toBe(false);
  });

  test('an open change offers at most three choices; a settled one none', () => {
    const options = [1, 2, 3, 4].map((n) => ({ label: `Option ${n}`, recommended: n === 1 }));
    expect(changeChoices(change({}, { options }))).toHaveLength(3);
    expect(changeChoices(change({ status: 'approved' }, { options }))).toEqual([]);
  });
});

test('only a medium or high risk change asks before it merges', () => {
  expect(mergeNeedsConfirm(change({ risk: 'medium' }))).toBe(true);
  expect(mergeNeedsConfirm(change({ risk: 'high' }))).toBe(true);
  expect(mergeNeedsConfirm(change({ risk: 'low' }))).toBe(false);
  expect(mergeNeedsConfirm(change({ risk: 'none' }))).toBe(false);
});

test('a reply needs an origin session and a change that is still in review', () => {
  expect(canReplyOn(change())).toBe(true);
  expect(canReplyOn(change({ sessionId: undefined }))).toBe(false);
  expect(canReplyOn(change({ status: 'dismissed' }))).toBe(false);
});

test('each refusal reason of a risk change has its own sentence', () => {
  expect(riskRefusalKey('not_content')).toBe('riskRefused.notContent');
  expect(riskRefusalKey('high_reason')).toBe('riskRefused.highReason');
  expect(riskRefusalKey('not_rated')).toBe('riskRefused.notRated');
  expect(riskRefusalKey(undefined)).toBe('riskRefused.generic');
});

describe('the "merged automatically today" receipt', () => {
  const now = Date.parse('2026-12-07T12:00:00.000Z');
  const day = 24 * 60 * 60 * 1000;
  const row = (acted_at: string | null, status: string, merged_automatically?: boolean) => ({
    acted_at,
    status,
    detail: merged_automatically === undefined ? {} : { merged_automatically },
  });

  test('counts auto-merged changes of the last 24 hours only', () => {
    const rows = [
      row('2026-12-07T11:00:00.000Z', 'approved', true),
      row('2026-12-06T13:00:00.000Z', 'approved', true),
      row('2026-12-06T11:00:00.000Z', 'approved', true), // 25 h ago
      row('2026-12-07T11:30:00.000Z', 'approved'), // a person merged it
      row('2026-12-07T11:45:00.000Z', 'dismissed', true),
      row(null, 'approved', true),
    ];
    expect(countAutoMergedSince(rows, now - day)).toBe(2);
    expect(countAutoMergedSince([], now - day)).toBe(0);
  });

  test('"See them" keeps the merged changes auto-merge merged', () => {
    expect(isAutoMerged(change({ status: 'approved' }, { mergedAutomatically: true }))).toBe(true);
    expect(isAutoMerged(change({ status: 'approved' }, {}))).toBe(false);
  });
});

describe('comments on outputs become the reply anchors', () => {
  const comment = (id: string, path: string, anchor: OutputComment['anchor'], note: string): OutputComment => ({
    id,
    path,
    anchor,
    note,
    pin: null,
  });

  test('two notes on a sheet cell and a page are one Ask for changes with two anchors', () => {
    const anchors = commentAnchors([
      comment('c1', 'people/tasks.xlsx', { sheet: 'Week 1', cell: 'E5' }, '  Should the buddy own this?  '),
      comment('c2', 'people/plan.docx', { page: 2 }, 'Add a row for the check-in'),
      comment('c3', 'people/plan.docx', { page: 3 }, '   '),
    ]);
    expect(anchors).toEqual([
      { path: 'people/tasks.xlsx', sheet: 'Week 1', cell: 'E5', note: 'Should the buddy own this?' },
      { path: 'people/plan.docx', page: 2, note: 'Add a row for the check-in' },
    ]);
  });

  test('a reply carries at most 20 anchors and 500 characters a note', () => {
    const many = Array.from({ length: 25 }, (_, i) => comment(`c${i}`, 'a.md', { line: i + 1 }, 'x'.repeat(600)));
    const anchors = commentAnchors(many);
    expect(anchors).toHaveLength(MAX_COMMENTS);
    expect(anchors[0].note).toHaveLength(500);
  });

  test('a click is read as a page, a slide, a line or a sheet cell', () => {
    const win = new Window();
    const doc = win.document;
    doc.body.innerHTML = `
      <div data-pdf-viewer-page="4"><span id="pdf">x</span></div>
      <div data-docx-page-wrapper="true" data-index="1"><span id="docx">x</span></div>
      <section aria-roledescription="slide" aria-label="Slide 3"><span id="slide">x</span></section>
      <div id="grid"><div data-xlsx-active-sheet="Q1" data-xlsx-active-cell="B4"></div></div>
      <p id="none">x</p>`;
    const at = (id: string) => anchorAt(doc.getElementById(id) as unknown as Element, 0);
    expect(at('pdf')).toEqual({ page: 4 });
    expect(at('docx')).toEqual({ page: 2 });
    expect(at('slide')).toEqual({ slide: 3 });
    expect(at('none')).toEqual({});
    expect(sheetAnchorIn(doc.getElementById('grid') as unknown as Element)).toEqual({ sheet: 'Q1', cell: 'B4' });
  });
});
