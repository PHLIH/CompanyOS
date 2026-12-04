---
title: One access model for people and agents (relationship-based, one decision function)
status: building on branch access-control (stacked on kortix-surface); A1–A4 built; A5 people built for agents, skills, triggers and config files; A5 rest and A6 open
owner: unassigned; the agent half follows PR #13290 (branch kortix-surface), volumes with the volume-first work
updated: 2026-12-04
---

# One access model for people and agents

Marko, 2026-12-03: "authorisation shit like this is a solved problem, why do
we have it all fucked up?" … "how for both humans & agents should we revamp
access control in the cleanest way possible … resource based roles/access" …
"git should basically never be touched, that's the highest level permission"
… "unless they have the WORKSPACE level git grants".

## 1. The problem

Kortix answers "may X do Y on Z?" in about 35 places
([`references/mapping.md`](references/mapping.md) lists each one, where it
lives, and what replaces it). There is a central engine, `authorize()`
(`apps/api/src/iam/authorize.ts`): roles, custom roles and object grants in
`role_assignments`, which already names an object (agent, secret,
connection, folder). Around it grew about 30 side mechanisms, one per
feature:

- **Roles name actions, not resources.** `project.agent.write` means every
  agent or none. Each need for "this one, not that one" added its own
  mechanism: resource grants, Drive folder grants, audience grants, the agent
  lists in `kortix.yaml` (`kortix_permissions`, `connectors`, `secrets`,
  `apps`), connector rules in three scopes, the agent boundary.
- **No single decision point.** Handlers ask the engine with an action
  (`loadProjectForUser` in 113 files, `assertProjectCapability` in 84,
  `authorize` in 60) and then apply their own rules (sessions, channels,
  Bots, Apps, artifacts, folders each have a decider). A new concept means
  editing them all, or one more layer on top (the agent gate of PR #13290
  is such a layer).
- **Grants live in git.** Whoever can merge `kortix.yaml` can grant, so
  merges need a non-escalation check and per-section checks, and git became a
  second enforcement path that copies the API's logic.
- **Agents hold roles as if they were people.** They are workloads acting for
  someone. Nothing limits "Worker, started by a member" to what that member
  may do (the confused-deputy problem).
- **Ask is a separate rules layer**, not an answer every check can give.

The result: four knobs decide whether one agent may edit another (role, the
tool rule, the boundary, the workspace rules), and nobody can predict the
outcome from the page.

## 2. Should we change all of it?

Yes, incrementally, behind a shadow comparison. Three reasons:

1. **Every feature pays today.** Bots, phone, channels and the vault each
   wrote their own access check. With one model a feature declares its
   resource type and relations, and the checks exist.
2. **One place to audit.** One function decides; every write path asks it;
   an explain command says why.
3. **One screen.** "Who has access to this" on a resource, "what can this
   reach" on a person or an agent.

Not changed: authentication and credential checks (Supabase sessions, SSO
and MFA, key scopes, OAuth scopes, token binding, impersonation: they ask
"is this credential valid here", not "may this subject touch this
resource"), the operation catalog, the approval and held-call machinery,
session trust as a concept, `kortix.yaml` as configuration.

Not built from scratch: `authorize()` and `role_assignments` already are a
small relationship store (subject, role, scope, optional object). The work
is to make that the only decider: relations instead of action lists, every
resource type in it, and the side mechanisms folded in.

## 3. The model

Industry names: ReBAC (relationship-based access, Google Zanzibar; open
source OpenFGA, SpiceDB) for who may touch what; a small policy layer (as in
AWS IAM or Cedar) for conditions; delegation (AWS session policies, OAuth
token exchange) for agents; approval as a third answer (just-in-time access).
Full schema and examples: [`references/model.md`](references/model.md).

### 3.1 One sentence

**Who** (person, group, agent) has **which relation** (owner, editor, user)
on **which resource** (a specific one, or all of a kind in the workspace);
relations imply permissions (`can_use`, `can_edit`, `can_manage`).

### 3.2 Parts

| Part | What it is | Where it lives |
|---|---|---|
| Model | types, relations, permissions; shaped like OpenFGA's DSL | code (`packages/access`), versioned with the product |
| Tuples | `agent:sales#editor@agent:worker` | `role_assignments`, evolved: subject, relation (today a role), object; agents as subjects through their service account |
| Policies | about 10 deny/ask rules with conditions | code (platform rules) + `kortix.yaml` `policies` (workspace rules) |
| Exceptions | per-operation Allow / Ask / Block for one agent | the agent's rule set (today's 706-tool editor, under Advanced) |
| Decision function | `authorize(subject, action, resource, context) → allow \| deny \| ask` | `apps/api/src/access/` |
| Enforcement points | API gate, `kortix` connector, MCP, git merge, git push, sandbox mounts, Drive | each calls `authorize`, nothing else |

