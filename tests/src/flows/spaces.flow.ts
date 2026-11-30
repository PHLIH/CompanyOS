/**
 * Project spaces — channels (product word "Channel") and a member's DMs with an
 * agent, behind the `channels` flag. A channel stores its own messages
 * (channels v2): no session is ever filed into a space. Spec:
 * tests/spec/end-to-end.md § 7a. Source of truth:
 * apps/api/src/projects/routes/project-spaces.ts + projects/lib/project-spaces.ts
 * + feature-flags/toggle-effects.ts.
 */
import { randomUUID } from 'node:crypto';
import {
  SpaceLinkListSchema,
  SpaceLinkPinResultSchema,
  SpaceLinkSchema,
  SpaceListSchema,
  SpaceMemberListSchema,
  SpaceSchema,
} from '@kortix/api-contract';
import { flow, flowMeta } from '../core/flow';
import { waitFor } from '../core/poll';
import type { FlowContext, FlowMeta } from '../core/types';
import { type AgentPrincipalsWorld, insertSession, openWorld } from '../fixtures/agent-principals';
import type { Space } from '../fixtures/space';

const ROUTES = {
  list: 'GET /v1/projects/:projectId/spaces',
  create: 'POST /v1/projects/:projectId/spaces',
  update: 'PATCH /v1/projects/:projectId/spaces/:spaceId',
  dm: 'POST /v1/projects/:projectId/spaces/dm',
  activity: 'GET /v1/projects/:projectId/spaces/:spaceId/activity',
};
const TAB_ROUTES = {
  apps: 'GET /v1/projects/:projectId/spaces/:spaceId/apps',
  links: 'GET /v1/projects/:projectId/spaces/:spaceId/links',
  addLink: 'POST /v1/projects/:projectId/spaces/:spaceId/links',
  removeLink: 'DELETE /v1/projects/:projectId/spaces/:spaceId/links/:linkId',
  pinLink: 'PATCH /v1/projects/:projectId/spaces/:spaceId/links/:linkId',
};
const SPACE_APPS = '/v1/workspaces/:projectId/spaces/:spaceId/apps';
const SPACE_LINKS = '/v1/workspaces/:projectId/spaces/:spaceId/links';
const SPACE_LINK = '/v1/workspaces/:projectId/spaces/:spaceId/links/:linkId';
const FEATURES_ROUTE = 'PATCH /v1/projects/:projectId/features';
const SESSION_ROUTES = {
  create: 'POST /v1/projects/:projectId/sessions',
  list: 'GET /v1/projects/:projectId/sessions',
};
const SESSIONS = '/v1/workspaces/:projectId/sessions';
const SPACES = '/v1/workspaces/:projectId/spaces';
const SPACE_ACTIVITY = '/v1/workspaces/:projectId/spaces/:spaceId/activity';
const SPACE = '/v1/workspaces/:projectId/spaces/:spaceId';
const DM = '/v1/workspaces/:projectId/spaces/dm';

type Session = {
  session_id: string;
  space_id: string | null;
  visibility: string;
  first_prompt: string | null;
  reply_count?: number | null;
};

flow('SPACE-1', flowMeta('spaces', Object.values(ROUTES), { timeoutMs: 120_000 }), async (ctx) => {
  const { project, world } = await openWorld(ctx);
  const params = { projectId: project.id };
  try {
    await ctx.step('with chat off (the default), every spaces route → 403 feature_disabled', async () => {
      for (const r of [
        await world.owner.get(SPACES, { params }),
        await world.owner.post(SPACES, { name: 'Launch Week' }, { params }),
        await world.owner.patch(SPACE, { name: 'x' }, { params: { ...params, spaceId: randomUUID() } }),
        await world.owner.post(DM, { agent_name: 'kortix' }, { params }),
      ]) {
        r.status(403).body().has('$.code', 'feature_disabled').has('$.feature', 'channels');
      }
    });

    await ctx.step('the refused reads created nothing: the project has no space row', async () => {
      const { rows } = await world.db.query('SELECT 1 FROM kortix.project_spaces WHERE project_id = $1', [project.id]);
      if (rows.length !== 0) throw new Error(`expected no spaces, found ${rows.length}`);
    });

    await ctx.step('an anonymous caller → 401', async () => {
      (await ctx.client.as(ctx.P.ANON).get(SPACES, { params })).status(401);
    });
  } finally {
    await world.close();
  }
});

flow('SPACE-2', flowMeta('spaces', [ROUTES.list, FEATURES_ROUTE], { timeoutMs: 120_000 }), async (ctx) => {
  const { project, world } = await openWorld(ctx);
  const params = { projectId: project.id };
  const sessionId = randomUUID();
  try {
    await ctx.step('a session exists before the flag is turned on, in no space', async () => {
      world.sessions.push(sessionId);
      await world.db.query(
        `INSERT INTO kortix.project_sessions
           (session_id, account_id, project_id, branch_name, agent_name, status, created_by, visibility, metadata)
         VALUES ($1, $2, $3, $1, 'kortix', 'stopped', $4, 'private', '{}'::jsonb)`,
        [sessionId, world.accountId, project.id, world.ownerUserId],
      );
    });

    let generalId = '';
    await ctx.step('turn chat on, then two concurrent GET /spaces → both list exactly #general (is_default) with the same space_id', async () => {
      await world.setFeature('channels', true);
      const [a, b] = await Promise.all([world.owner.get(SPACES, { params }), world.owner.get(SPACES, { params })]);
      for (const r of [a, b]) {
        r.status(200).body().schema(SpaceListSchema)
          .has('$.spaces.length', 1)
          .has('$.spaces[0].kind', 'channel')
          .has('$.spaces[0].slug', 'general')
          .has('$.spaces[0].name', 'general')
          .has('$.spaces[0].is_default', true)
          .has('$.spaces[0].archived_at', null);
      }
      generalId = a.json<{ spaces: Space[] }>().spaces[0]!.space_id;
      if (b.json<{ spaces: Space[] }>().spaces[0]!.space_id !== generalId) throw new Error('two reads returned two #general rows');
    });

    await ctx.step('a third GET returns the same #general', async () => {
      (await world.owner.get(SPACES, { params })).status(200).body().has('$.spaces[0].space_id', generalId);
    });

    await ctx.step('the toggle files nothing: the earlier session stays in no space (sampled for 3 s)', async () => {
      for (const deadline = Date.now() + 3_000; Date.now() < deadline; await Bun.sleep(250)) {
        const spaceId = await sessionSpaceId(world, sessionId);
        if (spaceId !== null) throw new Error(`the toggle filed the session into ${spaceId}`);
      }
    });

    await ctx.step('turning the flag off deletes nothing: #general stays, the session stays in no space, the route → 403', async () => {
      await world.setFeature('channels', false);
      (await world.owner.get(SPACES, { params })).status(403).body().has('$.code', 'feature_disabled');
      const { rows } = await world.db.query('SELECT 1 FROM kortix.project_spaces WHERE space_id = $1', [generalId]);
      if (rows.length !== 1) throw new Error('flag off removed #general');
      if ((await sessionSpaceId(world, sessionId)) !== null) throw new Error('the session was filed');
    });
  } finally {
    await world.close();
  }
});

