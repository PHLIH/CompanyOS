import { test, expect } from 'bun:test';
import postgres from 'postgres';

// Exercise the actual database functions/triggers with two independent connections.
test('migration excludes proxy pushes, session creation and CR writes across connections; rollback releases lock', async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL is required');
  const first = postgres(url, { max: 1 });
  const second = postgres(url, { max: 1 });
  const id = '00000000-0000-4000-a000-000000005409';
  try {
    await first.begin(async tx => {
      await tx`select pg_advisory_xact_lock(hashtextextended(${id}, 5409))`;
      const [writer] = await second`select pg_try_advisory_xact_lock_shared(hashtextextended(${id}, 5409)) as locked`;
      expect(writer?.locked).toBe(false);
      // BEFORE triggers reject even before foreign keys/required fields run.
      // Promise.resolve sends the lazy postgres.js query; Bun 1.4.3's `rejects` never does.
      const refusal = (query: PromiseLike<unknown>) => Promise.resolve(query).then(() => 'accepted', (error: Error) => error.message);
      expect(await refusal(second`insert into kortix.project_sessions (session_id, project_id) values ('migration-race', ${id})`)).toContain('migration in progress');
      expect(await refusal(second`insert into kortix.change_requests (project_id) values (${id})`)).toContain('migration in progress');
      throw new Error('rollback');
    }).catch(error => { if (error.message !== 'rollback') throw error; });
    await second.begin(async tx => {
      const [writer] = await tx`select pg_try_advisory_xact_lock_shared(hashtextextended(${id}, 5409)) as locked`;
      expect(writer?.locked).toBe(true);
      const [migration] = await first`select pg_try_advisory_xact_lock(hashtextextended(${id}, 5409)) as locked`;
      expect(migration?.locked).toBe(false);
    });
    const [released] = await first`select pg_try_advisory_xact_lock(hashtextextended(${id}, 5409)) as locked`;
    expect(released?.locked).toBe(true);
  } finally { await first.end(); await second.end(); }
});
