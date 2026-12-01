import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import { ReviewAutomationSettingsView, reviewAutomationLines, type ReviewAutomationCopy } from './review-automation-settings';

const COPY: ReviewAutomationCopy = {
  title: 'Review',
  label: 'Merge low-risk changes automatically',
  grace: (minutes) => `A low-risk change merges ${minutes} minutes after it opens or changes.`,
  ruleSetBy: (name) => `Rule set by ${name}`,
  stopped: 'Turned off: the person who set the rule can no longer merge.',
  noPermission: 'Only people who can merge changes can turn this on or off.',
};

const OFF = { auto_merge: 'off' as const, auto_merge_grace_minutes: 60, enabled_by_name: null, auto_merge_stopped: null };
const ON = { ...OFF, auto_merge: 'low_risk' as const, enabled_by_name: 'Ada' };

describe('reviewAutomationLines', () => {
  test('off: the grace line only', () => {
    expect(reviewAutomationLines(OFF, true, COPY)).toEqual(['A low-risk change merges 60 minutes after it opens or changes.']);
  });

  test('on: the grace line and who set the rule', () => {
    expect(reviewAutomationLines(ON, true, COPY)).toEqual([
      'A low-risk change merges 60 minutes after it opens or changes.',
      'Rule set by Ada',
    ]);
  });

  test('stopped by Kortix: says why; a reader who cannot merge is told so', () => {
    const stopped = { ...OFF, auto_merge_stopped: { reason: 'owner_cannot_merge', at: '2026-12-01T10:00:00.000Z' } };
    expect(reviewAutomationLines(stopped, false, COPY)).toEqual([
      'A low-risk change merges 60 minutes after it opens or changes.',
      COPY.stopped,
      COPY.noPermission,
    ]);
  });
});

describe('ReviewAutomationSettingsView', () => {
  test('one switch named by the row label, checked while the rule is on', () => {
    const html = renderToStaticMarkup(<ReviewAutomationSettingsView policy={ON} canManage pending={false} onToggle={() => {}} copy={COPY} />);
    expect(html).toContain('Merge low-risk changes automatically');
    expect(html).toContain('Rule set by Ada');
    expect(html).toContain('aria-labelledby="review-auto-merge-label"');
    expect(html).toContain('aria-checked="true"');
    expect(html).not.toContain('disabled=""');
  });

  test('a reader without the merge permission sees the switch disabled', () => {
    const html = renderToStaticMarkup(<ReviewAutomationSettingsView policy={OFF} canManage={false} pending={false} onToggle={() => {}} copy={COPY} />);
    expect(html).toContain('aria-checked="false"');
    expect(html).toContain('disabled=""');
  });
});
