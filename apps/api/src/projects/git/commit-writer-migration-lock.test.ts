/**
 * KRTX-5409: a host-driven push checks the Git migration lock, then pushes
 * after releasing it, so a slow push never pins a database connection. The
 * lock itself is exercised against PostgreSQL in git-migration-lock.integration.test.ts.
 */
import { expect, mock, test } from 'bun:test';

const REPO = 'https://github.com/synthetic/workspace.git';
let currentRepoUrl = REPO;
let lockHeld = false;
const pushes: boolean[] = [];

mock.module('../lib/git-migration-lock', () => ({
  withProjectGitWrite: async (_projectId: string, action: () => Promise<unknown>) => {
    lockHeld = true;
    try { return await action(); } finally { lockHeld = false; }
  },
  GitMigrationBusyError: class GitMigrationBusyError extends Error {},
}));
const realDb = await import('../../shared/db');
mock.module('../../shared/db', () => ({ ...realDb, hasDatabase: true, db: {
  select: () => ({ from: () => ({ where: async () => [{ repoUrl: currentRepoUrl, metadata: {} }] }) }),
} }));
const realGit = await import('../lib/git');
mock.module('../lib/git', () => ({ ...realGit, resolveProjectUpstream: async () => ({ url: currentRepoUrl, headers: {} }) }));
const realMirror = await import('./mirror');
let cutoverDuringPush = false;
mock.module('./mirror', () => ({ ...realMirror, runGit: async () => {
  pushes.push(lockHeld);
  if (cutoverDuringPush) currentRepoUrl = 'https://gitlab.com/synthetic/destination.git';
  return '';
} }));

const { authGitPush } = await import('./commit-writer');
const project = { projectId: 'synthetic-project', repoUrl: REPO, defaultBranch: 'main', manifestPath: 'kortix.yaml' };

test('the push runs after the migration lock is released', async () => {
  pushes.length = 0;
  currentRepoUrl = REPO;
  await authGitPush(project, '/tmp', ['push', 'origin', 'HEAD:refs/heads/main']);
  expect(pushes).toEqual([false]);
});

test('a cutover that commits while the push runs fails the write', async () => {
  pushes.length = 0;
  currentRepoUrl = REPO;
  cutoverDuringPush = true;
  try {
    await expect(authGitPush(project, '/tmp', ['push'])).rejects.toThrow('Project repository changed');
    expect(pushes).toEqual([false]);
  } finally { cutoverDuringPush = false; }
});

test('a repository moved by a migration refuses the push before it runs', async () => {
  pushes.length = 0;
  currentRepoUrl = 'https://gitlab.com/synthetic/destination.git';
  await expect(authGitPush(project, '/tmp', ['push'])).rejects.toThrow('Project repository changed');
  expect(pushes).toEqual([]);
});
