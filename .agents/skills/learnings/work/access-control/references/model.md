# The access model (detail)

Part of [`../README.md`](../README.md), section 3. The schema is written in
OpenFGA's DSL so that moving to an OpenFGA server later is mechanical; the
in-house implementation reads the same model from `packages/access` and
evolves today's engine (`apps/api/src/iam/authorize.ts`, `role_assignments`)
rather than adding a store next to it.

## 1. Subjects

| Subject | Written as | Notes |
|---|---|---|
| person | `user:<user_id>` | |
| group | `group:<group_id>#member` | SSO and SCIM groups included |
| agent | `agent:<workspace_id>/<name>` | the name from `kortix.yaml` |
| all members | `workspace:<id>#member` | a userset: "everyone in the workspace" |

A session, a key and a trigger run are not subjects. They resolve to a
subject plus a delegator (section 5). One exception: the `session` type's
`token_owner` and `in_channel_view` name `session:<id>`, because a session
token opens its own session and the ones it spawned, not every session of its
agent (`agentSessionStanding`).

## 2. Schema

```
model
  schema 1.1

type user
type group
  relations
    define member: [user, group#member]

type account
  relations
    define owner: [user]
    define admin: [user, group#member] or owner
    define member: [user, group#member] or admin

type workspace
  relations
    define account: [account]
    define admin: [user, group#member, agent] or admin from account
    define member: [user, group#member] or admin
    define agent: [agent]    # the agents at work in the workspace: a session-bound credential checks as one
    define git_admin: [user, group#member, agent] or admin
    # "all of a kind": a grant on every resource of a type in the workspace
    define agent_editor: [user, group#member, agent, workspace#member] or admin
    define agent_user: [user, group#member, agent, workspace#member] or agent_editor
    define skill_editor: [user, group#member, agent, workspace#member] or admin
    define skill_user: [user, group#member, agent, workspace#member] or skill_editor
    define secret_user: [user, group#member, agent] or admin
    define connection_user: [user, group#member, agent, workspace#member] or admin
    define creator: [user, group#member, agent, workspace#member] or admin
    # project.artifact.manage: changes how any artifact the subject can view is shared
    define artifact_manager: [user, group#member, agent] or admin
    define session_manager: [user, group#member, agent] or admin
    define can_view: member or admin
    define can_administer: admin
    define can_push_default_branch: git_admin

type agent
  relations
    define workspace: [workspace]
    define self: [agent]
    define owner: [user]
    define editor: [user, group#member, agent] or owner or self or agent_editor from workspace
    define user: [user, group#member, agent, workspace#member] or editor or agent_user from workspace
    define can_use: user
    define can_edit: editor
    define can_manage: owner or admin from workspace

type skill
  relations
    define workspace: [workspace]
    define owner: [user, agent]
    define editor: [user, group#member, agent] or owner or skill_editor from workspace
    define user: [user, group#member, agent, workspace#member] or editor or skill_user from workspace
    define can_use: user
    define can_edit: editor
    define can_manage: owner or admin from workspace

type trigger
  relations
    define agent: [agent]
    define owner: [user, agent]
    define editor: [user, group#member, agent] or owner or editor from agent
    define reader: [user, group#member, agent, workspace#member] or editor   # who reads its run sessions
    define can_fire: editor or user from agent
    define can_edit: editor
    define can_manage: owner or can_manage from agent

type secret
  relations
    define workspace: [workspace]
    define owner: [user]
    define user: [user, group#member, agent, workspace#member] or owner or secret_user from workspace  # no audience row = workspace#member
    define can_use: user
    define can_edit: owner or admin from workspace
    define can_manage: owner or admin from workspace

type connection          # one connector account
  relations
    define workspace: [workspace]
    define owner: [user]
    define user: [user, group#member, agent, workspace#member] or owner or connection_user from workspace
    define can_use: user
    define can_manage: owner or admin from workspace

type folder              # Drive folders today; config paths after volume-first
  relations
    define parent: [folder, workspace]
    define owner: [user, agent]
    define editor: [user, group#member, agent] or owner or editor from parent or admin from parent
    define viewer: [user, group#member, agent, workspace#member] or editor or viewer from parent
    define can_view: viewer
    define can_edit: editor
    define can_manage: owner or admin from parent

type channel
  relations
    define workspace: [workspace]
    define member: [user, group#member, agent]
    define manager: [user] or admin from workspace
    define viewer: [workspace#member, workspace#agent] or member    # public channel: both usersets are written as tuples
    define can_view: viewer
    define can_post: member
    define can_manage: manager

type session              # project_sessions; decided by apps/api/src/access/session-model.ts
  relations
    define workspace: [workspace]
    define owner: [user, agent]                               # created_by
    define viewer: [user, group#member, workspace#member] or owner   # restricted: grant rows; project-wide: workspace#member
    define token_owner: [session]                             # the session itself and its spawner
    define trigger_run_of: [workspace]                        # a trigger's run
    define trigger_reader: session_manager from trigger_run_of
    define unowned_in: [workspace]                            # created_by is a service account or empty
    define overseer: [user]                                   # account admins while admins_see_all_sessions is on
    define in_channel_view: [user, session]                   # the caller sees the session's channel
    define can_view: overseer or (in_channel_view and (viewer or token_owner or trigger_reader))
    define can_manage: owner or session_manager from workspace
    define can_share: owner or session_manager from unowned_in

type app
  relations
    define workspace: [workspace]
    define owner: [user, agent]
    define user: [user, group#member, agent, workspace#member] or owner
    define can_use: user
    define can_edit: owner or admin from workspace

type artifact
  relations
    define workspace: [workspace]
    define owner: [user, agent]
    # visibility `project` or `public`: viewer@workspace#member; shared_with_user_ids: one viewer@user each
    define viewer: [user, group#member, agent, workspace#member] or owner
    define can_view: viewer
    # in-house: the decider checks can_view as well (packages/access has no intersection)
    define can_manage: (owner or artifact_manager from workspace) and can_view

type bot
  relations
    define workspace: [workspace]
    define owner: [user]
    define member: [user, group#member, workspace#member] or owner
    define live: [bot]                            # bot:b#live@bot:b while not archived
    define user: member from live                 # archiving deletes one tuple: nobody uses it
    define can_use: user
    define can_edit: owner or admin from workspace
```

