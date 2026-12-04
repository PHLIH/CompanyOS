# Today's mechanisms and what each becomes

Part of [`../README.md`](../README.md). Inventory of `kortix-surface` at
`00ba7dee36` (2026-12-03). Paths are relative to `apps/api/src/`. Call
counts are non-test files / calls.

Kinds: **tuples** (a relation in the model), **policy** (a condition in the
decision function), **credential** (a check on the credential, kept as is),
**computed** (a resolver inside `authorize`, same interface), **delete**.

## 1. The engine and roles

| Mechanism | Today | Becomes | Phase |
|---|---|---|---|
| `authorize()` engine (`iam/authorize.ts:206`, ten-step `authorizeDecision`) | 60 / 115, `assertAuthorized` 40 / 130 | the decision function; its steps become: credential checks, platform policies, relations, delegation, workspace policies | A1–A5 |
| Project gates `assertProjectCapability`, `projectCapabilityAllowed`, `loadProjectForUser` (`projects/lib/http-project-access.ts`) | 84 / 212, 33 / 46, 113 / 294 | one call per operation from the gate, driven by `x-kortix-resource`; handler calls deleted per resource type | A5 |
| System roles: account owner / admin / member, project manager / member (86 actions in code, 89 rows in `permissions`) | `roles`, `role_permissions`, `role_assignments` | relations (`account#owner/admin/member`, `workspace#admin/member`); action lists become presets | A5–A6 |
| Custom roles (`accounts/iam/custom-roles.ts`, entitlement `rbac`) | same tables | presets: a named set of relations | A5 |
| `object_policies` (agents and folders closed, the rest open) | table, 7 rows | default tuples written at creation (`workspace#member` as user), visible and revocable | A1 |
| Implicit manager (owner and admin act as manager everywhere, `authorize.ts:670`) | code | `workspace#admin` includes `admin from account` | A1 |
| HUMAN_ONLY (7 actions), governance operations (7), people-only exposure (177 routes) | code | platform policies 1–2 | A3 |
| Legacy views `account_members`, `project_members`, `project_group_grants`, `iam_policies`, `iam_resource_grants` | views over `role_assignments` | delete when nothing reads them | A6 |

## 2. Object grants already in `role_assignments`

| Mechanism | Today | Becomes | Phase |
|---|---|---|---|
| Agent visibility grants (`iam/resource-grants.ts`, role `agent-user`) | object_type `agent` | `agent#user` | A1 |
| Skill grants (creation refused, legacy rows read) | object_type `skill` | `skill#user` / `#editor` | A1 |
| Secret audience (`projects/lib/secret-audience.ts`, `filterSecretRowsByAudience` 4 / 7) | object_type `secret` | `secret#user` | A1 |
| Connection audience (`connection-audience.ts`, `connectionIsReachable` 5 / 6) | object_type `connection` | `connection#user` | A1 |
| Drive folder grants (`drives/folders.ts` `folderAccess` 6 / 16, roles `folder-reader/-writer/-manager`) | object_type `folder`, path as id | `folder#viewer/#editor/#owner`, `parent` inheritance | A1; mounts A7 |
| App and trigger object grants | no product writer | `app#user`, `trigger#editor` | A1 |
| Legacy `drive_grants` (read by `drives/fold.ts`) | table | compiled once, then delete | A6 |

## 3. Agents

