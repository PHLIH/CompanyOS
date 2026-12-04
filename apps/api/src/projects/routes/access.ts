/**
 * The access API: who has which relation on which resource of a workspace,
 * for people and agents alike (.agents/skills/learnings/work/access-control/).
 *
 *   GET    /{workspaceId}/relations            the relations, by resource or by subject
 *   POST   /{workspaceId}/relations            grant one relation
 *   POST   /{workspaceId}/relations/revoke     revoke one relation
 *   POST   /{workspaceId}/relations/explain    why a subject has or lacks a permission
 */
import { createRoute, z } from '@hono/zod-openapi';
import { PROJECT_ACTIONS } from '../../iam';
import { actorOf } from '../../middleware/actor';
import { auth, errors, json } from '../../openapi';
import { explainAccess, grantAccess, listAccess, revokeAccess } from '../../access/service';
import type { AccessSubject } from '../../access/relations';
import { loadProjectForUser } from '../lib/access';
import { projectsApp } from '../lib/app';
import { workspaceIdParam } from '../../shared/route-params';

const ResourceSchema = z
  .object({
    type: z.enum(['agent', 'skill', 'trigger', 'workspace']).openapi({ description: 'The resource type.' }),
    id: z.string().min(1).max(200).openapi({ description: 'An agent name, a skill folder slug, a trigger slug, `*` for every resource of the type, or the workspace id.' }),
  })
  .openapi('AccessResource');

const SubjectSchema = z
  .discriminatedUnion('type', [
    z.object({ type: z.literal('user'), id: z.string().uuid() }),
    z.object({ type: z.literal('group'), id: z.string().uuid() }),
    z.object({ type: z.literal('agent'), id: z.string().min(1).max(200) }),
    z.object({ type: z.literal('members') }),
  ])
  .openapi('AccessSubject', { description: 'A person, a group, an agent of the workspace (by name), or every member.' });

const GrantSchema = z
  .object({
    resource: ResourceSchema,
    relation: z.string().openapi({ description: 'agent: owner | editor | user; skill, trigger: owner | editor; workspace: git_admin.' }),
    subject: SubjectSchema,
    source: z.string(),
    granted_by: z.string().nullable(),
    created_at: z.string(),
  })
  .openapi('AccessGrant');

const WriteSchema = z.object({ resource: ResourceSchema, relation: z.string().min(1).max(32), subject: SubjectSchema });

const params = z.object({ workspaceId: z.string() });

function parseFilter(query: Record<string, string>): { resource?: { type: string; id: string }; subject?: AccessSubject } {
  const filter: { resource?: { type: string; id: string }; subject?: AccessSubject } = {};
  if (query.resource) {
    const [type, ...rest] = query.resource.split(':');
    if (type && rest.length > 0) filter.resource = { type, id: rest.join(':') };
  }
  if (query.subject) {
    const [type, ...rest] = query.subject.split(':');
    if (type === 'members') filter.subject = { type: 'members' };
    else if ((type === 'user' || type === 'group' || type === 'agent') && rest.length > 0) filter.subject = { type, id: rest.join(':') };
  }
  return filter;
}

const serialize = (r: Awaited<ReturnType<typeof listAccess>>[number]) => ({
  resource: { type: r.objectType as 'agent' | 'skill' | 'trigger' | 'workspace', id: r.objectId },
  relation: r.relation,
  subject: r.subject,
  source: r.source,
  granted_by: r.grantedBy,
  created_at: r.createdAt,
});

