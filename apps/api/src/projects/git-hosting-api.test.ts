import { expect, mock, test } from 'bun:test';
let responseBody: Record<string, unknown> = {};
let requests: string[] = [];
mock.module('../shared/ssrf-guard', () => ({ safeEgressFetch: async (url: string) => {
  requests.push(url);
  if (url.includes('page=2')) return Response.json({ values: [] });
  return Response.json(url.includes('/user/permissions/') && !url.includes('pagelen=100') ? { values: [{ permission: 'write', repository: { full_name: 'example/repo' } }] } : responseBody);
} }));
const { gitHostingRepository, gitHostingRepositories } = await import('./git-hosting');
test('GitLab exact lookup encodes nested namespace and requires developer permission', async () => {
  responseBody = { id: 1, name: 'repo', path_with_namespace: 'example/nested/repo', http_url_to_repo: 'https://gitlab.com/example/nested/repo.git', permissions: { group_access: { access_level: 30 } } };
  const row = await gitHostingRepository('gitlab', 'synthetic', 'https://gitlab.com/example/nested/repo.git');
  expect(row.writable).toBe(true);
  expect(requests.at(-1)).toBe('https://gitlab.com/api/v4/projects/example%2Fnested%2Frepo');
  responseBody = { ...responseBody, permissions: {} };
  expect((await gitHostingRepository('gitlab', 'synthetic', 'https://gitlab.com/example/nested/repo.git')).writable).toBe(false);
});
test('Bitbucket HTTPS clone strips nonsecret provider username and verifies exact write grant', async () => {
  responseBody = { uuid: 'synthetic', name: 'repo', full_name: 'example/repo', links: { clone: [{ name: 'https', href: 'https://example-user@bitbucket.org/example/repo.git' }] } };
  const row = await gitHostingRepository('bitbucket', 'synthetic', 'https://bitbucket.org/example/repo.git');
  expect(row.writable).toBe(true);
  expect(row.clone_url).toBe('https://bitbucket.org/example/repo.git');
  expect(requests.at(-2)).toBe('https://api.bitbucket.org/2.0/repositories/example/repo');
});
test('repository creation validates namespace and names before sending credentials', async () => {
  const before = requests.length;
  await expect(gitHostingRepositories('gitlab', 'synthetic', { create: { name: '../unsafe' } })).rejects.toThrow();
  await expect(gitHostingRepositories('bitbucket', 'synthetic', { create: { name: 'repo' } })).rejects.toThrow();
  expect(requests.length).toBe(before);
});

test('Bitbucket picker paginates supported permissions collection and normalizes repositories', async () => {
  requests = [];
  responseBody = { next: 'https://api.bitbucket.org/2.0/user/permissions/repositories?pagelen=100&page=2', values: [{ permission: 'write', repository: { uuid: 'repo-id', name: 'repo', full_name: 'example/repo', is_private: true, links: { clone: [{ name: 'https', href: 'https://bitbucket.org/example/repo.git' }] } } }] };
  const result = await gitHostingRepositories('bitbucket', 'synthetic');
  expect(requests).toEqual(['https://api.bitbucket.org/2.0/user/permissions/repositories?pagelen=100', 'https://api.bitbucket.org/2.0/user/permissions/repositories?pagelen=100&page=2']);
  expect(result.repositories).toEqual([{ id: 'repo-id', name: 'repo', full_name: 'example/repo', clone_url: 'https://bitbucket.org/example/repo.git', default_branch: 'main', private: true }]);
});
