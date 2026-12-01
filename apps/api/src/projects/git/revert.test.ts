// Undo merge (review system C2) against a real upstream: one inverse commit on
// the base, pushed without force, for both merge shapes.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mergeBranches, NothingToMergeError } from './merge';
import { chmod, writeFile } from 'node:fs/promises';
import {
  commitOnBase,
  firstParentOf,
  mergeRangeIsAttributable,
  NothingToRevertError,
  rangeChangesManifest,
  RevertConflictError,
  revertRange,
} from './revert';
import { createPartialStoreFixture, type PartialStoreFixture } from './__tests__/partial-store-fixture';

const exec = promisify(execFile);

let fx: PartialStoreFixture | null = null;
afterEach(async () => {
  await fx?.cleanup();
  fx = null;
});

const NOTES = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';

async function upstream(fixture: PartialStoreFixture, ...args: string[]): Promise<string> {
  const { stdout } = await exec('git', ['--git-dir', fixture.upstream, ...args]);
  return stdout.trim();
}

/** The fixture's seed clone pushes `main` from its own copy: bring it up to the server-side merges first. */
async function syncSeedMain(fixture: PartialStoreFixture): Promise<void> {
  const seed = `${fixture.root}/seed`;
  await exec('git', ['fetch', '--quiet', 'origin'], { cwd: seed });
  await exec('git', ['checkout', '--quiet', 'main'], { cwd: seed });
  await exec('git', ['reset', '--quiet', '--hard', 'origin/main'], { cwd: seed });
}

const showFile = (fixture: PartialStoreFixture, path: string) =>
  upstream(fixture, 'show', `main:${path}`).catch(() => null);