flow('SPACE-3', flowMeta('spaces', [ROUTES.list, ROUTES.create, ROUTES.update, FEATURES_ROUTE], { timeoutMs: 120_000 }), async (ctx) => {
  const { team, project, world } = await openWorld(ctx);
  const params = { projectId: project.id };
  try {
    await world.setFeature('channels', true);
    let launchId = '';
    let generalId = '';

    await ctx.step('create "Launch Week" → 201 channel with slug launch-week', async () => {
      const r = await world.owner.post(SPACES, { name: 'Launch Week', description: 'Ship it' }, { params });
      r.status(201).body().schema(SpaceSchema)
        .has('$.kind', 'channel').has('$.slug', 'launch-week').has('$.name', 'Launch Week')
        .has('$.description', 'Ship it').has('$.is_default', false).has('$.dm_agent_name', null);
      launchId = r.json<Space>().space_id;
    });

    await ctx.step('GET /spaces lists #general first, then launch-week', async () => {
      const r = await world.owner.get(SPACES, { params });
      r.status(200).body().has('$.spaces.length', 2).has('$.spaces[0].slug', 'general').has('$.spaces[1].space_id', launchId);
      generalId = r.json<{ spaces: Space[] }>().spaces[0]!.space_id;
    });

    await ctx.step('create "launch   WEEK!" again → 409 slug_taken naming the live channel', async () => {
      (await world.owner.post(SPACES, { name: 'launch   WEEK!' }, { params }))
        .status(409).body().has('$.code', 'slug_taken').has('$.space_id', launchId).has('$.archived', false);
    });

    await ctx.step('bad input → 400: a name with no letter or digit, an unknown field, a blank name', async () => {
      (await world.owner.post(SPACES, { name: '!!!' }, { params })).status(400).body().has('$.code', 'invalid_name');
      (await world.owner.post(SPACES, { name: 'ok', is_default: true }, { params })).status(400);
      (await world.owner.post(SPACES, { name: '   ' }, { params })).status(400);
    });

    await ctx.step('rename to "Growth" → 200 slug growth; renaming onto #general → 409', async () => {
      (await world.owner.patch(SPACE, { name: 'Growth' }, { params: { ...params, spaceId: launchId } }))
        .status(200).body().schema(SpaceSchema).has('$.slug', 'growth').has('$.name', 'Growth');
      (await world.owner.patch(SPACE, { name: 'General' }, { params: { ...params, spaceId: launchId } }))
        .status(409).body().has('$.code', 'slug_taken').has('$.space_id', generalId);
    });

    await ctx.step('archive growth → archived_at set, and GET /spaces no longer lists it', async () => {
      const r = await world.owner.patch(SPACE, { archived: true }, { params: { ...params, spaceId: launchId } });
      r.status(200);
      if (!r.json<Space>().archived_at) throw new Error('archived_at is not set');
      const listed = (await world.owner.get(SPACES, { params })).json<{ spaces: Space[] }>().spaces;
      if (listed.some((s) => s.space_id === launchId)) throw new Error('an archived channel is still listed');
    });

    await ctx.step('create "Growth" while it is archived → 409 slug_taken with archived: true, its space_id, and can_edit true for a manager', async () => {
      (await world.owner.post(SPACES, { name: 'Growth' }, { params }))
        .status(409).body().has('$.code', 'slug_taken').has('$.space_id', launchId).has('$.archived', true).has('$.can_edit', true);
    });

    await ctx.step('unarchive (archived: false) → archived_at null and listed again', async () => {
      (await world.owner.patch(SPACE, { archived: false }, { params: { ...params, spaceId: launchId } }))
        .status(200).body().has('$.archived_at', null);
      (await world.owner.get(SPACES, { params })).status(200).body().has('$.spaces[1].space_id', launchId);
    });

    await ctx.step('archive #general → 400 default_channel; an unknown or malformed space id → 404', async () => {
      (await world.owner.patch(SPACE, { archived: true }, { params: { ...params, spaceId: generalId } }))
        .status(400).body().has('$.code', 'default_channel');
      (await world.owner.patch(SPACE, { name: 'x' }, { params: { ...params, spaceId: randomUUID() } })).status(404);
      (await world.owner.patch(SPACE, { name: 'x' }, { params: { ...params, spaceId: 'not-a-uuid' } })).status(404);
    });

    await ctx.step('a channel is edited by its creator or a project manager: a plain member gets can_edit false and 403 forbidden on another member’s channel, and edits their own; a taken archived slug’s 409 says can_edit false', async () => {
      const ownerList = (await world.owner.get(SPACES, { params })).status(200).json<{ spaces: Space[] }>().spaces;
      if (!ownerList.every((s) => s.can_edit === true)) throw new Error('a project manager cannot edit every channel');
      const member = await team.addMember('member');
      await team.grantProjectRole(project.id, member.userId!, 'member');
      const client = ctx.client.as(member);
      const listed = (await client.get(SPACES, { params })).status(200).json<{ spaces: Space[] }>().spaces;
      if (listed.find((s) => s.space_id === launchId)?.can_edit !== false) throw new Error('a member may edit another member’s channel');
      if (listed.find((s) => s.space_id === generalId)?.can_edit !== false) throw new Error('a member may edit #general');
      (await client.patch(SPACE, { name: 'Taken Over' }, { params: { ...params, spaceId: launchId } }))
        .status(403).body().has('$.code', 'forbidden');
      (await client.patch(SPACE, { archived: true }, { params: { ...params, spaceId: launchId } }))
        .status(403).body().has('$.code', 'forbidden');
      const own = (await client.post(SPACES, { name: 'Mine' }, { params })).status(201);
      own.body().has('$.can_edit', true);
      (await client.patch(SPACE, { description: 'Edited by its creator' }, { params: { ...params, spaceId: own.json<Space>().space_id } }))
        .status(200).body().has('$.can_edit', true).has('$.description', 'Edited by its creator');
      (await world.owner.patch(SPACE, { archived: true }, { params: { ...params, spaceId: launchId } })).status(200);
      (await client.post(SPACES, { name: 'Growth' }, { params }))
        .status(409).body().has('$.code', 'slug_taken').has('$.archived', true).has('$.can_edit', false);
    });
  } finally {
    await world.close();
  }
});

flow('SPACE-4', flowMeta('spaces', [ROUTES.list, ROUTES.dm, ROUTES.update, FEATURES_ROUTE], { timeoutMs: 120_000 }), async (ctx) => {
  const { team, project, world } = await openWorld(ctx, { manifest: 'spaces' });
  const params = { projectId: project.id };
  try {
    await world.setFeature('channels', true);
    let dmId = '';

    await ctx.step('POST /spaces/dm {agent_name: kortix} twice → 200, the same DM space_id', async () => {
      const first = await world.owner.post(DM, { agent_name: 'kortix' }, { params });
      first.status(200).body().schema(SpaceSchema)
        .has('$.kind', 'dm').has('$.dm_agent_name', 'kortix').has('$.name', 'kortix').has('$.slug', null);
      dmId = first.json<Space>().space_id;
      (await world.owner.post(DM, { agent_name: 'kortix' }, { params })).status(200).body().has('$.space_id', dmId);
    });

    await ctx.step('the owner lists #general, then the DM', async () => {
      (await world.owner.get(SPACES, { params }))
        .status(200).body().has('$.spaces.length', 2).has('$.spaces[0].slug', 'general').has('$.spaces[1].space_id', dmId);
    });

    let memberDmId = '';
    await ctx.step('another project member lists #general but not the owner’s DM; their own DM is a different space', async () => {
      const member = await team.addMember('member');
      await team.grantProjectRole(project.id, member.userId!, 'member');
      await world.grantRun('kortix', member);
      const client = ctx.client.as(member);
      const listed = (await client.get(SPACES, { params })).status(200).json<{ spaces: Space[] }>().spaces;
      if (listed.some((s) => s.space_id === dmId)) throw new Error('a member sees another member’s DM');
      if (!listed.some((s) => s.slug === 'general')) throw new Error('a member does not see #general');
      const own = await client.post(DM, { agent_name: 'kortix' }, { params });
      own.status(200);
      memberDmId = own.json<Space>().space_id;
      if (memberDmId === dmId) throw new Error('two members share one DM');
    });

    await ctx.step('an agent the manifest does not declare → 404 agent_not_found', async () => {
      (await world.owner.post(DM, { agent_name: 'no-such-agent' }, { params }))
        .status(404).body().has('$.code', 'agent_not_found');
    });

    await ctx.step('a DM cannot be renamed or archived → 400 dm_not_editable', async () => {
      (await world.owner.patch(SPACE, { archived: true }, { params: { ...params, spaceId: dmId } }))
        .status(400).body().has('$.code', 'dm_not_editable');
    });

    await ctx.step('PATCH on another member’s DM → 404 space_not_found, so its existence is not disclosed', async () => {
      (await world.owner.patch(SPACE, { name: 'x' }, { params: { ...params, spaceId: memberDmId } }))
        .status(404).body().has('$.code', 'space_not_found');
    });
  } finally {
    await world.close();
  }
});

/** `#general`'s id, read through the product route. */
async function generalSpaceId(world: AgentPrincipalsWorld, projectId: string): Promise<string> {
  const spaces = (await world.owner.get(SPACES, { params: { projectId } })).status(200).json<{ spaces: Space[] }>().spaces;
  const general = spaces.find((s) => s.is_default);
  if (!general) throw new Error('no #general');
  return general.space_id;
}

/** The session ids a caller lists, with `query` appended to the session list URL. */
async function listedSessions(client: FlowContext['client'], projectId: string, query = ''): Promise<string[]> {
  const r = await client.get(`${SESSIONS}${query}`, { params: { projectId } });
  return r.status(200).json<Session[]>().map((s) => s.session_id);
}

/** The space a session is filed into, read from the row. */
async function sessionSpaceId(world: AgentPrincipalsWorld, sessionId: string): Promise<string | null> {
  const { rows } = await world.db.query<{ space_id: string | null }>(
    'SELECT space_id FROM kortix.project_sessions WHERE session_id = $1',
    [sessionId],
  );
  return rows[0]?.space_id ?? null;
}

