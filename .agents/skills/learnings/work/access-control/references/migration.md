# Migration plan (detail)

Part of [`../README.md`](../README.md), section 6. Each phase is one or more
PRs on one canonical branch per phase; nothing flips without the evidence the
previous phase produces.

## A1: model, tuples, decision function (no enforcement)

- `packages/access`: the schema of [`model.md`](model.md) as TypeScript
  (types, relations, rewrite rules), plus `check`, `authorize`, `explain`.
  Pure; the store is an interface (Postgres in the API, in-memory in tests).
- Migration: `role_assignments` gains `subject_relation`, the new object
  types and the `config` source (additive).
- Compiler: today's data → tuples, idempotent, per workspace:
  memberships and roles, groups, resource grants, folder grants, audience
  grants, channel members, bot members, agent lists in `kortix.yaml`,
  `agent_connector_access`, secret grants, the agent-boundary keys. Runs on
  config sync and on every write to a source table, plus a nightly full
  rebuild that reports drift.
- Catalog: `x-kortix-resource` on every operation; the catalog check fails on
  a missing one.
- Tests: the model's rewrite rules (unit, table-driven); the compiler against
  a seeded workspace per source (DB suite).
- Done when: every operation names its resource, a rebuild of a seeded
  workspace yields the same tuples twice, `explain` answers from the CLI.
- Rollback: nothing reads the new rows; existing rows are untouched.

## A2: shadow

- Every request through the gate, the `kortix` connector, merge and push
  computes `authorize` next to today's decision. A mismatch increments a
  counter (operation, resource type, old, new) and writes a sampled log line
  with ids only.
- `kortix access explain` and `GET /v1/workspaces/:w/access/explain`.
- Done when: on prod, for one resource type, mismatches are 0 for 7 days, or
  each remaining one is listed as intended (the new model is stricter on
  purpose) in `decisions.md`.
- Rollback: turn the shadow off (flag).

## A3: agents

- Agent subjects decide by `authorize`; the gate of #13290 becomes the
  enforcement point; delegation (agent ∩ person / trigger owner / key creator).
- The agent page "can access": rows (resource or all of a kind, level, ask
  first), presets, Advanced = per-operation exceptions. Role and the boundary
  rows go.
- `agents.<name>.access` in `kortix.yaml` with the `can_manage` check on
  apply; `kortix validate --fix` rewrites the old keys.
- Flows: self edit allowed; another agent asks, then is allowed by a tuple;
  delegation asks when the person lacks the right; an untrusted session;
  applying `access` without `can_manage` refused. Browser journey: the agent
  page.
- Rollback: `KORTIX_AGENT_RULES=0` (today's switch) or a flag back to the
  shadow decision.

## A4: git

- Merge: changed paths → resources → `authorize`; the refusal names each
  resource and who may merge. Push to the default branch: `git_admin`.
- Flows: one CR per resource kind, merged by a subject with and without the
  tuple; a push to the default branch by an agent with and without
  `git_admin`.

## A5: people, one resource type at a time

Order by risk, lowest first: skills, triggers, agents, connections, secrets,
apps, bots, channels, folders, workspace settings, account settings. For each
type:

1. A2 evidence for the type.
2. Its routes decide by `authorize`; the handler checks for the type are
   deleted in the same PR.
3. The resource page gets "who has access" (share dialog).

Roles become presets in the same phase: the Roles page edits presets, and
assigning a role writes its tuples. Done when `assertProjectCapability` and
`projectCapabilityAllowed` have no callers.

## A6: delete

Roles' action lists, the list compatibility reader, connector rule scopes that
tuples replaced, `KORTIX_AGENT_RULES`, the IAM modules with no callers. The
old `kortix.yaml` keys stay readable (compiled to tuples) with a validate
warning; nothing is removed from a customer's file.

## A7: volume-first

Folder tuples are the path access list: a session mounts what it may view
(read-only) or edit (read-write); every file write calls `authorize`. Owned by
the volume-first work; the model already has `folder` with `parent`.

## Compatibility

- SDK and API: denial bodies keep their codes (`agent_scope_insufficient`,
  `policy_block`, `agent_boundary` …) and gain `explain`. No exported SDK name
  changes.
- `kortix.yaml`: old keys compile to tuples; `access` is additive.
- Self-host: one migration, no new service.

## Size

| Phase | PRs | Main risk |
|---|---|---|
| A1 | 2–3 | compiler completeness |
| A2 | 1 | log volume |
| A3 | 2 | agent UX, delegation surprises |
| A4 | 1 | path → resource mapping |
| A5 | 1 per resource type (≈11) | handler checks with side logic |
| A6 | 1–2 | dead code that still has a caller |
| A7 | with volume-first | |