export function registerAccessRoutes(): void {
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/relations',
      operationId: 'relations.list',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
      'x-kortix-exposure': 'agent',
      tags: ['access'],
      summary: 'List who has access to what',
      description:
        'The relations on the workspace\'s resources: who owns, edits or uses an agent, and who may push the default branch. ' +
        'Filter by `resource=agent:<name>` or `subject=user:<id>|group:<id>|agent:<name>|members`.',
      ...auth,
      request: { params, query: z.object({ resource: z.string().optional(), subject: z.string().optional() }) },
      responses: { 200: json(z.object({ grants: z.array(GrantSchema) }), 'The relations'), ...errors(404) },
    }),
    async (c) => {
      const workspaceId = workspaceIdParam(c);
      const loaded = await loadProjectForUser(c, workspaceId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      const rows = await listAccess(workspaceId, parseFilter(c.req.query()));
      return c.json({ grants: rows.map(serialize) }, 200);
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/relations',
      operationId: 'relations.grant',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
      'x-kortix-exposure': 'agent',
      tags: ['access'],
      summary: 'Grant a relation',
      description:
        'Grant `subject` the relation on `resource`. The caller must manage the resource: its owner or a workspace admin. ' +
        'An agent\'s grant always waits for a person (202). 403 `access_manage_required`, 400 `access_invalid`.',
      ...auth,
      request: { params, body: { content: { 'application/json': { schema: WriteSchema } } } },
      responses: { 200: json(z.object({ grant: GrantSchema }), 'The grant'), ...errors(400, 403, 404) },
    }),
    async (c) => {
      const workspaceId = workspaceIdParam(c);
      const loaded = await loadProjectForUser(c, workspaceId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      const body = c.req.valid('json');
      const actor = await actorOf(c, loaded.row.accountId);
      const row = await grantAccess(actor, { workspaceId, accountId: loaded.row.accountId, ...body });
      return c.json({ grant: serialize(row) }, 200);
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/relations/revoke',
      operationId: 'relations.revoke',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
      'x-kortix-exposure': 'agent',
      tags: ['access'],
      summary: 'Revoke a relation',
      description: 'Revoke `subject`\'s relation on `resource`. Same rule as granting. `revoked: false` when there was nothing to revoke.',
      ...auth,
      request: { params, body: { content: { 'application/json': { schema: WriteSchema } } } },
      responses: { 200: json(z.object({ revoked: z.boolean() }), 'Revoked'), ...errors(400, 403, 404) },
    }),
    async (c) => {
      const workspaceId = workspaceIdParam(c);
      const loaded = await loadProjectForUser(c, workspaceId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      const actor = await actorOf(c, loaded.row.accountId);
      return c.json(await revokeAccess(actor, { workspaceId, accountId: loaded.row.accountId, ...c.req.valid('json') }), 200);
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/relations/explain',
      operationId: 'relations.explain',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
      'x-kortix-exposure': 'agent',
      tags: ['access'],
      summary: 'Explain an access decision',
      description:
        'Whether `subject` has `permission` (`can_use`, `can_edit`, `can_manage`, `can_push_default_branch`) on `resource`, ' +
        'acting for `on_behalf_of` when set, and every step that decided it.',
      ...auth,
      request: {
        params,
        body: {
          content: {
            'application/json': {
              schema: z.object({
                subject: SubjectSchema,
                permission: z.string().min(1).max(64),
                resource: ResourceSchema,
                on_behalf_of: SubjectSchema.nullish(),
              }),
            },
          },
        },
      },
      responses: {
        200: json(
          z.object({
            decision: z.enum(['allow', 'deny', 'ask']),
            reason: z.string(),
            lines: z.array(z.string()),
            steps: z.array(z.object({ step: z.string(), name: z.string(), outcome: z.string(), path: z.array(z.string()).optional() })),
          }),
          'The decision',
        ),
        ...errors(400, 404),
      },
    }),
    async (c) => {
      const workspaceId = workspaceIdParam(c);
      const loaded = await loadProjectForUser(c, workspaceId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      const body = c.req.valid('json');
      const actor = await actorOf(c, loaded.row.accountId);
      const result = await explainAccess(actor, {
        workspaceId,
        accountId: loaded.row.accountId,
        subject: body.subject,
        permission: body.permission,
        resource: body.resource,
        onBehalfOf: body.on_behalf_of ?? null,
      });
      return c.json({ decision: result.decision, reason: result.reason, lines: result.lines, steps: result.steps }, 200);
    },
  );
}
