import { test, expect } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalMigrationUrl, copyMigrationRefs } from './git-migration-copy';

test('canonical provider URLs reject credential, SSRF and cross-provider destinations', () => {
  expect(canonicalMigrationUrl('gitlab', 'https://gitlab.com/group/sub/repo')).toBe('https://gitlab.com/group/sub/repo.git');
  for (const url of ['http://github.com/a/b', 'https://localhost/a/b', 'https://secret@github.com/a/b',
    'https://github.com:8443/a/b', 'https://gitlab.com/a/b', 'https://github.com/a/b?token=secret']) {
    expect(() => canonicalMigrationUrl('github', url)).toThrow();
  }
});

test('real Git copies branches, annotated tags and custom refs; retry is safe and conflicts do not overwrite', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'git-migration-test-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    git('init', '-b', 'trunk', 'work');
    git('-C', 'work', 'config', 'user.name', 'Test');
    git('-C', 'work', 'config', 'user.email', 'test@example.com');
    await writeFile(join(dir, 'work', 'kortix.yaml'), 'name: test\n');
    git('-C', 'work', 'add', '.'); git('-C', 'work', 'commit', '-m', 'root');
    git('-C', 'work', 'branch', 'feature'); git('-C', 'work', 'tag', '-a', 'v1', '-m', 'release');
    git('-C', 'work', 'update-ref', 'refs/kortix/snapshot', 'HEAD');
    git('clone', '--mirror', 'work', 'source.git'); git('init', '--bare', 'target.git');
    const source = { url: join(dir, 'source.git'), headers: {} };
    const target = { url: join(dir, 'target.git'), headers: {} };
    // A previous attempt can stop after creating only some refs.
    git('--git-dir=source.git', 'push', target.url, 'refs/heads/trunk:refs/heads/trunk');
    expect(await copyMigrationRefs(source, target)).toBe(4);
    expect(git('ls-remote', '--refs', target.url)).toBe(git('ls-remote', '--refs', source.url));
    expect(await copyMigrationRefs(source, target)).toBe(4);
    git('--git-dir=target.git', 'update-ref', 'refs/heads/unrelated', 'refs/heads/trunk');
    const before = git('ls-remote', '--refs', target.url);
    await expect(copyMigrationRefs(source, target)).rejects.toThrow('unrelated refs');
    expect(git('ls-remote', '--refs', target.url)).toBe(before);
    expect(git('ls-remote', '--refs', source.url)).toContain('refs/tags/v1');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('Git failures never expose credentials in error messages', async () => {
  await expect(copyMigrationRefs({ url: '/does-not-exist/secret-token', headers: { Authorization: 'secret-token' } },
    { url: '/also-missing', headers: {} })).rejects.toThrow('Git migration transfer failed; verify repository access and retry');
});
