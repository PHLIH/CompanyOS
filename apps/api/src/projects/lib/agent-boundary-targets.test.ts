/**
 * Whose config a skill change touches: every agent that holds the skill. The
 * agent boundary refuses a change that reaches another agent.
 */
import { describe, expect, test } from 'bun:test';
import { AGENT_BOUNDARY_OPERATIONS, holdsSkill, skillOfFolder } from './agent-boundary-targets';

describe('holdsSkill', () => {
  test('`*` and `all` hold every skill, a new one included', () => {
    expect(holdsSkill('*', 'report')).toBe(true);
    expect(holdsSkill('all', 'report')).toBe(true);
    expect(holdsSkill(['*'], 'report')).toBe(true);
  });

  test('a list holds the skills it names', () => {
    expect(holdsSkill(['report', 'deploy'], 'report')).toBe(true);
    expect(holdsSkill(['deploy'], 'report')).toBe(false);
  });

  test('`{ exclude }` holds every skill it does not exclude', () => {
    expect(holdsSkill({ exclude: ['deploy'] }, 'report')).toBe(true);
    expect(holdsSkill({ exclude: ['report'] }, 'report')).toBe(false);
  });

  test('an absent grant or `none` holds no skill', () => {
    expect(holdsSkill(undefined, 'report')).toBe(false);
    expect(holdsSkill('none', 'report')).toBe(false);
  });
});

test('a skill folder names its skill by its last segment', () => {
  expect(skillOfFolder('.agents/skills/report')).toBe('report');
  expect(skillOfFolder('skills/report/')).toBe('report');
  expect(skillOfFolder(undefined)).toBe('');
});

test('skill writes and file commits are agent-config writes', () => {
  for (const id of ['skills.create', 'skills.remove', 'files.content.set', 'agents.config.set', 'agents.scope.set']) {
    expect(AGENT_BOUNDARY_OPERATIONS.has(id)).toBe(true);
  }
});
