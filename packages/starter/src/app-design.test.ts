import { expect, test } from 'bun:test';
import { getManagedSkillFiles, getStarterFiles, STARTER_TEMPLATE_IDS } from './index';

test('app builders receive the design requirement and its managed skill', () => {
  const files = getManagedSkillFiles();
  const apps = files.find((file) => file.path === 'skills/kortix-apps/SKILL.md');
  expect(apps?.content).toContain('including delegated app builders');
  expect(apps?.content).toContain('internal app');
  const design = files.find((file) => file.path === 'skills/kortix-design/SKILL.md');
  expect(design?.content).toContain("The user's style comes first.");
  expect(design?.content).toContain('`kortix-ui` and use its tokens');
  for (const template of STARTER_TEMPLATE_IDS) {
    const worker = getStarterFiles({ projectName: 'Synthetic', template })
      .find((file) => file.path === 'agents/worker.md');
    expect(worker?.content).toContain('kortix-design');
    expect(worker?.content).toContain('delegat');
  }
});

// KRTX-5325: a one-page explainer ran repeated browser QA loops (website-building's
// Build → QA → Fix → Repeat, kortix-design's "screenshot again until every check passes").
test('a single artifact page gets one look and one fix pass, never a QA loop', () => {
  const design = getManagedSkillFiles().find((file) => file.path === 'skills/kortix-design/SKILL.md')?.content ?? '';
  expect(design).toContain('Fix what fails in one pass, then screenshot once more');
  expect(design).toContain('Stop there: further polish is for the user to ask for.');
  expect(design).toContain('follows\nthe artifact\'s "Check once" rule (`kortix-artifacts`)');
  expect(design).not.toContain('You are done when the new\n   screenshots pass every check.');
  const website = getStarterFiles({ projectName: 'Synthetic', template: 'general-knowledge-worker' })
    .find((file) => file.path === 'skills/website-building/SKILL.md')?.content ?? '';
  expect(website).toMatch(/^description: ".*Not for a single HTML page shared as an artifact.*kortix-artifacts\."$/m);
  expect(website).toContain('**One page shared as an artifact is not a website project.**');
});