### 3.3 Roles become presets

A role is a saved set of tuples, not something the code checks. "Admin"
writes `workspace:w#admin@user:u`; "Member" writes `workspace:w#member@user:u`.
Custom roles stay as named presets. Agents get presets too ("Worker",
"Coordinator"), editable row by row.

### 3.4 Delegation

- A session in which a person runs an agent acts as **agent ∩ person**.
  When the agent may and the person may not, the answer is **ask**, routed to
  someone who manages the resource. A member cannot make an agent do what the
  member may not do.
- A scheduled run acts as **agent ∩ the trigger's owner**.
- A key acts as its subject ∩ the key's scope; a key that acts as an agent
  acts as **agent ∩ the key's creator**.

### 3.5 Ask

A third answer of `authorize`, from a policy or from delegation. The
approval goes to subjects with `can_manage` on the resource, not to any
admin. It reuses the held-call machinery of PR #13290: the call runs once
after approval.

### 3.6 Git

- **A push to the default branch needs `workspace#git_admin`.** Admins have
  it; anyone else, person or agent, only by an explicit grant. Granting it is
  a grant change, so for an agent it always asks.
- **Everyone else pushes a branch and opens a change request.** The merge
  maps every changed path to its resource and calls `authorize(can_edit)`
  (`can_manage` for an access change): an agent block or prompt file → that
  agent, `skills/<s>/` → that skill, a trigger → the trigger and its agent,
  `policies` and anything unmapped → the workspace. This is CODEOWNERS,
  computed from the same tuples. A refused merge stays open for someone who
  may merge it.
- **After volume-first**, a path is a resource: folder tuples are the path
  access list for mounts and every file write.

## 4. Can access live in YAML?

Partly, and the split follows what each part is.

| Data | Store | Why |
|---|---|---|
| Model | code | the product defines it, not the workspace |
| What an agent may reach | the agent's config: `agents.<name>.access` in `kortix.yaml` (later `config/agents/<name>/access.yaml`) | it is part of what the agent is, like `permissions:` in a GitHub Actions workflow or a Kubernetes RBAC manifest; versioned and reviewed with the agent |
| Workspace policies | `kortix.yaml` `policies` (exists) | configuration of the workspace |
| What people and groups may reach | database only (API, UI, CLI, SSO, SCIM) | identity, not configuration: SCIM writes without commits, and the org chart does not belong in a repository |
| Compiled tuples | `role_assignments` (evolved) | the decision function reads one table |

The rule that makes YAML safe: **applying a file is an authorized
operation, never a bypass.** A merge or volume write that changes `access`
compiles to a tuple diff, and the writer needs `can_manage` on every resource
a new tuple names. That generalizes today's non-escalation check. An agent
cannot grant itself what it does not manage.

## 5. What this means for PR #13290

