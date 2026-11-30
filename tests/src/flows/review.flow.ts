/**
 * Review Center — per-project human-in-the-loop inbox. Maps to spec §11b (RV-1..6).
 *
 * Scope: native items (output/decision/batch). We assert the read endpoints, the
 * submit + act + bulk validation surfaces, and the access boundaries — all against
 * real handlers, without creating durable rows (validation paths only, like the
 * change-requests flow). Unknown :reviewItemId → 404; bad enums → 400.
 *
 * Review Center is on for every project: no step enables a feature flag first,
 * and RV-1 pins that `review_center` is no longer a flag the API accepts.
 */
import { assert } from '../core/expect';
import { flow } from '../core/flow';
import { dropBoundSession, openDb, seedBoundSession } from '../fixtures/bound-session';

const RANDOM_UUID = '00000000-0000-4000-a000-0000000000d1';

function check(description: string, pass: boolean, expected: unknown, actual: unknown): void {
  assert({ kind: 'review', description, expected, actual, pass });
}

interface ReviewRow {
  review_item_id: string;
  status: string;
}

flow(
  'RV-1',
  {
    domain: 'review',
    tags: ['smoke'],
    routes: [
      'PATCH /v1/workspaces/:projectId/features',
      'GET /v1/workspaces/:projectId/review/items',
    ],
  },
  async (ctx) => {
    const p = await ctx.fixtures.sharedProject();
    await ctx.step('Review Center is not a feature flag: toggling review_center → 400 unknown flag', async () => {
      const r = await ctx.client.as(ctx.P.OWNER).patch(
        '/v1/workspaces/:projectId/features',
        { feature: 'review_center', enabled: false },
        { params: { projectId: p.id } },
      );
      r.status(400);
    });
    await ctx.step('OWNER lists review items with no flag override → 200 with envelope', async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .get('/v1/workspaces/:projectId/review/items', { params: { projectId: p.id } });
      r.status(200).body().exists('$.review_items');
    });
    await ctx.step('invalid segment → 400', async () => {
      const r = await ctx.client.as(ctx.P.OWNER).get('/v1/workspaces/:projectId/review/items', {
        params: { projectId: p.id },
        query: { segment: 'soon' },
      });
      r.status(400);
    });
    await ctx.step('invalid kind → 400', async () => {
      const r = await ctx.client.as(ctx.P.OWNER).get('/v1/workspaces/:projectId/review/items', {
        params: { projectId: p.id },
        query: { kind: 'wizard' },
      });
      r.status(400);
    });
  },
);

flow(
  'RV-2',
  {
    domain: 'review',
    routes: [
      'GET /v1/workspaces/:projectId/review/items/:reviewItemId',
    ],
  },
  async (ctx) => {
    const p = await ctx.fixtures.sharedProject();
    await ctx.step('unknown reviewItemId → 404', async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .get('/v1/workspaces/:projectId/review/items/:reviewItemId', {
          params: { projectId: p.id, reviewItemId: RANDOM_UUID },
        });
      r.status(404);
    });
  },
);

flow(
  'RV-3',
  {
    domain: 'review',
    routes: [
      'POST /v1/workspaces/:projectId/review/items',
    ],
  },
  async (ctx) => {
    const p = await ctx.fixtures.sharedProject();
    await ctx.step('missing title → 400', async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .post(
          '/v1/workspaces/:projectId/review/items',
          { kind: 'output' },
          { params: { projectId: p.id } },
        );
      r.status(400);
    });
    await ctx.step('non-submittable kind (change) → 400', async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .post(
          '/v1/workspaces/:projectId/review/items',
          { kind: 'change', title: ctx.fixtures.name('rv') },
          { params: { projectId: p.id } },
        );
      r.status(400);
    });
    await ctx.step('invalid risk → 400', async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .post(
          '/v1/workspaces/:projectId/review/items',
          { kind: 'output', title: ctx.fixtures.name('rv'), risk: 'nuclear' },
          { params: { projectId: p.id } },
        );
      r.status(400);
    });
  },
);

flow(
  'RV-4',
  {
    domain: 'review',
    routes: [
      'POST /v1/workspaces/:projectId/review/items/:reviewItemId/act',
    ],
  },
  async (ctx) => {
    const p = await ctx.fixtures.sharedProject();
    await ctx.step('invalid verdict → 400', async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .post(
          '/v1/workspaces/:projectId/review/items/:reviewItemId/act',
          { verdict: 'merge' },
          { params: { projectId: p.id, reviewItemId: RANDOM_UUID } },
        );
      r.status(400);
    });
    await ctx.step('valid verdict on unknown id → 404', async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .post(
          '/v1/workspaces/:projectId/review/items/:reviewItemId/act',
          { verdict: 'approve' },
          { params: { projectId: p.id, reviewItemId: RANDOM_UUID } },
        );
      r.status(404);
    });
  },
);