describe('undo a merged change', () => {
  test('a fast-forward merge is undone by one commit, and merged again by undoing that commit', async () => {
    fx = await createPartialStoreFixture({ 'kortix.yaml': 'name: lab\n', 'notes.md': NOTES });
    await fx.push({ 'glossary.md': 'term: meaning\n' }, 'add glossary', 'feature');
    const merge = await mergeBranches(fx.project, 'main', 'feature');
    expect(merge.fast_forward).toBe(true);
    expect(await showFile(fx, 'glossary.md')).toBe('term: meaning');

    const undo = await revertRange(fx.project, 'main', { from: merge.base_sha_before, to: merge.merge_commit_sha }, { message: 'Undo' });
    expect(await upstream(fx, 'rev-parse', 'main')).toBe(undo.commit_sha);
    expect(await upstream(fx, 'rev-parse', `${undo.commit_sha}^`)).toBe(merge.merge_commit_sha);
    expect(await showFile(fx, 'glossary.md')).toBeNull();
    expect(await showFile(fx, 'notes.md')).toBe(NOTES.trim());

    const parent = await firstParentOf(fx.project, undo.commit_sha);
    expect(parent).toBe(merge.merge_commit_sha);
    const again = await revertRange(fx.project, 'main', { from: parent!, to: undo.commit_sha }, { message: 'Merge again' });
    expect(await upstream(fx, 'rev-parse', 'main')).toBe(again.commit_sha);
    expect(await showFile(fx, 'glossary.md')).toBe('term: meaning');
  });

  test('a merge commit is undone on a base that moved since, and the later work stays', async () => {
    fx = await createPartialStoreFixture({ 'kortix.yaml': 'name: lab\n', 'notes.md': NOTES });
    await fx.push({ 'policy.md': 'expenses: receipts\n' }, 'expense policy', 'feature');
    await fx.push({ 'notes.md': NOTES.replace('line 19\n', 'line 19 from main\n') }, 'main edit', 'main');
    const merge = await mergeBranches(fx.project, 'main', 'feature');
    expect(merge.fast_forward).toBe(false);
    await syncSeedMain(fx);
    await fx.push({ 'later.md': 'later work\n' }, 'later work', 'main');

    await revertRange(fx.project, 'main', { from: merge.base_sha_before, to: merge.merge_commit_sha }, { message: 'Undo' });
    expect(await showFile(fx, 'policy.md')).toBeNull();
    expect(await showFile(fx, 'later.md')).toBe('later work');
    expect(await showFile(fx, 'notes.md')).toContain('line 19 from main');
  });

  test('later work on the same lines is a conflict that names the file, and nothing moves', async () => {
    fx = await createPartialStoreFixture({ 'kortix.yaml': 'name: lab\n', 'notes.md': NOTES });
    await fx.push({ 'notes.md': NOTES.replace('line 2\n', 'line 2 from feature\n') }, 'feature edit', 'feature');
    const merge = await mergeBranches(fx.project, 'main', 'feature');
    await syncSeedMain(fx);
    await fx.push({ 'notes.md': NOTES.replace('line 2\n', 'line 2 from feature, rewritten later\n') }, 'later edit', 'main');
    const tip = await upstream(fx, 'rev-parse', 'main');

    const refused = await revertRange(fx.project, 'main', { from: merge.base_sha_before, to: merge.merge_commit_sha }, { message: 'Undo' }).catch(
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(RevertConflictError);
    expect((refused as RevertConflictError).conflicts).toEqual(['notes.md']);
    expect(await upstream(fx, 'rev-parse', 'main')).toBe(tip);
  });

  test('undoing the same range twice refuses an empty commit', async () => {
    fx = await createPartialStoreFixture({ 'kortix.yaml': 'name: lab\n', 'notes.md': NOTES });
    await fx.push({ 'glossary.md': 'term\n' }, 'add glossary', 'feature');
    const merge = await mergeBranches(fx.project, 'main', 'feature');
    const range = { from: merge.base_sha_before, to: merge.merge_commit_sha };
    await revertRange(fx.project, 'main', range, { message: 'Undo' });
    await expect(revertRange(fx.project, 'main', range, { message: 'Undo' })).rejects.toBeInstanceOf(NothingToRevertError);
  });

  test('only the request whose merge it was owns the range; a carried one does not', async () => {
    fx = await createPartialStoreFixture({ 'kortix.yaml': 'name: lab\n', 'notes.md': NOTES });
    const lowerHead = await fx.push({ 'a.md': 'a\n' }, 'lower', 'stack');
    const upperHead = await fx.push({ 'b.md': 'b\n' }, 'upper', 'stack');
    const merge = await mergeBranches(fx.project, 'main', 'stack');
    expect(merge.merge_commit_sha).toBe(upperHead);
    const shas = { baseSha: merge.base_sha_before, mergeSha: merge.merge_commit_sha };
    expect(await mergeRangeIsAttributable(fx.project, { ...shas, headSha: upperHead })).toBe(true);
    expect(await mergeRangeIsAttributable(fx.project, { ...shas, headSha: lowerHead })).toBe(false);
  });

  test('a merge-commit range is attributable only to its second parent', async () => {
    fx = await createPartialStoreFixture({ 'kortix.yaml': 'name: lab\n', 'notes.md': NOTES });
    const head = await fx.push({ 'c.md': 'c\n' }, 'feature', 'feature');
    await fx.push({ 'd.md': 'd\n' }, 'main moves', 'main');
    const merge = await mergeBranches(fx.project, 'main', 'feature');
    const shas = { baseSha: merge.base_sha_before, mergeSha: merge.merge_commit_sha };
    expect(await mergeRangeIsAttributable(fx.project, { ...shas, headSha: head })).toBe(true);
    expect(await mergeRangeIsAttributable(fx.project, { ...shas, headSha: merge.base_sha_before })).toBe(false);
  });

  test('a range that edits kortix.yaml is reported as a manifest change', async () => {
    fx = await createPartialStoreFixture({ 'kortix.yaml': 'name: lab\n', 'notes.md': NOTES });
    await fx.push({ 'kortix.yaml': 'name: lab\ndefault_agent: helper\n' }, 'pick agent', 'feature');
    const merge = await mergeBranches(fx.project, 'main', 'feature');
    expect(await rangeChangesManifest(fx.project, merge.base_sha_before, merge.merge_commit_sha)).toBe(true);
    await fx.push({ 'notes.md': 'other\n' }, 'notes', 'docs');
    const docs = await mergeBranches(fx.project, 'main', 'docs');
    expect(await rangeChangesManifest(fx.project, docs.base_sha_before, docs.merge_commit_sha)).toBe(false);
  });
});

describe('merging nothing', () => {
  test('a head already in the base is refused with CR_NOTHING_TO_MERGE and no commit', async () => {
    fx = await createPartialStoreFixture({ 'kortix.yaml': 'name: lab\n', 'notes.md': NOTES });
    await fx.push({ 'e.md': 'e\n' }, 'feature', 'feature');
    await mergeBranches(fx.project, 'main', 'feature');
    await syncSeedMain(fx);
    await fx.push({ 'f.md': 'f\n' }, 'main moves', 'main');
    const tip = await upstream(fx, 'rev-parse', 'main');
    const refused = await mergeBranches(fx.project, 'main', 'feature').catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(NothingToMergeError);
    expect((refused as NothingToMergeError).code).toBe('CR_NOTHING_TO_MERGE');
    expect(await upstream(fx, 'rev-parse', 'main')).toBe(tip);
  });
});

/**
 * The host applies the push, then the client sees a failure (a reset after
 * the ref moved). The hook moves the ref itself, then exits 1.
 */
async function hostAppliesThenFails(fixture: PartialStoreFixture, apply: boolean): Promise<void> {
  const hook = [
    '#!/bin/sh',
    ...(apply
      ? [
          'while read old new ref; do',
          '  cp -R "$GIT_QUARANTINE_PATH"/. "$GIT_DIR/objects/"',
          '  env -u GIT_QUARANTINE_PATH -u GIT_OBJECT_DIRECTORY -u GIT_ALTERNATE_OBJECT_DIRECTORIES git --git-dir="$GIT_DIR" update-ref "$ref" "$new" "$old"',
          'done',
        ]
      : []),
    'echo "simulated connection reset" >&2',
    'exit 1',
    '',
  ].join('\n');
  const path = `${fixture.upstream}/hooks/pre-receive`;
  await writeFile(path, hook);
  await chmod(path, 0o755);
}

describe('an answer lost after the host moved the base', () => {
  test('an undo the host applied counts as done, and its commit is found on the base', async () => {
    fx = await createPartialStoreFixture({ 'kortix.yaml': 'name: lab\n', 'notes.md': NOTES });
    await fx.push({ 'glossary.md': 'term\n' }, 'add glossary', 'feature');
    const merge = await mergeBranches(fx.project, 'main', 'feature');
    await hostAppliesThenFails(fx, true);
    const named: string[] = [];
    const undo = await revertRange(
      fx.project,
      'main',
      { from: merge.base_sha_before, to: merge.merge_commit_sha },
      { message: 'Undo', onCommit: async (sha) => void named.push(sha) },
    );
    expect(named).toEqual([undo.commit_sha]);
    expect(await upstream(fx, 'rev-parse', 'main')).toBe(undo.commit_sha);
    expect(await showFile(fx, 'glossary.md')).toBeNull();
    expect(await commitOnBase(fx.project, 'main', undo.commit_sha)).toBe(true);
  });

  test('a push the host refused still fails, and the named commit is not on the base', async () => {
    fx = await createPartialStoreFixture({ 'kortix.yaml': 'name: lab\n', 'notes.md': NOTES });
    await fx.push({ 'glossary.md': 'term\n' }, 'add glossary', 'feature');
    const merge = await mergeBranches(fx.project, 'main', 'feature');
    await hostAppliesThenFails(fx, false);
    const named: string[] = [];
    const refused = await revertRange(
      fx.project,
      'main',
      { from: merge.base_sha_before, to: merge.merge_commit_sha },
      { message: 'Undo', onCommit: async (sha) => void named.push(sha) },
    ).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(Error);
    expect(await upstream(fx, 'rev-parse', 'main')).toBe(merge.merge_commit_sha);
    expect(named).toHaveLength(1);
    expect(await commitOnBase(fx.project, 'main', named[0])).toBe(false);
  });
});