// SPACE-5, -6 and -8 need a 201 from the session create route, which needs a
// sandbox provider and a reachable KORTIX_URL; the local profile answers 503.
const createMeta = (routes: string[]): FlowMeta => ({
  domain: 'spaces',
  requires: ['database', 'sandbox'],
  timeoutMs: 300_000,
  routes,
});

flow('SPACE-5', createMeta([ROUTES.create, SESSION_ROUTES.create, SESSION_ROUTES.list, FEATURES_ROUTE]), async (ctx) => {
  const { project, world } = await openWorld(ctx, { manifest: 'spaces' });
  const params = { projectId: project.id };
  try {
    await world.setFeature('channels', true);
    await world.fund();
    const channelId = (await world.owner.post(SPACES, { name: 'Launch Week' }, { params })).status(201).json<Space>().space_id;
    const text = 'ke2e: plan the launch week';
    let sessionId = '';

    await ctx.step('a create that names a channel space_id → 201 in no space, with no first_prompt: a channel is never a session', async () => {
      const r = await world.owner.post(SESSIONS, { space_id: channelId, pending_prompt: { text } }, { params });
      r.status(201).body().has('$.space_id', null).has('$.first_prompt', null);
      sessionId = r.json<Session>().session_id;
      ctx.track('session', sessionId, { projectId: project.id });
      if ((await sessionSpaceId(world, sessionId)) !== null) throw new Error('the row was filed into the channel');
    });

    await ctx.step('the owner\'s normal session list holds it', async () => {
      if (!(await listedSessions(world.owner, project.id)).includes(sessionId)) throw new Error('the session is not in the normal list');
    });
  } finally {
    await world.close();
  }
});

flow('SPACE-6', createMeta([ROUTES.list, SESSION_ROUTES.create, FEATURES_ROUTE]), async (ctx) => {
  const { project, world } = await openWorld(ctx, { manifest: 'spaces' });
  const params = { projectId: project.id };
  try {
    await world.setFeature('channels', true);
    await world.fund();
    await ctx.step('create without space_id (flag on) → 201 in no space (never #general), private by default, no first_prompt', async () => {
      await generalSpaceId(world, project.id);
      const r = await world.owner.post(SESSIONS, { initial_prompt: 'ke2e: noop' }, { params });
      r.status(201);
      ctx.track('session', r.json<Session>().session_id, { projectId: project.id });
      r.body().has('$.space_id', null).has('$.visibility', 'private').has('$.first_prompt', null);
    });
  } finally {
    await world.close();
  }
});

flow('SPACE-7', flowMeta('spaces', [ROUTES.create, ROUTES.update, ROUTES.dm, SESSION_ROUTES.create, FEATURES_ROUTE], { timeoutMs: 120_000 }), async (ctx) => {
  const { team, project, world } = await openWorld(ctx, { manifest: 'spaces' });
  const params = { projectId: project.id };
  try {
    await world.setFeature('channels', true);
    await world.fund();
    const member = await team.addMember('member');
    await team.grantProjectRole(project.id, member.userId!, 'member');
    await world.grantRun('kortix', member);
    const memberDmId = (await ctx.client.as(member).post(DM, { agent_name: 'kortix' }, { params })).status(200).json<Space>().space_id;
    const archivedId = (await world.owner.post(SPACES, { name: 'Old Channel' }, { params })).status(201).json<Space>().space_id;
    (await world.owner.patch(SPACE, { archived: true }, { params: { ...params, spaceId: archivedId } })).status(200);

    await ctx.step('space_id never routes a create: another member’s DM, an archived channel or an unknown id is ignored (201, or the local profile’s no-model 409), never 404 space_not_found', async () => {
      for (const spaceId of [memberDmId, archivedId, randomUUID()]) {
        const r = await world.owner.post(SESSIONS, { space_id: spaceId, initial_prompt: 'ke2e: noop' }, { params });
        if (r.statusCode === 201) {
          ctx.track('session', r.json<Session>().session_id, { projectId: project.id });
          r.body().has('$.space_id', null);
        } else {
          // The local profile serves no model: the model check runs after the agent gates (SESS-64).
          r.status(409).body().has('$.code', 'no_model_available');
        }
      }
      const { rows } = await world.db.query('SELECT 1 FROM kortix.project_sessions WHERE project_id = $1 AND space_id IS NOT NULL', [project.id]);
      if (rows.length !== 0) throw new Error(`${rows.length} session(s) were filed into a space`);
    });
  } finally {
    await world.close();
  }
});

flow('SPACE-8', createMeta([SESSION_ROUTES.create]), async (ctx) => {
  const { project, world } = await openWorld(ctx, { manifest: 'spaces' });
  const params = { projectId: project.id };
  try {
    await world.fund();
    await ctx.step('flag off: space_id in the body is ignored → 201 with space_id null and no first_prompt', async () => {
      const r = await world.owner.post(SESSIONS, { space_id: randomUUID(), initial_prompt: 'ke2e: noop' }, { params });
      r.status(201);
      ctx.track('session', r.json<Session>().session_id, { projectId: project.id });
      r.body().has('$.space_id', null).has('$.first_prompt', null).has('$.visibility', 'private');
    });
  } finally {
    await world.close();
  }
});

flow('SPACE-9', flowMeta('spaces', [ROUTES.list, SESSION_ROUTES.list, FEATURES_ROUTE], { timeoutMs: 120_000 }), async (ctx) => {
  const { team, project, world } = await openWorld(ctx);
  const params = { projectId: project.id };
  try {
    const memberA = await team.addMember('member');
    await team.grantProjectRole(project.id, memberA.userId!, 'member');
    const ownerPrivate = [await insertSession(world, world.ownerUserId, 'private'), await insertSession(world, world.ownerUserId, 'private')];
    const aPrivate = await insertSession(world, memberA.userId!, 'private');
    const aShared = await insertSession(world, memberA.userId!, 'project');
    const unfiled = async () =>
      (await world.db.query<{ n: number }>('SELECT count(*)::int AS n FROM kortix.project_sessions WHERE project_id = $1 AND space_id IS NULL', [project.id])).rows[0]!.n;

    await ctx.step('flag off: 4 sessions in no space; ?space_id= with a UUID or not is ignored (the owner’s normal list)', async () => {
      if ((await unfiled()) !== 4) throw new Error(`expected 4 sessions in no space, found ${await unfiled()}`);
      for (const query of [`?space_id=${randomUUID()}`, '?space_id=not-a-uuid']) {
        const ids = await listedSessions(world.owner, project.id, query);
        for (const id of [...ownerPrivate, aShared]) if (!ids.includes(id)) throw new Error(`flag off: ${query} changed the list`);
      }
    });

    await ctx.step('turn the flag on → #general exists and every session stays in no space', async () => {
      await world.setFeature('channels', true);
      await generalSpaceId(world, project.id);
      for (const deadline = Date.now() + 3_000; Date.now() < deadline; await Bun.sleep(250)) {
        if ((await unfiled()) !== 4) throw new Error('the toggle filed a session into a space');
      }
    });

    await ctx.step('flag on: ?space_id= is ignored too (no 400), and the visibility rules hold: a private session stays its owner’s alone', async () => {
      const sorted = (ids: string[]) => [...ids].sort().join(',');
      const generalId = await generalSpaceId(world, project.id);
      for (const query of [`?space_id=${generalId}`, '?space_id=not-a-uuid', '']) {
        const owner = await listedSessions(world.owner, project.id, query);
        if (sorted(owner) !== sorted([...ownerPrivate, aShared])) throw new Error(`owner lists ${owner.join(',')} for ${query || 'no filter'}`);
        const a = await listedSessions(ctx.client.as(memberA), project.id, query);
        if (sorted(a) !== sorted([aPrivate, aShared])) throw new Error(`member A lists ${a.join(',')} for ${query || 'no filter'}`);
      }
    });
  } finally {
    await world.close();
  }
});

flow('SPACE-12', flowMeta('spaces', [ROUTES.list, FEATURES_ROUTE], { timeoutMs: 120_000 }), async (ctx) => {
  const { project, world } = await openWorld(ctx);
  try {
    const before = await insertSession(world, world.ownerUserId, 'private');
    await world.setFeature('channels', true);
    const firstGeneral = await generalSpaceId(world, project.id);
    // #general deleted (as if the toggle effect never made it): the next list recreates it.
    await world.db.query('DELETE FROM kortix.project_spaces WHERE space_id = $1', [firstGeneral]);
    const after = await insertSession(world, world.ownerUserId, 'project');

    await ctx.step('the GET /spaces that recreates #general files no session into it', async () => {
      const general = await generalSpaceId(world, project.id);
      if (general === firstGeneral) throw new Error('#general was not recreated');
      for (const id of [before, after]) {
        const spaceId = await sessionSpaceId(world, id);
        if (spaceId !== null) throw new Error(`session ${id} was filed into ${spaceId}`);
      }
    });
  } finally {
    await world.close();
  }
});