Sessions keep their computed rules (visibility, oversight, sharing) behind the
same `authorize` function in A1–A5; they become tuples only if the computed
rules prove hard to explain. Every other type is tuples only.

## 3. Examples

```
agent:w/worker#self@agent:w/worker            # written when the agent exists: it edits itself
agent:w/sales#editor@agent:w/worker           # Worker may configure Sales
workspace:w#skill_user@agent:w/worker         # Worker may use every skill
skill:w/research#editor@agent:w/worker        # … and edit one
secret:w/STRIPE_KEY#user@agent:w/worker       # … and use one secret
connection:<id>#user@agent:w/worker           # … and one connector account
workspace:w#git_admin@user:<id>               # may push to the default branch
workspace:w#member@group:<id>#member          # an SSO group is in the workspace
```

## 4. Actions

Every operation in the catalog gets `x-kortix-resource`: the resource type
and where its id comes from in the request, next to the existing
`x-kortix-action`.

```ts
// agents.config.set
'x-kortix-resource': { type: 'agent', id: { path: 'agentName' }, permission: 'can_edit' }
// agents.create
'x-kortix-resource': { type: 'workspace', id: { path: 'workspaceId' }, permission: 'creator' }
// secrets.grant (body.agent receives the secret)
'x-kortix-resource': { type: 'secret', id: { path: 'identifier' }, permission: 'can_manage' }
```

The catalog check fails when an operation names no resource, exactly as it
fails today when one names no action.

## 5. The decision function

```ts
authorize({
  subject,          // user | agent
  onBehalfOf,       // user | null: the person running the session, the trigger owner, the key creator
  permission,       // 'can_edit' …
  resource,         // { type: 'agent', id: 'w/sales' }
  context,          // { operation, args, sessionTrust, via: 'api' | 'connector' | 'git' | 'mount' }
}) → { decision: 'allow' | 'deny' | 'ask', reason, approvers? }
```

Order:

1. **Platform policies** (code, cannot be loosened):
   - people-only operations → deny for an agent;
   - grant changes (any tuple write, rule or policy change) by an agent →
     ask; a workspace rule may deny, never allow;
   - credential mints by an agent → ask;
   - an untrusted session: no secret use, writes ask.
2. **Relations:** `check(subject, permission, resource)`. No → deny.
3. **Delegation:** when `onBehalfOf` is set, `check(onBehalfOf, …)`.
   No → ask, approvers = `can_manage` on the resource.
4. **Workspace policies** (`kortix.yaml` `policies`) and the agent's
   **per-operation exceptions** (Allow / Ask / Block, conditions on
   arguments): may turn allow into ask or deny; never deny into allow.
5. **Default policy for agents:** writes on workspace administration ask.
6. allow.

`explain` returns each step's answer with the tuple path that granted it, for
the CLI (`kortix access explain <subject> <permission> <resource>`), the
denial bodies, and the support page.

## 6. Storage: `role_assignments`, evolved

`role_assignments` already is a tuple table: `principal_type` /
`principal_id` (user, group, service_account, pending, project), `role_id`,
`scope_type` / `scope_id` (account, project), `object_type` / `object_id`
(agent, skill, secret, app, trigger, connection, folder), `expires_at`,
`granted_by`, `source`. The evolution, additive:

| Tuple part | Column | Change |
|---|---|---|
| object | `scope_*` + `object_*` | object types gain `channel`, `bot`, `workspace` as an object; `object_id` for agents is the name |
| relation | `role_id` → a relation key | system roles map to relations (`manager` → `workspace#admin`, `member` → `workspace#member`, `agent-user` → `user`, `folder-reader/-writer/-manager` → `viewer/editor/owner`); custom roles stay presets that expand into relations |
| subject | `principal_*` | an agent is its service account (exists); `workspace#member` as a userset subject (new `subject_relation` column) |
| provenance | `source`, `granted_by` | add `config` (compiled from `kortix.yaml`) with the config version as reference |

`object_policies` (today: agents and folders closed, everything else open to
members) becomes default tuples written when a workspace or resource is
created, so "open" is visible and revocable like any grant.

Config sync replaces a workspace's `source = 'config'` rows in one
transaction; API writes are single rows with an audit event (as today).

## 7. `access` in `kortix.yaml`

```yaml
agents:
  worker:
    access:
      agents: { sales: edit }          # agent:sales#editor@agent:worker
      skills: { "*": use, research: edit }
      secrets: [STRIPE_KEY]
      connections: { github: shared-bot }
      workspace: [git_admin]           # explicit; applying it asks
```

Today's `kortix_permissions`, `connectors`, `secrets`, `apps` and
`policy_sets` keys compile to the same tuples (migration.md, compatibility),
and `kortix validate --fix` rewrites them into `access`.
