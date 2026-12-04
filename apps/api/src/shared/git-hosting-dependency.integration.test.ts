import { afterEach, expect, test } from 'bun:test';
import { accounts, projectGitConnections } from '@kortix/db';
import { inArray } from 'drizzle-orm';
import { db } from './db';
import { deleteProjectRows, insertProjectRow, projectsView } from '../workspaces/rows';
import { assertGitHostingSourceDeletable } from './git-hosting-dependency';
const accountIds = [crypto.randomUUID(), crypto.randomUUID()];
const projectIds = [crypto.randomUUID(), crypto.randomUUID()];
afterEach(async () => {
  await deleteProjectRows(inArray(projectsView.projectId, projectIds));
  await db.delete(accounts).where(inArray(accounts.accountId, accountIds));
});
test('account erasure excludes its own Git binding but blocks a different account dependency', async () => {
  if (!Bun.env.TEST_DATABASE_URL) throw new Error('TEST_DATABASE_URL is required');
  for (let i = 0; i < 2; i++) {
    await db.insert(accounts).values({ accountId: accountIds[i], name: 'Delegation test' });
    await insertProjectRow({ projectId: projectIds[i], accountId: accountIds[i], name: 'Delegation test', repoUrl: 'https://gitlab.com/example/repo.git', status: 'active' });
  }
  await db.insert(projectGitConnections).values({ projectId: projectIds[0], accountId: accountIds[0], provider: 'gitlab', repoUrl: 'https://gitlab.com/example/repo.git', defaultBranch: 'main', authMethod: 'oauth', metadata: { hosting_account_id: accountIds[0], hosting_project_id: projectIds[0] } });
  await expect(assertGitHostingSourceDeletable({ accountId: accountIds[0] })).resolves.toBeUndefined();
  await db.insert(projectGitConnections).values({ projectId: projectIds[1], accountId: accountIds[1], provider: 'gitlab', repoUrl: 'https://gitlab.com/example/other.git', defaultBranch: 'main', authMethod: 'oauth', metadata: { hosting_account_id: accountIds[0], hosting_project_id: projectIds[0] } });
  await expect(assertGitHostingSourceDeletable({ accountId: accountIds[0] })).rejects.toThrow('Git sign-in');
});