/** A stored, journaled session log with a root thread: what a fork copies. */
async function seedSessionLog(world: AgentPrincipalsWorld, sessionId: string): Promise<void> {
  await world.db.query(
    `INSERT INTO kortix.session_logs (session_id, project_id, account_id, v, harness_current, restore_grade, record, journal_seen_at)
     VALUES ($1, $2, $3, 1, 'pi', 'full', '{}'::jsonb, now())`,
    [sessionId, world.projectId, world.accountId],
  );
  await world.db.query(
    `INSERT INTO kortix.session_log_threads (session_id, thread_id, parent_thread_id, v, record) VALUES ($1, 'root', NULL, 1, '{}'::jsonb)`,
    [sessionId],
  );
}

flow('SPACE-13', createMeta([ROUTES.list, SESSION_ROUTES.create, SESSION_ROUTES.list, 'GET /v1/projects/:projectId/sessions/:sessionId', FEATURES_ROUTE]), async (ctx) => {
  const { team, project, world } = await openWorld(ctx, { manifest: 'spaces' });
  const params = { projectId: project.id };
  try {
    await world.setFeature('channels', true);
    await world.fund();
    const general = await generalSpaceId(world, project.id);
    const member = await team.addMember('member');
    await team.grantProjectRole(project.id, member.userId!, 'member');
    const fork = async (sourceId: string, extra: Record<string, unknown> = {}) => {
      const r = await world.owner.post(SESSIONS, { fork_from_session_id: sourceId, ...extra }, { params });
      r.status(201);
      const forked = r.json<Session>();
      world.sessions.push(forked.session_id);
      return forked;
    };

    await ctx.step('a fork of a private session an old #general filed is private and in no space; another member cannot read it', async () => {
      const source = await insertSession(world, world.ownerUserId, 'private', { spaceId: general });
      await seedSessionLog(world, source);
      const forked = await fork(source);
      if (forked.space_id !== null) throw new Error(`the fork is in ${forked.space_id}, expected no space`);
      if (forked.visibility !== 'private') throw new Error(`the fork is ${forked.visibility}, expected private`);
      (await ctx.client.as(member).get(`${SESSIONS}/:sessionId`, { params: { ...params, sessionId: forked.session_id } })).status(404);
    });

    await ctx.step('a fork of a project-visible thread an old channel filed is project-visible and in no space', async () => {
      const channel = (await world.owner.post(SPACES, { name: 'Forks' }, { params })).status(201).json<Space>().space_id;
      const source = await insertSession(world, world.ownerUserId, 'project', { spaceId: channel });
      await seedSessionLog(world, source);
      const forked = await fork(source);
      if (forked.space_id !== null || forked.visibility !== 'project') {
        throw new Error(`the fork is ${forked.visibility} in ${forked.space_id}, expected project in no space`);
      }
    });

    await ctx.step('a fork that names a channel space_id lands in no space, with its source’s sharing', async () => {
      const channel = (await world.owner.post(SPACES, { name: 'Fork target' }, { params })).status(201).json<Space>().space_id;
      const source = await insertSession(world, world.ownerUserId, 'private');
      await seedSessionLog(world, source);
      const forked = await fork(source, { space_id: channel });
      if (forked.space_id !== null || forked.visibility !== 'private') {
        throw new Error(`the fork is ${forked.visibility} in ${forked.space_id}, expected private in no space`);
      }
    });
  } finally {
    await world.close();
  }
});

flow('SPACE-14', flowMeta('spaces', [...Object.values(TAB_ROUTES), FEATURES_ROUTE], { timeoutMs: 120_000 }), async (ctx) => {
  const { project, world } = await openWorld(ctx);
  const params = { projectId: project.id, spaceId: randomUUID() };
  try {
    await ctx.step('with chat off, the apps, links and pin routes → 403 feature_disabled', async () => {
      for (const r of [
        await world.owner.get(SPACE_APPS, { params }),
        await world.owner.get(SPACE_LINKS, { params }),
        await world.owner.post(SPACE_LINKS, { url: 'https://example.test' }, { params }),
        await world.owner.del(SPACE_LINK, { params: { ...params, linkId: randomUUID() } }),
        await world.owner.patch(SPACE_LINK, { pinned: true }, { params: { ...params, linkId: randomUUID() } }),
      ]) {
        r.status(403).body().has('$.code', 'feature_disabled').has('$.feature', 'channels');
      }
    });
  } finally {
    await world.close();
  }
});

/** One App of the project with one deployment made from `sourceSessionId`. */
async function insertAppDeployedFrom(world: AgentPrincipalsWorld, sourceSessionId: string, slug: string): Promise<string> {
  const { rows } = await world.db.query<{ app_id: string }>(
    `INSERT INTO kortix.apps (account_id, project_id, slug, name, route_key, created_by)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING app_id`,
    [world.accountId, world.projectId, slug, slug, randomUUID().replace(/-/g, '').slice(0, 20), world.ownerUserId],
  );
  const appId = rows[0]!.app_id;
  await world.db.query(
    `INSERT INTO kortix.app_deployments (app_id, version, source_kind, runtime_version, created_by, source_session_id)
     VALUES ($1, 1, 'static', 'ke2e', $2, $3)`,
    [appId, world.ownerUserId, sourceSessionId],
  );
  return appId;
}

flow('SPACE-15', flowMeta('spaces', [TAB_ROUTES.apps, ROUTES.create, ROUTES.dm, FEATURES_ROUTE], { timeoutMs: 120_000 }), async (ctx) => {
  const { project, world } = await openWorld(ctx, { manifest: 'spaces' });
  const params = { projectId: project.id };
  try {
    await world.setFeature('channels', true);
    const general = await generalSpaceId(world, project.id);
    const channel = (await world.owner.post(SPACES, { name: 'Builds' }, { params })).status(201).json<Space>().space_id;
    const appIds: string[] = [];

    await ctx.step('a channel with no App deployed from its threads lists none', async () => {
      (await world.owner.get(SPACE_APPS, { params: { ...params, spaceId: channel } })).status(200).body().has('$.apps.length', 0);
    });

    await ctx.step('an App deployed from a channel thread lists in that channel only; one from #general does not', async () => {
      const inChannel = await insertAppDeployedFrom(world, await insertSession(world, world.ownerUserId, 'project', { spaceId: channel }), 'ke2e-channel-app');
      const inGeneral = await insertAppDeployedFrom(world, await insertSession(world, world.ownerUserId, 'project', { spaceId: general }), 'ke2e-general-app');
      appIds.push(inChannel, inGeneral);
      (await world.owner.get(SPACE_APPS, { params: { ...params, spaceId: channel } }))
        .status(200).body().has('$.apps.length', 1).has('$.apps[0].app_id', inChannel);
      (await world.owner.get(SPACE_APPS, { params: { ...params, spaceId: general } }))
        .status(200).body().has('$.apps.length', 1).has('$.apps[0].app_id', inGeneral);
    });

    await ctx.step('a DM, an unknown id and a malformed id → 404 space_not_found', async () => {
      const dm = (await world.owner.post(DM, { agent_name: 'kortix' }, { params })).status(200).json<Space>().space_id;
      for (const spaceId of [dm, randomUUID(), 'not-a-uuid']) {
        (await world.owner.get(SPACE_APPS, { params: { ...params, spaceId } })).status(404).body().has('$.code', 'space_not_found');
      }
    });

    await world.db.query('DELETE FROM kortix.apps WHERE app_id = ANY($1::uuid[])', [appIds]);
  } finally {
    await world.close();
  }
});

