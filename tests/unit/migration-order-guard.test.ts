import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT } from '../src/fixtures/repo';

// On 2026-10-07 a migration older than dev's newest merged, and every Deploy Dev
// stopped at migrate (checkOrder). pre-push runs scripts/check-migration-order.sh,
// which refuses a branch whose new migration sorts at or before origin/dev's newest.

const SCRIPT = join(REPO_ROOT, 'scripts', 'check-migration-order.sh');
const DIR = 'packages/db/migrations';

function repo(devRef = 'refs/remotes/origin/dev') {
  const dir = mkdtempSync(join(tmpdir(), 'migration-order-'));
  const git = (...args: string[]) =>
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, encoding: 'utf8' });
  const add = (name: string) => {
    mkdirSync(dirname(join(dir, DIR, name)), { recursive: true });
    writeFileSync(join(dir, DIR, name), 'select 1;\n');
    git('add', '-A');
    git('commit', '-q', '-m', name);
    return git('rev-parse', 'HEAD').stdout.trim();
  };
  git('init', '-q', '-b', 'dev');
  add('20261007073001000_newest_on_dev.sql');
  if (devRef) git('update-ref', devRef, 'HEAD');
  git('switch', '-q', '-c', 'feature');
  const push = (sha: string, ref = 'refs/heads/feature', now?: string, shell = 'sh') =>
    spawnSync(shell, [SCRIPT], {
      cwd: dir,
      encoding: 'utf8',
      input: `${ref} ${sha} ${ref} ${'0'.repeat(40)}\n`,
      env: now ? { ...process.env, MIGRATION_ORDER_NOW: now } : process.env,
    });
  return { add, push, git, dir };
}

// 2026-12-04 #13708 merged migrations stamped in local time (UTC+05:30), ~5 h
// ahead of the merge. The guard refuses a new migration >10 min ahead of UTC.
const NOW = String(Date.UTC(2026, 11, 4, 14, 0, 0) / 1000);