flow(
  'RV-5',
  {
    domain: 'review',
    routes: [
      'POST /v1/workspaces/:projectId/review/items',
      'POST /v1/workspaces/:projectId/review/bulk',
    ],
  },
  async (ctx) => {
    const p = await ctx.fixtures.sharedProject();
    await ctx.step('missing ids → 400', async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .post(
          '/v1/workspaces/:projectId/review/bulk',
          { verdict: 'approve' },
          { params: { projectId: p.id } },
        );
      r.status(400);
    });
    await ctx.step('invalid verdict → 400', async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .post(
          '/v1/workspaces/:projectId/review/bulk',
          { ids: [RANDOM_UUID], verdict: 'merge' },
          { params: { projectId: p.id } },
        );
      r.status(400);
    });
    await ctx.step('51 ids → 400 (at most 50 per request)', async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .post(
          '/v1/workspaces/:projectId/review/bulk',
          { ids: Array.from({ length: 51 }, () => RANDOM_UUID), verdict: 'approve' },
          { params: { projectId: p.id } },
        );
      r.status(400);
    });
    // A pending connector call needs a live governed call from an agent session,
    // which the local profile cannot raise (IAM-30). Resolved, expired,
    // preview_unavailable and forbidden calls are pinned in the DB suite
    // apps/api/src/__tests__/integration-review-bulk-approvals.test.ts.
    const fresh = await ctx.fixtures.project({ name: ctx.fixtures.name('rv5') });
    let nativeId = '';
    await ctx.step('OWNER submits one native item', async () => {
      const r = await ctx.client.as(ctx.P.OWNER).post(
        '/v1/workspaces/:projectId/review/items',
        { kind: 'output', title: ctx.fixtures.name('rv5') },
        { params: { projectId: fresh.id } },
      );
      r.status(201);
      nativeId = r.json<{ review_item_id: string }>().review_item_id;
    });
    await ctx.step('bulk approve over native, cr: and call: ids → one result per id, in request order', async () => {
      const ids = [nativeId, `cr:${RANDOM_UUID}`, `call:${RANDOM_UUID}`, 'call:not-a-uuid'];
      const r = await ctx.client.as(ctx.P.OWNER).post(
        '/v1/workspaces/:projectId/review/bulk',
        { ids, verdict: 'approve' },
        { params: { projectId: fresh.id } },
      );
      r.status(200).body().has('$.updated', 1);
      const expected = [
        { id: nativeId, ok: true },
        { id: ids[1], ok: false, code: 'not_bulk_actionable' },
        { id: ids[2], ok: false, code: 'not_found' },
        { id: ids[3], ok: false, code: 'not_found' },
      ];
      const results = r.json<{ results: unknown }>().results;
      check('bulk results', JSON.stringify(results) === JSON.stringify(expected), expected, results);
    });
    await ctx.step('dismiss on a call: id → not_bulk_actionable (calls take approve or reject only)', async () => {
      const r = await ctx.client.as(ctx.P.OWNER).post(
        '/v1/workspaces/:projectId/review/bulk',
        { ids: [`call:${RANDOM_UUID}`], verdict: 'dismiss' },
        { params: { projectId: fresh.id } },
      );
      r.status(200).body().has('$.updated', 0);
      const results = r.json<{ results: unknown }>().results;
      const expected = [{ id: `call:${RANDOM_UUID}`, ok: false, code: 'not_bulk_actionable' }];
      check('dismiss on call', JSON.stringify(results) === JSON.stringify(expected), expected, results);
    });
  },
);

flow(
  'RV-6',
  { domain: 'review', routes: ['GET /v1/workspaces/:projectId/review/items'] },
  async (ctx) => {
    const p = await ctx.fixtures.sharedProject();
    await ctx.step('NONMEMBER cannot list → 403/404', async () => {
      const r = await ctx.client
        .as(ctx.P.NONMEMBER)
        .get('/v1/workspaces/:projectId/review/items', { params: { projectId: p.id } });
      r.status([403, 404]);
    });
    await ctx.step('ANON cannot list → 401', async () => {
      const r = await ctx.client
        .as(ctx.P.ANON)
        .get('/v1/workspaces/:projectId/review/items', { params: { projectId: p.id } });
      r.status(401);
    });
  },
);