flow('SPACE-16', flowMeta('spaces', [TAB_ROUTES.links, TAB_ROUTES.addLink, TAB_ROUTES.removeLink, ROUTES.create, ROUTES.update, FEATURES_ROUTE], { timeoutMs: 120_000 }), async (ctx) => {
  const { team, project, world } = await openWorld(ctx);
  const params = { projectId: project.id };
  try {
    await world.setFeature('channels', true);
    const channel = (await world.owner.post(SPACES, { name: 'Research' }, { params })).status(201).json<Space>().space_id;
    const at = { ...params, spaceId: channel };
    const member = await team.addMember('member');
    await team.grantProjectRole(project.id, member.userId!, 'member');
    const asMember = ctx.client.as(member);
    let ownerLink = '';
    let memberLink = '';

    await ctx.step('a member adds a link → 201 unpinned, with its url, title and creator; the owner adds one without a title', async () => {
      const r = await asMember.post(SPACE_LINKS, { url: 'https://example.test/spec', title: 'Launch spec' }, { params: at });
      r.status(201).body().schema(SpaceLinkSchema)
        .has('$.url', 'https://example.test/spec').has('$.title', 'Launch spec')
        .has('$.created_by', member.userId!).has('$.can_delete', true)
        .has('$.pinned', false).has('$.pinned_at', null);
      memberLink = r.json<{ link_id: string }>().link_id;
      const o = await world.owner.post(SPACE_LINKS, { url: 'http://example.test/board' }, { params: at });
      o.status(201).body().has('$.title', null).has('$.pinned', false);
      ownerLink = o.json<{ link_id: string }>().link_id;
    });

    await ctx.step('the list is newest first; can_delete is true for the creator and for a project manager only', async () => {
      (await world.owner.get(SPACE_LINKS, { params: at })).status(200).body().schema(SpaceLinkListSchema)
        .has('$.links.length', 2).has('$.links[0].link_id', ownerLink).has('$.links[1].link_id', memberLink)
        .has('$.links[0].can_delete', true).has('$.links[1].can_delete', true);
      (await asMember.get(SPACE_LINKS, { params: at })).status(200).body()
        .has('$.links[0].link_id', ownerLink).has('$.links[0].can_delete', false).has('$.links[1].can_delete', true);
    });

    await ctx.step('bad input → 400: not http(s), not a URL, over 2,048 characters, a title over 200, an unknown field', async () => {
      for (const body of [
        { url: 'javascript:alert(1)' },
        { url: 'ftp://example.test/file' },
        { url: 'not a url' },
        { url: `https://example.test/${'a'.repeat(2048)}` },
        { url: 'https://example.test', title: 'x'.repeat(201) },
        { url: 'https://example.test', pinned: true },
      ]) {
        (await world.owner.post(SPACE_LINKS, body, { params: at })).status(400);
      }
    });

    await ctx.step('a member who did not add the link → 403 forbidden; the link stays', async () => {
      (await asMember.del(SPACE_LINK, { params: { ...at, linkId: ownerLink } })).status(403).body().has('$.code', 'forbidden');
      (await world.owner.get(SPACE_LINKS, { params: at })).status(200).body().has('$.links.length', 2);
    });

    await ctx.step('the creator removes their link → 200; a second delete → 404 link_not_found', async () => {
      (await asMember.del(SPACE_LINK, { params: { ...at, linkId: memberLink } })).status(200).body().has('$.ok', true);
      (await asMember.del(SPACE_LINK, { params: { ...at, linkId: memberLink } })).status(404).body().has('$.code', 'link_not_found');
    });

    await ctx.step('a project manager removes another member’s link → 200', async () => {
      const r = await asMember.post(SPACE_LINKS, { url: 'https://example.test/notes' }, { params: at });
      const id = r.status(201).json<{ link_id: string }>().link_id;
      (await world.owner.del(SPACE_LINK, { params: { ...at, linkId: id } })).status(200);
      (await world.owner.get(SPACE_LINKS, { params: at })).status(200).body().has('$.links.length', 1).has('$.links[0].link_id', ownerLink);
    });

    await ctx.step('the stored url is the parsed form: a space in the path is percent-encoded', async () => {
      const r = await world.owner.post(SPACE_LINKS, { url: 'https://example.test/a b' }, { params: at });
      r.status(201).body().has('$.url', 'https://example.test/a%20b');
      (await world.owner.del(SPACE_LINK, { params: { ...at, linkId: r.json<{ link_id: string }>().link_id } })).status(200);
    });

    await ctx.step('a channel holds at most 200 added links: the 201st add → 409 link_limit', async () => {
      // 199 more added rows (source defaults to manual) beside the owner's one, written directly: 199 POSTs would only slow the flow.
      await world.db.query(
        `INSERT INTO kortix.project_space_links (space_id, project_id, url, created_by)
         SELECT $1, $2, 'https://example.test/' || n, $3 FROM generate_series(1, 199) AS n`,
        [channel, project.id, world.ownerUserId],
      );
      (await asMember.post(SPACE_LINKS, { url: 'https://example.test/one-more' }, { params: at }))
        .status(409).body().has('$.code', 'link_limit');
      await world.db.query(`DELETE FROM kortix.project_space_links WHERE space_id = $1 AND link_id <> $2`, [channel, ownerLink]);
      (await asMember.post(SPACE_LINKS, { url: 'https://example.test/after' }, { params: at })).status(201);
    });

    await ctx.step('an archived channel → 404 space_not_found on list and add', async () => {
      (await world.owner.patch(SPACE, { archived: true }, { params: at })).status(200);
      (await world.owner.get(SPACE_LINKS, { params: at })).status(404).body().has('$.code', 'space_not_found');
      (await world.owner.post(SPACE_LINKS, { url: 'https://example.test' }, { params: at })).status(404);
    });
  } finally {
    await world.close();
  }
});

// ── Triggers that post to a channel or DM (Task 10) ─────────────────────────
const TRIGGER_ROUTES = {
  list: 'GET /v1/projects/:projectId/triggers',
  create: 'POST /v1/projects/:projectId/triggers',
  update: 'PATCH /v1/projects/:projectId/triggers/:slug',
  fire: 'POST /v1/projects/:projectId/triggers/:slug/fire',
};
const TRIGGERS = '/v1/workspaces/:projectId/triggers';
const TRIGGER = '/v1/workspaces/:projectId/triggers/:slug';
type ListedTrigger = { slug: string; space_id?: string | null; session_access: { mode: string; memberIds: string[] } };

/** A daily cron trigger body; `extra` adds `space_id` or `session_access`. */
const cronTrigger = (slug: string, extra: Record<string, unknown> = {}) => ({
  name: slug,
  slug,
  type: 'cron',
  cron: '0 0 9 * * *',
  timezone: 'UTC',
  agent: 'kortix',
  prompt_template: `Post the ${slug} digest`,
  ...extra,
});

async function listedTrigger(world: AgentPrincipalsWorld, slug: string): Promise<ListedTrigger> {
  const r = await world.owner.get(TRIGGERS, { params: { projectId: world.projectId } });
  const found = r.status(200).json<{ triggers: ListedTrigger[] }>().triggers.find((t) => t.slug === slug);
  if (!found) throw new Error(`trigger ${slug} is not listed`);
  return found;
}

async function storedTriggerSpace(world: AgentPrincipalsWorld, slug: string): Promise<string | null> {
  const { rows } = await world.db.query<{ space_id: string | null }>(
    'SELECT space_id FROM kortix.project_trigger_runtime WHERE project_id = $1 AND slug = $2',
    [world.projectId, slug],
  );
  return rows[0]?.space_id ?? null;
}

flow(
  'SPACE-18',
  flowMeta('spaces', [TRIGGER_ROUTES.list, TRIGGER_ROUTES.create, TRIGGER_ROUTES.update, ROUTES.create, ROUTES.dm, FEATURES_ROUTE], { timeoutMs: 120_000 }),
  async (ctx) => {
    const { team, project, world } = await openWorld(ctx, { manifest: 'spaces' });
    const params = { projectId: project.id };
    try {
      await world.setFeature('channels', true);
      await generalSpaceId(world, project.id); // creates #general
      const channel = (await world.owner.post(SPACES, { name: 'Ops' }, { params })).status(201).json<Space>().space_id;

      await ctx.step('a trigger create that names a channel, an unknown id or a non-string space_id → 201; nothing is stored, the list says null, the sharing defaults to private', async () => {
        for (const [slug, spaceId] of [['ops-digest', channel], ['unknown-space', randomUUID()], ['bad-space', 5]] as const) {
          (await world.owner.post(TRIGGERS, cronTrigger(slug, { space_id: spaceId }), { params })).status(201);
          if ((await storedTriggerSpace(world, slug)) !== null) throw new Error(`${slug}: a space was stored`);
          const listed = await listedTrigger(world, slug);
          if (listed.space_id !== null) throw new Error(`${slug}: space_id listed as ${listed.space_id}`);
          if (listed.session_access.mode !== 'private') throw new Error(`${slug}: session_access is ${listed.session_access.mode}`);
        }
      });

      await ctx.step('a PATCH naming a channel stores nothing; space_id null clears a space stored before channels v2', async () => {
        (await world.owner.patch(TRIGGER, { space_id: channel }, { params: { ...params, slug: 'ops-digest' } })).status(200);
        if ((await storedTriggerSpace(world, 'ops-digest')) !== null) throw new Error('a PATCH stored the channel');
        await world.db.query('UPDATE kortix.project_trigger_runtime SET space_id = $3 WHERE project_id = $1 AND slug = $2', [project.id, 'ops-digest', channel]);
        (await world.owner.patch(TRIGGER, { space_id: null }, { params: { ...params, slug: 'ops-digest' } })).status(200);
        if ((await storedTriggerSpace(world, 'ops-digest')) !== null) throw new Error('space_id null did not clear the legacy space');
      });

      await ctx.step('a trigger stored on the owner’s DM before channels v2 stays guarded: a manager’s edit → 403 space_forbidden, on/off → 200; a sharing PATCH keeps it DM-only', async () => {
        const dm = (await world.owner.post(DM, { agent_name: 'kortix' }, { params })).status(200).json<Space>().space_id;
        (await world.owner.post(TRIGGERS, cronTrigger('dm-digest'), { params })).status(201);
        await world.db.query('UPDATE kortix.project_trigger_runtime SET space_id = $3 WHERE project_id = $1 AND slug = $2', [project.id, 'dm-digest', dm]);
        const manager = await team.addMember('member');
        await team.grantProjectRole(project.id, manager.userId!, 'manager');
        const asManager = ctx.client.as(manager);
        (await asManager.patch(TRIGGER, { prompt_template: 'Post elsewhere' }, { params: { ...params, slug: 'dm-digest' } }))
          .status(403).body().has('$.code', 'space_forbidden');
        (await asManager.patch(TRIGGER, { enabled: false }, { params: { ...params, slug: 'dm-digest' } })).status(200);
        (await world.owner.patch(TRIGGER, { session_access: { mode: 'project' } }, { params: { ...params, slug: 'dm-digest' } })).status(200);
        const listed = await listedTrigger(world, 'dm-digest');
        if (listed.session_access.mode !== 'members' || listed.session_access.memberIds.join() !== world.ownerUserId) {
          throw new Error(`a PATCH widened a DM trigger: ${JSON.stringify(listed.session_access)}`);
        }
      });
    } finally {
      await world.close();
    }
  },
);