Kept: the operation catalog (it gains `x-kortix-resource`: which resource
each operation acts on), the gate (it becomes the API enforcement point), ask
with held calls, untrusted sessions, the `KORTIX_AGENT_RULES` switch for the
rollout. Replaced: Role on agents, the per-tool editor as the main screen, the
`@self` / `@agents` keys (they become `agent#self` and `agent#editor` tuples).
Recommendation: merge #13290 as the enforcement foundation (it closes the
cross-agent write gap now), with the agent page as it is; the "can access"
screen replaces it in phase A3.

## 6. Plan

Detail, acceptance and rollback per phase:
[`references/migration.md`](references/migration.md).

| Phase | What | Done when |
|---|---|---|
| A0 | this spec; decisions D1–D6 | Marko answered |
| A1 | `packages/access` model; `role_assignments` evolved into tuples; `authorize` and `explain` on it; compile today's data into tuples; `x-kortix-resource` on every operation | every operation names its resource (catalog check); tuples rebuild idempotently |
| A2 | shadow: every request computes the new decision next to the old one; diffs logged and counted; `kortix access explain` | the diff rate on prod is 0, or every remaining diff is classified as intended |
| A3 | agents on the new decision; delegation; the "can access" screen on the agent page; Role and the boundary keys removed for agents | flows for self, other agent, delegation, ask; agent page screenshot review |
| A4 | git merge and push through `authorize`; `git_admin` | a CR per resource kind refused or merged as the tuples say |
| A5 | people, one resource type at a time; handler checks deleted as each type flips; roles become presets; share dialogs on resources | `assertProjectCapability` call sites at 0 |
| A6 | delete roles' action lists, list compatibility, connector rule scopes, the switch, unused IAM modules | nothing reads them |
| A7 | volume-first: folder tuples are the path access list (volume-first owner) | mounts and file writes call `authorize` |

## 6a. Built (branch `access-control`, 2026-12-03)