// KRTX-2316: the always-mounted badges read counts, not the inbox.
flow(
  'RV-7',
  {
    domain: 'review',
    routes: [
      'GET /v1/workspaces/:projectId/review/summary',
      'POST /v1/workspaces/:projectId/review/items',
      'POST /v1/workspaces/:projectId/review/items/:reviewItemId/act',
      'GET /v1/workspaces/:projectId/review/items',
    ],
  },
  async (ctx) => {
    const p = await ctx.fixtures.project({ name: ctx.fixtures.name('rv7') });
    const summary = async () => {
      const r = await ctx.client
        .as(ctx.P.OWNER)
        .get('/v1/workspaces/:projectId/review/summary', { params: { projectId: p.id } });
      r.status(200);
      return { body: r.json<{ needs_you_total: number; needs_you_by_session: Record<string, number> }>(), bytes: r.text().length };
    };
    await ctx.step('an empty inbox → 200 {needs_you_total: 0, needs_you_by_session: {}}', async () => {
      const { body } = await summary();
      check('zero counts', body.needs_you_total === 0 && Object.keys(body.needs_you_by_session).length === 0, { needs_you_total: 0, needs_you_by_session: {} }, body);
    });
    const ids: string[] = [];
    await ctx.step('OWNER submits 3 items → 201 each', async () => {
      for (const kind of ['output', 'decision', 'batch']) {
        const r = await ctx.client.as(ctx.P.OWNER).post(
          '/v1/workspaces/:projectId/review/items',
          { kind, title: ctx.fixtures.name(`rv7-${kind}`) },
          { params: { projectId: p.id } },
        );
        r.status(201);
        ids.push(r.json<{ review_item_id: string }>().review_item_id);
      }
    });
    await ctx.step('the summary counts the 3 → needs_you_total 3; items with no session count in the total only', async () => {
      const { body, bytes } = await summary();
      check('needs_you_total', body.needs_you_total === 3, 3, body.needs_you_total);
      check('no session keys', Object.keys(body.needs_you_by_session).length === 0, {}, body.needs_you_by_session);
      check('under 2 KB', bytes < 2_048, '< 2048', bytes);
    });
    await ctx.step('approving one → needs_you_total 2, equal to the needs_you segment of the list', async () => {
      const act = await ctx.client.as(ctx.P.OWNER).post(
        '/v1/workspaces/:projectId/review/items/:reviewItemId/act',
        { verdict: 'approve' },
        { params: { projectId: p.id, reviewItemId: ids[0] } },
      );
      act.status(200).body().has('$.status', 'approved');
      const { body } = await summary();
      check('needs_you_total', body.needs_you_total === 2, 2, body.needs_you_total);
      const list = await ctx.client.as(ctx.P.OWNER).get('/v1/workspaces/:projectId/review/items', {
        params: { projectId: p.id },
        query: { segment: 'needs_you' },
      });
      list.status(200);
      const rows = list.json<{ review_items: ReviewRow[] }>().review_items;
      check('list and summary agree', rows.length === body.needs_you_total, body.needs_you_total, rows.length);
    });
    await ctx.step('NONMEMBER → 403/404; ANON → 401', async () => {
      const outsider = await ctx.client
        .as(ctx.P.NONMEMBER)
        .get('/v1/workspaces/:projectId/review/summary', { params: { projectId: p.id } });
      outsider.status([403, 404]);
      const anon = await ctx.client
        .as(ctx.P.ANON)
        .get('/v1/workspaces/:projectId/review/summary', { params: { projectId: p.id } });
      anon.status(401);
    });
  },
);