describe('migration-order guard', () => {
  it('allows a new migration that sorts after origin/dev', () => {
    const { add, push } = repo();
    expect(push(add('20261007134337000_new.sql')).status).toBe(0);
  });

  it('refuses a new migration that sorts before origin/dev', () => {
    const { add, push } = repo();
    const r = push(add('20261006182246238_old.sql'));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`${DIR}/20261006182246238_old.sql`);
  });

  it('refuses an older concurrent migration too', () => {
    const { add, push } = repo();
    expect(push(add('20261006182246238_idx.concurrent.ts')).status).toBe(1);
  });

  it('reads upstream/dev in a fork checkout whose origin has no dev', () => {
    const { add, push } = repo('refs/remotes/upstream/dev');
    const r = push(add('20261006182246238_old.sql'));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`${DIR}/20261006182246238_old.sql`);
  });

  it('compares against the newer of a stale origin/dev and upstream/dev', () => {
    const { add, push, git } = repo();
    const fork = git('rev-parse', 'HEAD').stdout.trim();
    git('switch', '-q', 'dev');
    git('update-ref', 'refs/remotes/upstream/dev', add('20261007140000000_newer_on_upstream.sql'));
    git('update-ref', 'refs/remotes/origin/dev', fork);
    git('switch', '-q', 'feature');
    git('merge', '-q', 'dev');
    expect(push(add('20261007100000000_between.sql')).status).toBe(1);
  });

  it('warns and allows the push when no dev ref exists', () => {
    const { add, push } = repo('');
    const r = push(add('20261006182246238_old.sql'));
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('check skipped');
  });

  it('allows a stage-fix branch that carries a migration origin/dev already has', () => {
    // A release fix lands on dev first, then is cherry-picked onto staging.
    const { add, push, git } = repo();
    const staging = git('rev-parse', 'HEAD').stdout.trim();
    git('switch', '-q', 'dev');
    git('update-ref', 'refs/remotes/origin/dev', add('20261007140000000_fix.sql'));
    git('switch', '-q', '-c', 'stage-fix', staging);
    expect(push(add('20261007140000000_fix.sql'), 'refs/heads/stage-fix/x').status).toBe(0);
    expect(push(add('20261007100000000_not_on_dev.sql'), 'refs/heads/stage-fix/x').status).toBe(1);
  });

  it('allows a branch with no new migration', () => {
    expect(repo().push('HEAD').status).toBe(0);
  });

  it('--head checks a commit at merge time, after dev got a newer migration than the last push saw', () => {
    // The gap the pre-push hook cannot see: the branch pushed while it sorted
    // last, then dev moved, then `gh pr merge` ran no hook.
    const { add, push, git } = repo();
    const head = add('20261007100000000_branch.sql');
    expect(push(head).status).toBe(0);
    git('switch', '-q', 'dev');
    git('update-ref', 'refs/remotes/origin/dev', add('20261007140000000_newer_on_dev.sql'));
    const check = (rev: string) =>
      spawnSync('sh', [SCRIPT, '--head', rev], {
        cwd: git('rev-parse', '--show-toplevel').stdout.trim(),
        encoding: 'utf8',
        env: { ...process.env, MIGRATION_ORDER_NO_FETCH: '1' },
      });
    const r = check(head);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`${DIR}/20261007100000000_branch.sql`);
    expect(check('dev').status).toBe(0);
  });

  it('--head and --pr need a value', () => {
    const { git } = repo();
    const dir = git('rev-parse', '--show-toplevel').stdout.trim();
    for (const flag of ['--head', '--pr']) {
      expect(spawnSync('sh', [SCRIPT, flag], { cwd: dir, encoding: 'utf8' }).status).toBe(2);
    }
  });

  describe('timestamp ahead of UTC', () => {
    it('refuses a new migration dated 11 minutes ahead and names how far', () => {
      const { add, push } = repo();
      const r = push(add('20261204141100000_ahead.sql'), undefined, NOW);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(`${DIR}/20261204141100000_ahead.sql (0 h 11 min ahead)`);
      expect(r.stderr).toContain('date -u');
    });

    it('allows a new migration dated 9 minutes ahead', () => {
      const { add, push } = repo();
      expect(push(add('20261204140900000_ok.sql'), undefined, NOW).status).toBe(0);
    });

    it('refuses a migration stamped in local time, 5 h 30 min ahead', () => {
      const { add, push } = repo();
      const r = push(add('20261204193000000_local_time.concurrent.ts'), undefined, NOW);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('5 h 30 min ahead');
    });

    it('does not refuse a migration that origin/dev already has', () => {
      // dev holds a future-dated file (the 2026-12-04 state); a branch that
      // carries it, or cherry-picks it, adds nothing new.
      const { add, push, git } = repo();
      const staging = git('rev-parse', 'HEAD').stdout.trim();
      git('switch', '-q', 'dev');
      git('update-ref', 'refs/remotes/origin/dev', add('20261204190000000_future_on_dev.sql'));
      git('switch', '-q', '-c', 'stage-fix', staging);
      expect(push(add('20261204190000000_future_on_dev.sql'), 'refs/heads/stage-fix/x', NOW).status).toBe(0);
    });

    // Pinned clocks. Each case pins one branch of the date arithmetic: January and
    // February (the `m <= 2` year shift), a leap day, the month offset, the
    // seconds term, and the exact slack boundary.
    const at = (iso: string) => String(Date.parse(iso) / 1000);
    const cases: [string, string, string, number][] = [
      ['leap day, +599 s', '2028-02-29T12:00:00Z', '20280229120959000', 0],
      ['leap day, +601 s', '2028-02-29T12:00:00Z', '20280229121001000', 1],
      ['January, +601 s', '2027-01-01T00:00:00Z', '20270101001001000', 1],
      ['January, +599 s', '2027-01-01T00:00:00Z', '20270101000959000', 0],
      ['February, +1 day', '2027-02-14T12:00:00Z', '20270215120000000', 1],
      ['March after a leap day, +600 s', '2028-03-01T00:00:00Z', '20280301001000000', 0],
      ['exactly +600 s', '2026-12-04T14:00:00Z', '20261204141000000', 0],
      ['exactly +601 s', '2026-12-04T14:00:00Z', '20261204141001000', 1],
      ['seconds in NOW and stamp, +600 s', '2026-12-04T14:00:59Z', '20261204141059000', 0],
      ['+601 s with seconds in the stamp', '2026-12-04T14:00:59Z', '20261204141100000', 1],
    ];
    for (const [name, nowIso, stamp, status] of cases) {
      it(`pinned clock: ${name}`, () => {
        const { add, push } = repo();
        expect(push(add(`${stamp}_pinned.sql`), undefined, at(nowIso)).status).toBe(status);
      });
    }

    it('rounds the minutes up: +601 s prints 11 min, never 10 min', () => {
      const { add, push } = repo();
      const r = push(add('20261204141001000_round.sql'), undefined, NOW);
      expect(r.stderr).toContain('0 h 11 min ahead');
      expect(r.stderr).not.toContain('10 min ahead');
    });

    it('tells the developer to wait, not to re-stamp, while dev\'s newest is ahead of UTC', () => {
      // The 2026-12-04 state: dev holds a 19:00 UTC stamp at 14:00 UTC.
      const { add, push, git } = repo();
      const base = git('rev-parse', 'HEAD').stdout.trim();
      git('switch', '-q', 'dev');
      git('update-ref', 'refs/remotes/origin/dev', add('20261204190000000_future_on_dev.sql'));
      git('switch', '-q', '-c', 'next', base);
      const r = push(add('20261204140000000_fresh_date_u.sql'), undefined, NOW);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('sort before origin/dev');
      expect(r.stderr).toContain('Wait until after 2026-12-04 19:00:00 UTC');
      expect(r.stderr).not.toContain('Rename each to a fresh timestamp');
    });

    it('keeps the rename advice while dev\'s newest is not ahead of UTC', () => {
      const { add, push } = repo();
      const r = push(add('20261006182246238_old.sql'), undefined, NOW);
      expect(r.stderr).toContain('Rename each to a fresh timestamp');
      expect(r.stderr).not.toContain('Wait until');
    });

    it('refuses with "could not compute" when awk fails, never a wrong "0 h 0 min ahead"', () => {
      const { add, push } = repo();
      const sha = add('20261204141100000_awk_down.sql');
      const bin = mkdtempSync(join(tmpdir(), 'migration-order-bin-'));
      writeFileSync(join(bin, 'awk'), '#!/bin/sh\nexit 3\n', { mode: 0o755 });
      const saved = process.env.PATH;
      process.env.PATH = `${bin}:${saved}`;
      try {
        const r = push(sha, undefined, NOW);
        expect(r.status).toBe(1);
        expect(r.stderr).toContain('could not compute');
        expect(r.stderr).toContain(`${DIR}/20261204141100000_awk_down.sql`);
        expect(r.stderr).not.toContain('0 h 0 min');
      } finally {
        process.env.PATH = saved;
      }
    });

    // A new file name comes from a branch the guard does not trust. It must never
    // reach shell arithmetic, whichever shell runs the script (sh on macOS is bash).
    for (const shell of ['sh', 'bash']) {
      it(`${shell}: an untrusted file name is refused as invalid and runs nothing`, () => {
        const { add, push, dir } = repo();
        // The script runs in the repo directory, so a command that ran leaves ./ran.
        const marker = join(dir, 'ran');
        const sha = add('20991231235959000_x a[$(touch ran)]+1 .sql');
        const r = push(sha, undefined, NOW, shell);
        expect(r.status).toBe(1);
        expect(r.stderr).toContain('invalid migration file name');
        expect(existsSync(marker)).toBe(false);
      });
    }

    // A refused name is printed with printf, never echo: dash and macOS sh expand
    // the C escapes git writes into a quoted name back into control bytes.
    for (const shell of ['sh', 'bash']) {
      // 99 is a number is_int accepts: only printf keeps the forged line out of the
      // report. 08 is refused by is_int alone and would abort the arithmetic.
      for (const n of ['99', '08']) {
        it(`${shell}: a newline in a name cannot forge a report line (future ${n})`, () => {
          const { add, push } = repo();
          const r = push(add(`20261006182246238_a\nfuture ${n} forged.sql`), undefined, NOW, shell);
          expect(r.status).toBe(1);
          expect(r.stderr).toContain('invalid migration file name');
          expect(r.stderr).not.toContain('value too great');
          expect(r.stderr).not.toContain('Illegal number');
          const lines = r.stderr.split('\n');
          expect(lines.filter((l) => l.startsWith('future') || l.includes('min ahead'))).toEqual([]);
          expect(lines.filter((l) => /^\s*forged\.sql/.test(l))).toEqual([]);
        });
      }

      it(`${shell}: ESC and CR bytes in a name never reach the report`, () => {
        const { add, push } = repo();
        const r = push(add('20261006182246238_a\x1b[31m\rb.sql'), undefined, NOW, shell);
        expect(r.status).toBe(1);
        expect(r.stderr).toContain('invalid migration file name');
        expect(r.stderr).not.toContain('\x1b');
        expect(r.stderr).not.toContain('\r');
      });
    }

    // is_int guards the one arithmetic use. $(( 08 )) aborts the script (octal), so
    // a leading zero is refused; 0 and -0 stay valid. Unreachable from a file name
    // now that report lines use printf, so the function is run on its own.
    for (const shell of ['sh', 'bash']) {
      it(`${shell}: is_int accepts integers and refuses a leading zero`, () => {
        const check = (v: string) =>
          spawnSync(shell, ['-c', `eval "$(sed -n '/^is_int()/,/^}/p' "$1")"; is_int "$2"`, 'x', SCRIPT, v]).status;
        for (const ok of ['0', '-0', '7', '601', '-7200', '2306051999']) expect(check(ok), ok).toBe(0);
        for (const bad of ['', '-', '08', '05', '-05', '00', '1a', '1-2', '--1', '1 2']) expect(check(bad), bad).toBe(1);
      });
    }

    it('refuses a name with a newline instead of skipping it', () => {
      // Out of order too: before the fix this file passed with exit 0.
      const { add, push } = repo();
      const r = push(add('20261006182246238_new\nline.sql'));
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('invalid migration file name');
    });

    it('refuses a 16-digit name instead of skipping it', () => {
      const { add, push } = repo();
      const r = push(add('2026100618224623_short.sql'));
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('invalid migration file name');
      expect(r.stderr).toContain(`${DIR}/2026100618224623_short.sql`);
    });

    it('refuses a name outside the lint-migrations name rule', () => {
      for (const name of ['20261007134337000__double.sql', '20261007134337000_a.b.sql', '20261007134337000_ünï.sql', '20261007134337000_a b.sql']) {
        const { add, push } = repo();
        const r = push(add(name));
        expect(r.status, name).toBe(1);
        expect(r.stderr, name).toContain('invalid migration file name');
      }
    });

    it('refuses a file in a subdirectory of the migrations folder', () => {
      const { add, push } = repo();
      expect(push(add('sub/20261007134337000_nested.sql')).status).toBe(1);
    });

    it('reads the real clock when MIGRATION_ORDER_NOW is unset', () => {
      const { add, push } = repo();
      expect(push(add('20991231235959000_far_future.sql')).status).toBe(1);
    });
  });
});