| Piece | Where | Proof |
|---|---|---|
| Model, check, authorize, explain | `packages/access`; `checkSync` runs the same evaluation over in-memory tuples for a synchronous decider; `intersection` is OpenFGA's `and` | 51 unit tests |
| Secret and connection audiences decided by the model | `apps/api/src/access/audience.ts`: `agent-user` grants on `secret` / `connection` become `user` tuples, no row = `user@workspace#member`, a personal connector account = `owner`; `secretReachOf`, `audienceReachOf`, `connectionIsReachable` ask `can_use` (same signatures) | equivalence tables (secret 25, connection audience 22, reachability 30); 59,400 old-versus-new comparisons, 0 differences |
| Roles and object grants decided by the model | `apps/api/src/access/role-model.ts`, `role-decision.ts`; `iam/authorize.ts` steps 7–9; `KORTIX_ACCESS_ENGINE` = `legacy` / `shadow` (deployed default) / `model` (tests) | 22 IAM suite groups with the model alone; shadow 0 differences; a planted bug logged 29 |
| Relations as rows | `role_assignments` + roles `resource-editor`, `resource-owner`, `workspace-git-admin` (migration `20261204022418000_access_relations.sql`); audience readers skip them (`objectGrantScoped`) | the IAM suites above |
| API | `GET/POST /workspaces/:id/relations`, `POST …/relations/revoke`, `POST …/relations/explain` (`projects/routes/access.ts`, `access/service.ts`) | `integration-access-relations-http` (11) |
| Agent boundary on relations, delegation | `access/agent-boundary.ts`; `iam/kortix-rules.ts` `decideAgentBoundary` (`related`, `personLacks`); the gate, the `kortix` connector, CR merge | unit 33; flows agent-principals 14/14, workspaces 33/33 |
| Push to the default branch | `git_admin` on the workspace (`git-proxy/index.ts`) | explain test; unit git proxy 30 |
| SDK | `listWorkspaceRelations`, `grantWorkspaceRelation`, `revokeWorkspaceRelation`, `explainWorkspaceAccess` | 4 tests, export guards |
| UI | agent › Kortix "Can access"; Role only while bound | local stack, video and screenshots |
| A5 people: relations decide | `iam/authorize.ts` step 9a → `access/resource-step.ts` (`RESOURCE_PERMISSION`: action → permission per type); agent config, scope, access, trigger update and delete name their resource; a trigger carries its agent (`triggerResource`) | `integration-access-people-http` (7); stack: a member with Can edit changes agent Sales (200), not Worker (403) |
| CODEOWNERS for config | `manifestChecks` and `pathChecks` (`projects/change-request-policy.ts`), `resourceOfPathIn` (`projects/lib/project-resources.ts`); merge (`change-request-actions.ts` `mergeChecks`), file write and file reads (`project-files.ts`) | unit tests; stack: a member edits a skill's SKILL.md and `agents.sales` in kortix.yaml (200), not README.md or `default_agent` (403); merges a CR that changes only Sales (200), not one that changes README.md (403) |
| Creator owns | `recordCreator` (`access/service.ts`) on agent, skill and trigger create | stack: a new skill lists `owner@user` |
| `agents.<name>.access` in kortix.yaml (D3) | schema (`packages/manifest-schema`), `projects/lib/config-access.ts` (parse, added, changed), read as relations with source `config` (`access/relations.ts`; never copied to the database); a write that adds one needs `can_manage` on the target (`manifestChecks`, `assertMayChangeDeclaredAccess`); an agent never changes it (403 `access_change_needs_person` on PUT, file write, merge); API revoke of a declared row is 400 | unit tests; stack: declared `worker: edit sales` lets the worker key edit Sales (200); the worker changing its own access 403; a member without manage on Worker 403 |
| Channels and Spaces decided by the model | `shared/space-access.ts` (`canSeeSpace`, `hiddenAmong` under `hiddenSpaceIds` and `privateChannelAccess`): a public channel, `#general` and a DM write `viewer@workspace#member` and `viewer@workspace#agent`, a membership `member@user`, a bound token's thread `member@agent`; `can_view` for the token and for the person it acts for (a trigger run acts for no person). `shared/session-group-access.ts` (`canSeeGroup`, `canManageGroup`, `sharedGroupIdsFor`): the `channel` type, creator and oversight write `member` and `manager`. Synchronous deciders use `checkSync` (one evaluator, `packages/access/src/check.ts`) | equivalence tables against the old rules: `space-access-model.test.ts` (254), `session-group-access-model.test.ts` (148) |
| Session visibility and sharing decided by the model | type `session` (`packages/access/src/model.ts`, with `intersection` and a synchronous `checkSync`); `access/session-model.ts` compiles a session row, its grants and the caller's channel, oversight and manager facts into tuples; `connectors/share.ts` `isProjectSessionVisibleTo`, `isSessionVisibleTo`, `agentSessionStanding` (owner part), `mayManageSessionSharing`, `mayManageSessionLifecycle`, `mayPublishTurn`, `sharingChangeKeepsEditorAccess` ask it. Kept as code: the backend token-binding narrowing and `isHumanCaller` (credential checks), the SQL filter of the session list, the read widenings of `loadVisibleSession` (groups, ancestors, peers, trigger readers, My Kortix) | `connectors/session-access-model.test.ts`: 23,040 input combinations, the frozen pre-move code as the oracle, 0 differences |
| Bots decided by the model | `projects/lib/bots/access.ts` `botAccess`: owner, member grants and a workspace Bot as tuples; `bot:<id>#live@bot:<id>` while not archived, so archiving stops use and keeps configure | `bots/access-model.test.ts`: 128 rows against the old rule |
| Apps decided by the model | `apps/access.ts` `appTuples`: creator `owner`, `project`/`public`/`password` `user@workspace#member`, `restricted` one `user` per grant; `public` and `password` stay credential checks at the App gate | `apps/access-model.test.ts`: 32 rows × 3 deciders |
| Artifacts decided by the model | `artifacts/access.ts`: creator `owner`, `shared_with_user_ids` `viewer`, `project`/`public` `viewer@workspace#member`, `project.artifact.manage` `workspace#artifact_manager`; `can_manage` = (owner or manager) and `can_view`; a private channel's folder is a platform policy | `artifacts/access.test.ts`: 120 cases |
| An audience bounds use, never edits | `access/resource-permission.ts` `audienceBounds`: object grants ("who can use it") apply to `can_use`, `can_fire` and `can_read_runs` actions only, in both engines; after an audience refusal only an explicit relation admits (`iam/authorize.ts` step 9a) | `integration-iam-resource-scope` (a manager outside an agent's audience still writes it) |
| One Share dialog | `ResourceShareDialog` (Can use, Can edit, Owner) on agents, skills (skill window) and triggers (trigger menu); `GET /relations?resource=` answers `can_manage` and `can_edit`; SDK `getWorkspaceResourceAccess` | UI tests in the folders; stack: level change grants then revokes |

Decided while building (2026-12-04):
- A relation is additive: the role step stays the workspace baseline; step 9a runs only when it refuses, so the shadow comparison of steps 7–9 is unchanged.
- Workspace admins reach every resource by relation (`agent#editor ⊇ workspace#admin`), except past an audience: a project manager outside an agent's audience grant does not use it until a grant or a relation on that agent names them (the guarded behavior of `integration-iam-resource-scope`). An audience bounds use only: who edits an agent is the role plus the relations.
- A relation grants nothing to someone without a workspace role: a removed member's leftover rows are inert.
- Opening a change request still needs a push permission; an editor merges one that touches only what they edit.
- Secrets and connections keep their "Who can use it" editor, which writes the model's `user` relation; the Share dialog is for resources with levels (agents, skills, triggers). The Roles page names roles as workspace-wide presets and points to each resource's Share.

Deleted (A6, 2026-12-04): the boundary rule keys `@self`, `@agents`, `@agents.<name>` (PR #13290, never on dev). The agent boundary is the relations alone: own config and related agents run, any other agent asks, delegation asks; a workspace rule on the operation still applies.

Open: the shadow → model flip per deployed environment once `[access] shadow decision differs` is quiet; then A6 (delete the role action lists, list compatibility, `KORTIX_AGENT_RULES`, the engine switch). Kept as code on purpose: credential checks (bound session tokens, `isHumanCaller`, App passwords and public links), the SQL list filters of sessions and artifacts (a list query on the model comes with A6), the read widenings of `loadVisibleSession`.

## 7. Decisions

Taken: [`decisions.md`](decisions.md) (D1–D6 accepted as recommended, 2026-12-03). As decided:

- **D1 Delegation.** Agent ∩ person for interactive sessions, agent ∩
  trigger owner for scheduled runs; where only the person lacks the right,
  ask. [yes]
- **D2 Member defaults.** A member may use every agent, skill and connector
  account shared with the workspace, create agents, skills and triggers, and
  edit what they created. [yes]
- **D3 Agent access in `kortix.yaml`** (`agents.<name>.access`), applied with
  the `can_manage` check; people's access in the database only. [yes]
- **D4 Per-operation exceptions** stay, under Advanced, for one agent. [yes;
  expect most to go]
- **D5 #13290** merges as the foundation before A1. [yes]
- **D6 Order:** agents first (A3), git (A4), then people (A5). [yes]

## 8. Risks

- **Latency.** `authorize` runs on every request: one indexed query per
  relation hop, memoized per request, hop depth bounded (5); measured in A2
  before any flip.
- **Lockout.** The account owner keeps a hard-coded bypass (it exists today);
  a tuple change never removes the last manager of a resource.
- **Wrong decisions during migration.** Nothing flips without A2's diff
  evidence for that resource type; the switch reverts agents in one redeploy.
- **Self-host.** Postgres only; no new service.
- **Scale.** Tuples grow with resources × grants per workspace, thousands,
  not millions; `role_assignments` already holds them with its indexes.