// KRTX-2316: the inbox is bounded: one page, a cursor, a ceiling.
flow(
  'RV-8',
  {
    domain: 'review',
    routes: [
      'POST /v1/workspaces/:projectId/review/items',
      'POST /v1/workspaces/:projectId/review/bulk',
      'GET /v1/workspaces/:projectId/review/items',
      'GET /v1/workspaces/:projectId/review/items/:reviewItemId',
    ],
  },
  async (ctx) => {
    const p = await ctx.fixtures.project({ name: ctx.fixtures.name('rv8') });
    const ids: string[] = [];
    await ctx.step('OWNER submits 5 items and dismisses 2 → 3 Needs you, 2 Done', async () => {
      for (let i = 0; i < 5; i += 1) {
        const r = await ctx.client.as(ctx.P.OWNER).post(
          '/v1/workspaces/:projectId/review/items',
          { kind: 'output', title: ctx.fixtures.name(`rv8-${i}`) },
          { params: { projectId: p.id } },
        );
        r.status(201);
        ids.push(r.json<{ review_item_id: string }>().review_item_id);
      }
      const bulk = await ctx.client.as(ctx.P.OWNER).post(
        '/v1/workspaces/:projectId/review/bulk',
        { ids: ids.slice(0, 2), verdict: 'dismiss' },
        { params: { projectId: p.id } },
      );
      bulk.status(200).body().has('$.updated', 2);
    });
    await ctx.step('limit=2 pages through all 5 once: Needs you first, then Done; the last page has next_cursor null', async () => {
      const seen: ReviewRow[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < 10; page += 1) {
        const r = await ctx.client.as(ctx.P.OWNER).get('/v1/workspaces/:projectId/review/items', {
          params: { projectId: p.id },
          query: cursor ? { limit: '2', cursor } : { limit: '2' },
        });
        r.status(200);
        const body = r.json<{ review_items: ReviewRow[]; next_cursor: string | null }>();
        check('page size ≤ 2', body.review_items.length <= 2, '<= 2', body.review_items.length);
        seen.push(...body.review_items);
        cursor = body.next_cursor;
        if (!cursor) break;
      }
      check('cursor ended', cursor === null, null, cursor);
      const got = seen.map((row) => row.review_item_id);
      check('every item once', new Set(got).size === 5 && got.every((id) => ids.includes(id)), [...ids].sort(), [...got].sort());
      const order = seen.map((row) => row.status).join(',');
      const expected = 'needs_you,needs_you,needs_you,dismissed,dismissed';
      check('Needs you before Done', order === expected, expected, order);
    });
    await ctx.step('segment=done → the 2 dismissed items, next_cursor null', async () => {
      const r = await ctx.client.as(ctx.P.OWNER).get('/v1/workspaces/:projectId/review/items', {
        params: { projectId: p.id },
        query: { segment: 'done' },
      });
      r.status(200).body().has('$.next_cursor', null);
      const rows = r.json<{ review_items: ReviewRow[] }>().review_items;
      check('2 done items', rows.length === 2 && rows.every((row) => row.status === 'dismissed'), 2, rows.length);
    });
    await ctx.step('limit above the 200 ceiling → 400; 200 → 200; 0, a word and a forged cursor → 400', async () => {
      const get = (query: Record<string, string>) =>
        ctx.client.as(ctx.P.OWNER).get('/v1/workspaces/:projectId/review/items', { params: { projectId: p.id }, query });
      (await get({ limit: '201' })).status(400);
      (await get({ limit: '200' })).status(200);
      (await get({ limit: '0' })).status(400);
      (await get({ limit: 'many' })).status(400);
      (await get({ cursor: 'not-a-cursor' })).status(400);
      (await get({ session_id: 'not-a-uuid' })).status(400);
    });
    await ctx.step('a native item reads by id, off any page → 200; a cr: id with no change request → 404', async () => {
      const r = await ctx.client.as(ctx.P.OWNER).get('/v1/workspaces/:projectId/review/items/:reviewItemId', {
        params: { projectId: p.id, reviewItemId: ids[0] },
      });
      r.status(200).body().has('$.review_item.review_item_id', ids[0]);
      const missing = await ctx.client.as(ctx.P.OWNER).get('/v1/workspaces/:projectId/review/items/:reviewItemId', {
        params: { projectId: p.id, reviewItemId: `cr:${RANDOM_UUID}` },
      });
      missing.status(404);
    });
  },
);