type Link = {
  link_id: string;
  url: string;
  source: string;
  pinned: boolean;
  pinned_by_name: string | null;
  session_id: string | null;
  created_by: string | null;
};

flow(
  'SPACE-20',
  flowMeta('spaces', [TAB_ROUTES.links, TAB_ROUTES.addLink, TAB_ROUTES.pinLink, ROUTES.create, FEATURES_ROUTE], { timeoutMs: 120_000 }),
  async (ctx) => {
    const { team, project, world } = await openWorld(ctx, { manifest: 'spaces' });
    const params = { projectId: project.id };
    try {
      await world.setFeature('channels', true);
      const channel = (await world.owner.post(SPACES, { name: 'Shared links' }, { params })).status(201).json<Space>().space_id;
      const at = { ...params, spaceId: channel };
      const thread = await insertSession(world, world.ownerUserId, 'project', { spaceId: channel });
      const member = await team.addMember('member');
      await team.grantProjectRole(project.id, member.userId!, 'member');
      const asMember = ctx.client.as(member);
      const links = async () => (await world.owner.get(SPACE_LINKS, { params: at })).status(200).json<{ links: Link[] }>().links;
      const byUrl = (rows: Link[], url: string) => rows.find((l) => l.url === url);
      const PLAN = 'https://example.test/launch-plan';
      const DOC = 'https://example.test/doc';

      await ctx.step('links collected from a thread before channels v2 list as source message, unpinned, pointing at the thread', async () => {
        await world.db.query(
          `INSERT INTO kortix.project_space_links (space_id, project_id, url, created_by, pinned, source, session_id)
           SELECT $1, $2, u, $3, false, 'message', $4 FROM unnest($5::text[]) AS u`,
          [channel, project.id, world.ownerUserId, thread, [PLAN, DOC]],
        );
        const r = (await world.owner.get(SPACE_LINKS, { params: at })).status(200);
        r.body().schema(SpaceLinkListSchema);
        for (const url of [PLAN, DOC]) {
          const link = byUrl(await links(), url);
          if (!link || link.source !== 'message' || link.pinned || link.session_id !== thread) throw new Error(`unexpected collected link ${JSON.stringify(link)}`);
        }
      });

      await ctx.step('a member pins it → 200 { link } pinned with pinned_by_name; unpinning returns it to the shared links', async () => {
        const id = byUrl(await links(), PLAN)!.link_id;
        const pinned = await asMember.patch(SPACE_LINK, { pinned: true }, { params: { ...at, linkId: id } });
        pinned.status(200).body().schema(SpaceLinkPinResultSchema).has('$.link.pinned', true).has('$.link.source', 'message');
        if (!pinned.json<{ link: Link }>().link.pinned_by_name) throw new Error('a pinned link names no pinner');
        if (!byUrl(await links(), PLAN)!.pinned) throw new Error('the pin did not persist');
        (await asMember.patch(SPACE_LINK, { pinned: false }, { params: { ...at, linkId: id } }))
          .status(200).body().has('$.link.pinned', false).has('$.link.pinned_by_name', null);
        const after = byUrl(await links(), PLAN);
        if (!after || after.pinned) throw new Error('an unpinned collected link left the list or stayed pinned');
      });

      await ctx.step('an added link is unpinned, manual and listed; any member pins it, and unpinning it keeps it listed', async () => {
        const added = (await world.owner.post(SPACE_LINKS, { url: 'https://example.test/brand' }, { params: at })).status(201);
        added.body().has('$.pinned', false).has('$.source', 'manual').has('$.session_id', null).has('$.created_by', world.ownerUserId);
        const id = added.json<Link>().link_id;
        const listed = (await links()).find((l) => l.link_id === id);
        if (!listed || listed.pinned) throw new Error(`an added link is not listed unpinned: ${JSON.stringify(listed)}`);
        (await asMember.patch(SPACE_LINK, { pinned: true }, { params: { ...at, linkId: id } })).status(200).body().has('$.link.pinned', true);
        (await asMember.patch(SPACE_LINK, { pinned: false }, { params: { ...at, linkId: id } }))
          .status(200).body().has('$.link.pinned', false).has('$.link.link_id', id);
        const after = (await links()).find((l) => l.link_id === id);
        if (!after || after.pinned) throw new Error('an unpinned added link left the list or stayed pinned');
      });

      await ctx.step('adding an address the channel already collected takes the new title on that row, unpinned, not a second one', async () => {
        const r = await world.owner.post(SPACE_LINKS, { url: DOC, title: 'The doc' }, { params: at });
        r.status(201).body().has('$.pinned', false).has('$.source', 'message').has('$.title', 'The doc');
        if ((await links()).filter((l) => l.url === DOC).length !== 1) throw new Error('the add duplicated a collected link');
      });

      await ctx.step('bad pin input → 400; an unknown or malformed link id → 404 link_not_found', async () => {
        const id = byUrl(await links(), PLAN)!.link_id;
        (await world.owner.patch(SPACE_LINK, { pinned: 'yes' }, { params: { ...at, linkId: id } })).status(400);
        (await world.owner.patch(SPACE_LINK, {}, { params: { ...at, linkId: id } })).status(400);
        for (const linkId of [randomUUID(), 'not-a-uuid']) {
          (await world.owner.patch(SPACE_LINK, { pinned: true }, { params: { ...at, linkId } })).status(404).body().has('$.code', 'link_not_found');
        }
      });

      await ctx.step('with 200 pinned links, pinning one more → 409 link_limit', async () => {
        const id = byUrl(await links(), PLAN)!.link_id;
        // Nothing else is pinned here: 200 pinned rows, written directly.
        await world.db.query(
          `INSERT INTO kortix.project_space_links (space_id, project_id, url, created_by, pinned)
           SELECT $1, $2, 'https://example.test/pinned-' || n, $3, true FROM generate_series(1, 200) AS n`,
          [channel, project.id, world.ownerUserId],
        );
        (await world.owner.patch(SPACE_LINK, { pinned: true }, { params: { ...at, linkId: id } })).status(409).body().has('$.code', 'link_limit');
        await world.db.query(`DELETE FROM kortix.project_space_links WHERE space_id = $1 AND url LIKE 'https://example.test/pinned-%'`, [channel]);
      });
    } finally {
      await world.close();
    }
  },
);

/**
 * Link titles fetched in the background (job `link-unfurl`). Every fetch goes
 * through the egress guard, which refuses loopback, private, link-local and
 * metadata addresses after DNS. A local fixture page is therefore never
 * fetchable, so this flow proves only the refused path. The titled path
 * (`og:title` → `display_title`) would need a public page and the open
 * internet, which no flow capability declares: `parseLinkMeta` and
 * `fetchLinkMeta` are pinned by apps/api/src/projects/lib/link-unfurl.test.ts.
 */
