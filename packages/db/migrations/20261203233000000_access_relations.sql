-- Migration: access_relations
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- The relations of the access model (.agents/skills/learnings/work/access-control/)
-- as object grants, the way folder grants already are: one
-- `kortix.role_assignments` row per (subject, relation, object), with a system
-- role that carries no permissions. `agent-user` stays the `user` relation.
--
--   resource-editor     the subject changes the object (an agent: its config)
--   resource-owner      the subject manages the object and who has access
--   workspace-git-admin on object type `workspace`: pushes the default branch
--
-- An editor or owner row is not an audience grant: readers that decide who may
-- USE an object skip these roles (iam/authorize.ts loadObjectGrants).
--
-- backfill-safe: kortix.object_policies and kortix.roles get one and three seed
-- rows; both are read through long-TTL memos and written only by migrations and
-- the roles admin page, so no writer queues behind the inserts. ON CONFLICT /
-- NOT EXISTS.

INSERT INTO kortix.object_policies (object_type, unscoped_default_for_member, description) VALUES
  ('workspace', 'closed', 'The workspace itself. A grant on it is a workspace-wide relation, such as pushing the default branch.')
ON CONFLICT (object_type) DO NOTHING;

INSERT INTO kortix.roles (account_id, key, name, description, scope_type, is_system)
SELECT * FROM (VALUES
  (NULL::uuid, 'resource-editor',     'Editor',            'Object grant: change the object (an agent: its configuration).',        'project', true),
  (NULL::uuid, 'resource-owner',      'Owner',             'Object grant: change the object and decide who has access to it.',     'project', true),
  (NULL::uuid, 'workspace-git-admin', 'Push main branch',  'Grant on the workspace: push straight to the default branch.',         'project', true)
) AS v(account_id, key, name, description, scope_type, is_system)
WHERE NOT EXISTS (
  SELECT 1 FROM kortix.roles r
   WHERE r.account_id IS NULL AND r.key = v.key AND r.scope_type = v.scope_type
);
