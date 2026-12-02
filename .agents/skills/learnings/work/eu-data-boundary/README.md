---
title: EU data boundary
status: in progress (started 2026-12-02): the account switch and its refusals are built on branch eu-data-boundary; two parts wait for other work
owner: Dimitrije (decisions), agent sessions (build)
updated: 2026-12-02
---

# EU data boundary

## Problem

EU customers ask for a guarantee that their data stays in the EU, enforced by
the product, not a promise in a policy.

## What exists (this branch)

One switch per account: `kortix.accounts.data_boundary = 'eu'`.

- Rule and status: `apps/api/src/accounts/data-boundary.ts`.
- Routes: `GET|PATCH /v1/accounts/:id/data-boundary` (`apps/api/src/accounts/core/data-boundary.ts`).
- SDK: `getAccountDataBoundary`, `setAccountDataBoundary`, `isDataBoundaryRefusal`, `kortix.accounts.dataBoundary`.
- CLI: `kortix accounts data-boundary [status|on|off]`.
- Web: Workspace settings → Settings → Security → EU data boundary.
- Contract: `tests/spec/end-to-end.md` EUDB-1..3, `tests/src/flows/data-boundary.flow.ts`.

While on, each refused feature answers `403 {code: "data_boundary", feature}`:
Kortix models, Claude/ChatGPT logins, custom providers, own keys outside the
EU (only Bedrock `eu-*` with `eu.` profiles stays), sandboxes outside the
Platinum home region or on another provider, Composio/Pipedream, chat
channels, web search and page fetch, and dictation (Kortix-managed speech
model). Push notifications are not sent. A session whose /workspace volume
was recorded in another region before the switch fails before the box create.

Turning it on answers `409 data_boundary_blocked` while the account has Files
in a non-EU region, a connected chat channel, or a Composio/Pipedream
connection.

## The write guard (migration 20261202205151102)

Route checks give the clean 403. The database is the guarantee:

- A trigger on `connector_connections` (Composio/Pipedream, not revoked),
  `connectors` (`provider_type` changes to Composio/Pipedream while a live
  connection uses it: a kortix.yaml sync rewrites it in place),
  `chat_installs` (every channel writes this row first), `drives`
  (`platinum_volume_region` not NULL) and `session_sandboxes` (a non-archived
  row on another provider, or a `metadata.platinumRegion` that does not start
  with `eu`) raises SQLSTATE `KB001` while the switch is on. `http-errors.ts`
  answers it as 403 `data_boundary`.
- Session sandboxes outside the EU block the turn-on until their session is
  deleted (the row goes `archived`). That is why restart, resume, wake and
  in-place recovery need no boundary check: no such box exists once the
  switch is on. The `session_sandboxes` triggers run only when a row is or
  becomes non-EU (`WHEN` clause), never on an EU box's lease writes.
- The connection branch locks the connector row `FOR SHARE` by id, then reads
  its type. A filter on the type in the locking read skips the lock (the
  uncommitted new type is invisible), and a connector flip and a connection
  write pass each other. The DB suite race test fails without it.
- The trigger takes `FOR KEY SHARE` on the account row. The turn-on
  (`enableAccountDataBoundary`) holds `FOR UPDATE` from its blocker read to
  its write. A racing write lands before the read (409) or is refused.
- The blocker read includes `chat_installs` rows, so an install that is still
  writing its secrets blocks the switch.
- Proof: `apps/api/src/accounts/data-boundary.integration.test.ts`
  (`pnpm test -- --db-only <path>`). Its race tests fail without either lock.

A new feature that sends data outside the EU on its own needs a blocker AND
a trigger branch, not only a route check (Strix review of #13515: four routes
had no check).

## The switch itself

- Only a person changes it: a browser session (`jwt`) or the person's own
  PAT. Refused with 403 `person_only`: agent sessions, agent and bot
  workspace keys, `kortix_sa_` bearers (a custom account role can give one
  `account.write`), sandbox tokens, connected apps (`authType: oauth`).
- `blockers` go only to a caller who may change the switch: they name every
  drive, connector and session of the account.
- A stored Claude or ChatGPT login is never read for usage or capacity while
  the switch is on (`subscription_login`): the read sends its token to the
  provider.

## Model rule (llm-gateway/data-boundary.ts)

- Only the native Bedrock runtime on an `eu-*` endpoint serves a model.
- The model id must be bare or an `eu.` profile after the endpoint rewrite
  (`us.`/`jp.` Anthropic profiles run as `eu.` on an EU endpoint).
- Every two-letter prefix, `global.`, `apac.` and `us-gov.` count as profiles
  outside the EU. The rule fails closed on a geography AWS adds later
  (2026-12-02: `in.openai.*` passed a fixed prefix list).
- A new session's default is the newest `eu.` (or bare) Bedrock model
  (`providerFlagshipWhere`). The plain flagship is often a `global.` profile.
- No EU Bedrock key: session create answers `409 no_model_available` with
  `plan_upgrade: false` and a sentence that names the boundary.

## Decisions (2026-12-02, user)

1. Scope: per account. Workspaces are 1:1 with accounts, so a new workspace
   starts with the switch off.
2. Parts with no EU option are hard-blocked, never allowed by an admin.
3. No Kortix-managed models under the boundary. Only the account's own EU keys.
4. Workspace config stays on GitHub until Config Volume ships; the status shows
   it as `open`.
5. Built in parallel with the Frankfurt region move.

## Open parts and follow-ups

- Kortix hosting: set `KORTIX_HOSTING_IN_EU=true` on prod once the API,
  database and file storage run in Frankfurt (region move plan). Until then the
  `hosting` part reads `open`.
- Workspace config: `workspace_config` reads `open` while the repository is on
  GitHub. Config Volume (`work/config-volume/`) removes it.
- Transactional email (SES region) and the Capture bucket follow the region
  move: they are deployment-level, not per account.
- Push notifications: hard-blocked. A content-free push would still send a
  device token to Expo/Apple/Google (outside the EU).
- The `us_region` flag is still listed for a boundary account (the registry's
  `available()` cannot see the account); turning it on answers 403.
- Marketing and the subprocessors page: claim "EU data boundary" only when
  `complete` can be true (both open parts closed).