flow('SPACE-21', flowMeta('spaces', [TAB_ROUTES.links, TAB_ROUTES.addLink, ROUTES.create, FEATURES_ROUTE], { timeoutMs: 120_000 }), async (ctx) => {
  const { project, world } = await openWorld(ctx);
  const params = { projectId: project.id };
  try {
    await world.setFeature('channels', true);
    const channel = (await world.owner.post(SPACES, { name: 'Unfurl' }, { params })).status(201).json<Space>().space_id;
    const at = { ...params, spaceId: channel };
    type Row = { link_id: string; fetched_title: string | null; site_name: string | null; icon_url: string | null; fetched_at: Date | null; fetch_failed_at: Date | null };
    const PRIVATE = [
      { url: 'http://localhost/launch-notes', display: 'launch-notes' },
      { url: 'http://10.0.0.5/board', title: 'Ops board', display: 'Ops board' },
      { url: 'http://169.254.169.254/latest/meta-data/', display: 'latest/meta-data' },
    ];
    const ids: string[] = [];

    await ctx.step('the owner adds 3 links on private addresses (localhost, 10.0.0.5, the metadata address) → 201 each, with no fetched title yet', async () => {
      for (const link of PRIVATE) {
        const r = await world.owner.post(SPACE_LINKS, link.title ? { url: link.url, title: link.title } : { url: link.url }, { params: at });
        r.status(201).body().schema(SpaceLinkSchema).has('$.site_name', null).has('$.icon_url', null);
        ids.push(r.json<{ link_id: string }>().link_id);
      }
    });

    await ctx.step('the background job refuses each address: fetch_failed_at is set, and no title, site name, icon or fetched_at is stored (bounded wait, 30 s)', async () => {
      const rows = await waitFor(
        async () =>
          (
            await world.db.query<Row>(
              'SELECT link_id, fetched_title, site_name, icon_url, fetched_at, fetch_failed_at FROM kortix.project_space_links WHERE link_id = ANY($1::uuid[])',
              [ids],
            )
          ).rows,
        {
          until: (found) => found.length === ids.length && found.every((row) => row.fetch_failed_at !== null),
          timeoutMs: 30_000,
          intervalMs: 250,
          description: 'the link-unfurl job to record a refused fetch for every link',
        },
      );
      for (const row of rows) {
        if (row.fetched_title !== null || row.site_name !== null || row.icon_url !== null || row.fetched_at !== null) {
          throw new Error(`a refused address stored fetched values: ${JSON.stringify(row)}`);
        }
      }
    });

    await ctx.step('GET links → display_title is the member title, else the decoded path; site_name and icon_url stay null', async () => {
      const links = (await world.owner.get(SPACE_LINKS, { params: at })).status(200).json<{ links: { link_id: string; display_title: string; site_name: string | null; icon_url: string | null }[] }>().links;
      PRIVATE.forEach((link, i) => {
        const row = links.find((l) => l.link_id === ids[i]);
        if (!row || row.display_title !== link.display || row.site_name !== null || row.icon_url !== null) {
          throw new Error(`${link.url}: expected display_title ${link.display}, got ${JSON.stringify(row)}`);
        }
      });
    });
  } finally {
    await world.close();
  }
});

const TWO_AGENT_MANIFEST =
  'project:\n  name: ke2e-spaces\ndefault_agent: kortix\nagents:\n  kortix:\n    mode: primary\n    kortix_permissions: all\n  writer:\n    mode: primary\n    kortix_permissions: all\n  nightly:\n    kortix_permissions: all\n';

flow('SPACE-22', flowMeta('spaces', [ROUTES.list, ROUTES.create, ROUTES.update, ROUTES.dm, ROUTES.activity, FEATURES_ROUTE], { timeoutMs: 120_000 }), async (ctx) => {
  const { team, project, world } = await openWorld(ctx);
  const params = { projectId: project.id };
  try {
    await world.writeManifest(TWO_AGENT_MANIFEST, 'ke2e: two agents');
    await world.setFeature('channels', true);
    let channelId = '';

    await ctx.step('a new channel and #general have no agent list: agents []', async () => {
      const r = await world.owner.post(SPACES, { name: 'Marketing' }, { params });
      r.status(201).body().schema(SpaceSchema).has('$.agents', []);
      channelId = r.json<Space>().space_id;
      (await world.owner.get(SPACES, { params })).status(200).body().has('$.spaces[0].slug', 'general').has('$.spaces[0].agents', []);
    });

    await ctx.step('PATCH {agents: [writer, kortix]} → 200 in that order (writer is the default), and GET /spaces reads it back', async () => {
      (await world.owner.patch(SPACE, { agents: ['writer', 'kortix'] }, { params: { ...params, spaceId: channelId } }))
        .status(200).body().schema(SpaceSchema).has('$.agents', ['writer', 'kortix']);
      const listed = (await world.owner.get(SPACES, { params })).json<{ spaces: (Space & { agents: string[] })[] }>().spaces;
      const agents = listed.find((s) => s.space_id === channelId)?.agents;
      if (JSON.stringify(agents) !== JSON.stringify(['writer', 'kortix'])) throw new Error(`listed agents ${JSON.stringify(agents)}`);
    });

    await ctx.step('make kortix the default (move it first), then remove writer → [kortix]; a rename keeps the list', async () => {
      (await world.owner.patch(SPACE, { agents: ['kortix', 'writer'] }, { params: { ...params, spaceId: channelId } }))
        .status(200).body().has('$.agents', ['kortix', 'writer']);
      (await world.owner.patch(SPACE, { agents: ['kortix'] }, { params: { ...params, spaceId: channelId } }))
        .status(200).body().has('$.agents', ['kortix']);
      (await world.owner.patch(SPACE, { name: 'Marketing Team' }, { params: { ...params, spaceId: channelId } }))
        .status(200).body().has('$.agents', ['kortix']);
    });

    await ctx.step('an agent the project does not have, the `default` placeholder, a repeated name or an agent people do not call (no `mode: primary`) → 400 invalid_agents, list unchanged', async () => {
      for (const agents of [['no-such-agent'], ['default'], ['kortix', 'kortix'], ['nightly']]) {
        (await world.owner.patch(SPACE, { agents }, { params: { ...params, spaceId: channelId } }))
          .status(400).body().has('$.code', 'invalid_agents');
      }
      const refused = await world.owner.patch(SPACE, { agents: ['nightly'] }, { params: { ...params, spaceId: channelId } });
      if (!refused.json<{ error: string }>().error.includes('mode: primary')) throw new Error('the refusal does not name mode: primary');
      (await world.owner.patch(SPACE, { agents: [''] }, { params: { ...params, spaceId: channelId } })).status(400);
      const { rows } = await world.db.query<{ agents: string[] }>('SELECT agents FROM kortix.project_spaces WHERE space_id = $1', [channelId]);
      if (JSON.stringify(rows[0]?.agents) !== JSON.stringify(['kortix'])) throw new Error(`stored agents ${JSON.stringify(rows[0]?.agents)}`);
    });

    await ctx.step('a member who did not create the channel → 403 forbidden and the list stays; agents [] clears it', async () => {
      const member = await team.addMember('member');
      await team.grantProjectRole(project.id, member.userId!, 'member');
      (await ctx.client.as(member).patch(SPACE, { agents: ['writer'] }, { params: { ...params, spaceId: channelId } }))
        .status(403).body().has('$.code', 'forbidden');
      (await world.owner.patch(SPACE, { agents: [] }, { params: { ...params, spaceId: channelId } }))
        .status(200).body().has('$.agents', []);
    });

    await ctx.step('GET activity → one line per agent change, newest first, each by the owner; refused and no-op PATCHes and the creator add none', async () => {
      type Line = { kind: string; subject: { kind: string; id: string }; actor: { user_id: string; name: string } | null; at: string };
      const lines = (await world.owner.get(SPACE_ACTIVITY, { params: { ...params, spaceId: channelId } })).status(200).json<{ activity: Line[] }>().activity;
      const seen = lines.map((line) => `${line.kind}:${line.subject.kind}:${line.subject.id}`);
      // Oldest first: [] → [writer, kortix] adds both; → [kortix] removes writer; → [] removes kortix.
      const expected = ['agent_added:agent:writer', 'agent_added:agent:kortix', 'agent_removed:agent:writer', 'agent_removed:agent:kortix'];
      if (JSON.stringify([...seen].sort()) !== JSON.stringify([...expected].sort())) throw new Error(`activity ${JSON.stringify(seen)}`);
      if (seen.at(-1) !== 'agent_added:agent:writer' && seen.at(-1) !== 'agent_added:agent:kortix') throw new Error(`oldest line ${seen.at(-1)}`);
      if (seen[0] !== 'agent_removed:agent:kortix') throw new Error(`newest line ${seen[0]}`);
      const sorted = [...lines].sort((a, b) => b.at.localeCompare(a.at));
      if (JSON.stringify(sorted.map((l) => l.at)) !== JSON.stringify(lines.map((l) => l.at))) throw new Error('activity is not newest first');
      if (lines.some((line) => !line.actor || line.actor.user_id !== world.ownerUserId)) throw new Error(`actors ${JSON.stringify(lines.map((l) => l.actor))}`);
    });

    await ctx.step('a DM takes no agent list → 400 dm_not_editable', async () => {
      const dm = (await world.owner.post(DM, { agent_name: 'kortix' }, { params })).status(200).json<Space>();
      (await world.owner.patch(SPACE, { agents: ['kortix'] }, { params: { ...params, spaceId: dm.space_id } }))
        .status(400).body().has('$.code', 'dm_not_editable');
    });
  } finally {
    await world.close();
  }
});