flow(
  'RV-9',
  {
    domain: 'review',
    requires: ['database'],
    routes: [
      'POST /v1/workspaces/:projectId/review/items',
      'GET /v1/workspaces/:projectId/review/items',
      'POST /v1/workspaces/:projectId/review/items/:reviewItemId/act',
      'POST /v1/workspaces/:projectId/review/bulk',
    ],
  },
  async (ctx) => {
    // The session-bound credentials carry the owner's role and no agent grant:
    // the widest an agent's token gets. Only the own-session rule stands
    // between it and its own sign-off.
    const db = await openDb(ctx);
    const project = await ctx.fixtures.project({ name: ctx.fixtures.name('rv9') });
    const owner = ctx.client.as(ctx.P.OWNER);
    const params = { projectId: project.id };
    let agent: Awaited<ReturnType<typeof seedBoundSession>> | null = null;
    let sibling: Awaited<ReturnType<typeof seedBoundSession>> | null = null;
    const asAgent = () => ctx.client.withBearer(agent!.token, 'SESSION_TOKEN');
    const submit = async (title: string, client = asAgent()) => {
      const r = await client.post('/v1/workspaces/:projectId/review/items', { kind: 'output', title }, { params });
      r.status(201);
      return r.json<{ review_item_id: string; origin_session_id: string | null }>();
    };
    try {
      await ctx.step('seed two sessions, each with a session-bound credential', async () => {
        agent = await seedBoundSession(ctx, db, project, 'RV-9 agent');
        sibling = await seedBoundSession(ctx, db, project, 'RV-9 sibling', 'rv-9-sibling');
      });

      let own = '';
      let withdrawn = '';
      let other = '';
      await ctx.step('the agent submits with no session_id → 201, origin is its own session', async () => {
        const item = await submit(ctx.fixtures.name('rv9-own'));
        check('origin_session_id', item.origin_session_id === agent!.sessionId, agent!.sessionId, item.origin_session_id);
        own = item.review_item_id;
        withdrawn = (await submit(ctx.fixtures.name('rv9-withdrawn'))).review_item_id;
      });

      await ctx.step('the agent submits under another session → 403 review_origin_not_caller', async () => {
        (
          await asAgent().post(
            '/v1/workspaces/:projectId/review/items',
            { kind: 'output', title: ctx.fixtures.name('rv9-launder'), session_id: sibling!.sessionId },
            { params },
          )
        )
          .status(403)
          .body()
          .has('$.code', 'review_origin_not_caller');
      });

      await ctx.step('the sibling session submits an item → 201 with the sibling as origin', async () => {
        const item = await submit(ctx.fixtures.name('rv9-other'), ctx.client.withBearer(sibling!.token, 'SESSION_TOKEN'));
        check('origin_session_id', item.origin_session_id === sibling!.sessionId, sibling!.sessionId, item.origin_session_id);
        other = item.review_item_id;
      });

      await ctx.step('the agent lists the inbox → 200 with its own and the sibling item', async () => {
        const r = await asAgent().get('/v1/workspaces/:projectId/review/items', { params, query: { segment: 'needs_you' } });
        r.status(200);
        const ids = r.json<{ review_items: ReviewRow[] }>().review_items.map((row) => row.review_item_id);
        const pass = [own, withdrawn, other].every((id) => ids.includes(id));
        check('agent reads the inbox', pass, [own, withdrawn, other], ids);
      });

      await ctx.step('the agent approves its own item → 403 review_own_item; the item stays needs_you', async () => {
        (
          await asAgent().post(
            '/v1/workspaces/:projectId/review/items/:reviewItemId/act',
            { verdict: 'approve' },
            { params: { ...params, reviewItemId: own } },
          )
        )
          .status(403)
          .body()
          .has('$.code', 'review_own_item');
        (await owner.get('/v1/workspaces/:projectId/review/items/:reviewItemId', { params: { ...params, reviewItemId: own } }))
          .status(200)
          .body()
          .has('$.review_item.status', 'needs_you');
      });

      await ctx.step('the agent bulk-approves its own and the sibling item → own forbidden, sibling approved', async () => {
        const r = await asAgent().post('/v1/workspaces/:projectId/review/bulk', { ids: [own, other], verdict: 'approve' }, { params });
        r.status(200).body().has('$.updated', 1);
        const expected = [
          { id: own, ok: false, code: 'forbidden' },
          { id: other, ok: true },
        ];
        const results = r.json<{ results: unknown }>().results;
        check('bulk results', JSON.stringify(results) === JSON.stringify(expected), expected, results);
      });

      await ctx.step('the agent dismisses its own item to withdraw it → 200 dismissed', async () => {
        (
          await asAgent().post(
            '/v1/workspaces/:projectId/review/items/:reviewItemId/act',
            { verdict: 'dismiss' },
            { params: { ...params, reviewItemId: withdrawn } },
          )
        )
          .status(200)
          .body()
          .has('$.status', 'dismissed');
      });

      await ctx.step('the signed-in owner approves the agent item → 200 approved', async () => {
        (
          await owner.post(
            '/v1/workspaces/:projectId/review/items/:reviewItemId/act',
            { verdict: 'approve' },
            { params: { ...params, reviewItemId: own } },
          )
        )
          .status(200)
          .body()
          .has('$.status', 'approved');
      });
    } finally {
      await db.query('DELETE FROM kortix.review_items WHERE project_id = $1', [project.id]).catch(() => {});
      await dropBoundSession(db, agent);
      await dropBoundSession(db, sibling);
      await db.end();
    }
  },
);