| Mechanism | Today | Becomes | Phase |
|---|---|---|---|
| Agent grant lists in `kortix.yaml` (`kortix_permissions`, `connectors`, `secrets`, `apps`, `subagents`, `policy_sets`), copied into `account_tokens.agent_grant` | `agentListAllows` 12 / 15, `agentMayUseConnector` 5 / 8, `agentMayUseEnv` 5 / 5, `agentMayOpenApp` 3 / 3 | `agents.<name>.access` compiled to tuples; old keys compile to the same tuples | A3 |
| Agent ceiling (roles bound to the agent's service account, default `AGENT_DEFAULT_CEILING`) | `iam/agent-principal.ts` | gone: the agent's tuples are its access; delegation caps it by the person | A3 |
| Non-escalation (`iam/agent-grant-ceiling.ts`) | 4 / 5 | the `can_manage` check on applying `access` | A3 |
| `agent_connector_access` (PR #13290) | table | `connection#user@agent` + the rule set as an exception list | A3 |
| Agent boundary `@self` / `@agents.<name>` (PR #13290) | rules in the agent's set | `agent#self` and `agent#editor` tuples | A3 |
| Run an agent (`assertMayRunAgent` 5 / 8, `authorizeHandlerAgent` 3 / 5, `agentDelegationAllowed`) | grants, `subagents` | `agent#user`; subagents = `agent#user@agent` | A3 |
| Harness permissions compiled from `skills`, `tools`, `commands`, `extensions` (enforced in the sandbox) | kortix.yaml | unchanged (in-box tool permissions, not API access) | – |
| Kortix API rules for agents (`iam/kortix-rules.ts`, the gate) | 4 / 4 | the enforcement point; per-operation rules become the agent's exceptions | A3 |
| Agent key mint refusal (`iam/agent-key-mint.ts`) | 3 / 3 | platform policy (credential mints ask) | A3 |

## 4. Connector rules

| Mechanism | Today | Becomes | Phase |
|---|---|---|---|
| Connector rule engine (`connectors/policy.ts:285`, project → set → base → sensitive → default_mode, conditions) | 5 sites | workspace policies + per-agent exceptions inside `authorize` step 4; the account choice is a `connection#user` tuple | A3 |
| Approvals (`mayResolveApproval` 6 / 6) | launcher or manager | approvers = `can_manage` on the resource | A3 |

## 5. Domain deciders (computed until proven otherwise)

| Mechanism | Today | Becomes | Phase |
|---|---|---|---|
| Session visibility and sharing (`connectors/share.ts`, `loadVisibleSession` 35 / 56, `mayManageSessionSharing`, `mayPublishTurn`, oversight) | `project_sessions`, `project_session_grants`, `accounts.admins_see_all_sessions` | `session` type; the per-session decisions ask it (built 2026-12-04, `access/session-model.ts`) | A5 |
| Session lifecycle (stop, rewind, model) | code | computed, same resolver | A5 |
| Spaces / session groups (`shared/session-group-access.ts`) | `project_session_group_members` | `channel`-like tuples | A5 |
| Channels (`canSeeSpace` 8 / 21, `hiddenSpaceIds` 12 / 20) | `project_space_members` | `channel#member/#manager` tuples | A5 |
| Bots (`botAccess` 4 / 16) | `bots`, `bot_members` | done: `botAccess` builds `bot#owner/#member/#live` tuples per call and asks `checkSync` (`can_use`, `can_edit`); archiving drops `#live`; a session-bound credential is refused `can_edit` before the check | A5 |
| Apps (`appAccessDecision`, access modes incl. public and password) | `apps.access_mode`, `app_access_grants` | `app#user` tuples; public and password stay App-gate credential checks | A5 |
| Artifacts (`artifacts/service.ts` `canView`/`canManage`) | `visibility`, `shared_with_user_ids` | done: `artifacts/access.ts` compiles the row into `artifact` tuples, `authorize` decides; a private channel folder is a platform policy; a public link stays a content-server credential; the list query (`listArtifacts`) still filters in SQL | A5 |
| Trigger session readers (`mayReadTriggerSession`) | kortix.yaml + `project_trigger_session_access_grants` | `trigger#reader` | A5 |
| Peer messages between sessions (`sessionTokenMayMessage`) | session metadata | computed | A5 |
| Notifications (`notifications/access.ts`) | derived | asks `authorize` for what it names | A5 |
| Preview / sandbox reach (`canAccessPreviewSandbox` 6 / 15) | `session_sandboxes` + project read | computed through the session resolver | A5 |
| Colleague access (`decideColleagueAccessAsk`) | `session_colleague_access` | delegation ask (same answer) | A3 |
| Personal resources (owner == on-behalf-of, private session) | `account_tokens.on_behalf_of_user_id` | delegation (agent ∩ person) | A3 |
| Account secret resources (`accounts/secret-resources.ts`) | `account_secret_resources`, `account_secret_grants` | `secret` tuples at account scope | A5 |
| Model access (`modelAccessAllows` 9 / 11) | `projects.metadata.model_access` | workspace policy (which models), not a subject decision | – |
| Directory visibility (`visibleDirectory` 8 / 8) | `member.read`, `group.read` | `account#member` can_view on members per policy | A5 |
| Capture (`captureAccess`) | `capture.read_all`, `capture.manage` | `capture` relations on the account | A5 |
| Paired computers (`tunnel/access-control.ts`) | reported by the machine | unchanged (the machine decides) | – |

## 6. Git

| Mechanism | Today | Becomes | Phase |
|---|---|---|---|
| Ref policy: a session pushes only its own branch; the default branch is never deleted (`git-proxy/ref-policy.ts`) | code | unchanged (structural, not a grant) | – |
| Ref scopes `gitops.ref.any` / `.ref.delete`, grant-review bypass (`git-proxy/ref-scopes.ts`) | actions + lists | `workspace#git_admin`; delete stays a separate relation | A4 |
| Merge checks per manifest section (`requiredManifestActions`), self-merge refusal, per-agent merge check (PR #13290) | code | changed paths → resources → `authorize` | A4 |
| Secret finding on merge (`secretMergeRefusal`) | code | unchanged (content check, not access) | – |
| Config-volume refusal (served from the volume) | flag | unchanged (workspace state) | – |

## 7. Credential checks (kept, step 0 of `authorize`)

Key scopes (`iam/key-scope.ts`), token binding and the workspace fence,
OAuth scopes, full-identity checks (`iam/person-credential.ts`), the account
session policy, SSO-only and MFA, impersonation, sandbox-token rejection,
email trust. They answer "is this credential valid for this request", not
"may this subject touch this resource", and stay where they are.

## 8. UI

`useCan` / `useProjectCan` (89 UI files) keep their shape and ask the same
decision; the Roles page edits presets; resource pages get "who has access";
the agent and person pages get "can access".