const MEMBER_ROUTES = {
  list: 'GET /v1/projects/:projectId/spaces/:spaceId/members',
  add: 'POST /v1/projects/:projectId/spaces/:spaceId/members',
  remove: 'DELETE /v1/projects/:projectId/spaces/:spaceId/members/:userId',
  join: 'POST /v1/projects/:projectId/spaces/:spaceId/join',
};
const SPACE_MEMBERS = '/v1/workspaces/:projectId/spaces/:spaceId/members';
const SPACE_MEMBER = '/v1/workspaces/:projectId/spaces/:spaceId/members/:userId';
const SPACE_JOIN = '/v1/workspaces/:projectId/spaces/:spaceId/join';
type MemberList = { members: { user_id: string; name: string; can_remove: boolean }[]; implicit: boolean; can_add: boolean };
const memberIds = (list: MemberList) => list.members.map((m) => m.user_id).sort();

flow('SPACE-23', flowMeta('spaces', [...Object.values(MEMBER_ROUTES), ROUTES.list, ROUTES.create, FEATURES_ROUTE], { timeoutMs: 120_000 }), async (ctx) => {
  const { team, project, world } = await openWorld(ctx);
  const params = { projectId: project.id };
  try {
    await world.setFeature('channels', true);
    const priya = await team.addMember('member');
    const sam = await team.addMember('member');
    // Membership is access (design.md C3): the outsider is a person outside the workspace.
    const outsider = await ctx.fixtures.user({ label: 'SPACE23-OUTSIDER' });
    await team.grantProjectRole(project.id, priya.userId!, 'member');
    await team.grantProjectRole(project.id, sam.userId!, 'member');
    const owner = world.ownerUserId;
    let channelId = '';

    await ctx.step('the owner creates #launch: the creator is its only member, is_member true', async () => {
      const r = await world.owner.post(SPACES, { name: 'Launch' }, { params });
      r.status(201).body().schema(SpaceSchema).has('$.is_member', true);
      channelId = r.json<Space>().space_id;
      (await world.owner.get(SPACE_MEMBERS, { params: { ...params, spaceId: channelId } }))
        .status(200).body().schema(SpaceMemberListSchema).has('$.members.length', 1).has('$.implicit', false).has('$.can_add', true);
    });

    await ctx.step('the owner adds two project members in one POST {user_ids} → 200 listing all three', async () => {
      const r = await world.owner.post(SPACE_MEMBERS, { user_ids: [priya.userId, sam.userId] }, { params: { ...params, spaceId: channelId } });
      r.status(200).body().schema(SpaceMemberListSchema);
      const ids = memberIds(r.json<MemberList>());
      if (JSON.stringify(ids) !== JSON.stringify([owner, priya.userId, sam.userId].sort())) throw new Error(`members ${JSON.stringify(ids)}`);
      if (r.json<MemberList>().members.some((m) => m.name.includes('@'))) throw new Error('a member name carries an email');
    });

    await ctx.step('the owner and a member read the same people', async () => {
      const a = (await world.owner.get(SPACE_MEMBERS, { params: { ...params, spaceId: channelId } })).status(200).json<MemberList>();
      const b = (await ctx.client.as(priya).get(SPACE_MEMBERS, { params: { ...params, spaceId: channelId } })).status(200).json<MemberList>();
      if (JSON.stringify(memberIds(a)) !== JSON.stringify(memberIds(b))) throw new Error('two viewers read different members');
    });

    await ctx.step('a person outside the workspace and an unknown id → 400 not_project_member; nobody is added', async () => {
      for (const id of [outsider.userId, randomUUID()]) {
        (await world.owner.post(SPACE_MEMBERS, { user_ids: [id] }, { params: { ...params, spaceId: channelId } }))
          .status(400).body().has('$.code', 'not_project_member');
      }
      const { rows } = await world.db.query('SELECT user_id FROM kortix.project_space_members WHERE space_id = $1', [channelId]);
      if (rows.length !== 3) throw new Error(`expected 3 member rows, found ${rows.length}`);
    });

    await ctx.step('a member leaves (DELETE /members/me) → 200 without them; GET /spaces then says is_member false for them', async () => {
      const r = await ctx.client.as(sam).del(SPACE_MEMBER, { params: { ...params, spaceId: channelId, userId: 'me' } });
      r.status(200).body().schema(SpaceMemberListSchema).has('$.can_add', false);
      if (memberIds(r.json<MemberList>()).includes(sam.userId!)) throw new Error('the member who left is still listed');
      const listed = (await ctx.client.as(sam).get(SPACES, { params })).status(200).json<{ spaces: (Space & { is_member: boolean })[] }>().spaces;
      if (listed.find((s) => s.space_id === channelId)?.is_member !== false) throw new Error('is_member is not false after leaving');
    });

    await ctx.step('a non-member may not add people → 403 forbidden; they join (POST /join, twice) → 200 listing them', async () => {
      (await ctx.client.as(sam).post(SPACE_MEMBERS, { user_ids: [sam.userId] }, { params: { ...params, spaceId: channelId } }))
        .status(403).body().has('$.code', 'forbidden');
      for (let i = 0; i < 2; i++) {
        const r = await ctx.client.as(sam).post(SPACE_JOIN, undefined, { params: { ...params, spaceId: channelId } });
        r.status(200).body().schema(SpaceMemberListSchema);
        if (!memberIds(r.json<MemberList>()).includes(sam.userId!)) throw new Error('the joiner is not listed');
      }
    });

    await ctx.step('a member may not remove another member (403 forbidden) nor the creator (403 creator_not_removable)', async () => {
      (await ctx.client.as(priya).del(SPACE_MEMBER, { params: { ...params, spaceId: channelId, userId: sam.userId! } }))
        .status(403).body().has('$.code', 'forbidden');
      (await ctx.client.as(priya).del(SPACE_MEMBER, { params: { ...params, spaceId: channelId, userId: owner } }))
        .status(403).body().has('$.code', 'creator_not_removable');
    });

    await ctx.step('#general lists every project member implicitly; add, join and leave → 400 default_channel', async () => {
      const general = (await world.owner.get(SPACES, { params })).json<{ spaces: Space[] }>().spaces.find((s) => s.is_default)!;
      const spaceParams = { ...params, spaceId: general.space_id };
      const list = (await ctx.client.as(sam).get(SPACE_MEMBERS, { params: spaceParams })).status(200).json<MemberList>();
      if (!list.implicit || list.can_add) throw new Error('#general is not implicit or offers add');
      if (memberIds(list).includes(outsider.userId!)) throw new Error('#general lists a person outside the workspace');
      (await world.owner.post(SPACE_MEMBERS, { user_ids: [sam.userId] }, { params: spaceParams })).status(400).body().has('$.code', 'default_channel');
      (await ctx.client.as(sam).post(SPACE_JOIN, undefined, { params: spaceParams })).status(400).body().has('$.code', 'default_channel');
      (await ctx.client.as(sam).del(SPACE_MEMBER, { params: { ...spaceParams, userId: 'me' } })).status(400).body().has('$.code', 'default_channel');
    });

    await ctx.step('a channel create with member_ids adds them; an outsider in member_ids → 400 not_project_member and no channel', async () => {
      const r = await world.owner.post(SPACES, { name: 'Design', member_ids: [priya.userId] }, { params });
      r.status(201);
      const designId = r.json<Space>().space_id;
      const list = (await world.owner.get(SPACE_MEMBERS, { params: { ...params, spaceId: designId } })).status(200).json<MemberList>();
      if (JSON.stringify(memberIds(list)) !== JSON.stringify([owner, priya.userId].sort())) throw new Error(`design members ${JSON.stringify(memberIds(list))}`);
      (await world.owner.post(SPACES, { name: 'Leaky', member_ids: [outsider.userId] }, { params }))
        .status(400).body().has('$.code', 'not_project_member');
      const { rows } = await world.db.query(`SELECT 1 FROM kortix.project_spaces WHERE project_id = $1 AND slug = 'leaky'`, [project.id]);
      if (rows.length !== 0) throw new Error('a refused create made a channel');
    });
  } finally {
    await world.close();
  }
});
