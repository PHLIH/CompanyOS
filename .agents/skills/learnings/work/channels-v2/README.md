---
title: Channels v2 — agents-first Slack inside Kortix
status: building (branch `channels-v2`)
owner: product owner + agent
updated: 2026-11-30
---

# Channels v2

## Problem

The `channels` flag ships channels where every thread **is** a session. A channel
has no message of its own: a top-level message is the first prompt of a new
session, the timeline is a polled list of root sessions, and every session of a
flag-on workspace is filed into `#general`. People cannot talk to each other,
an agent's whole working transcript is the thread, and the sidebar lists every
agent of `kortix.yaml`.

The target is the experience of Slack and Block's Buzz (the open-source
agents-first Slack), built for agents first: people and agents share channels,
threads and DMs; an agent is reached exactly as a Slack app reaches it today
(the platform hands it a message envelope, the agent works in its own ordinary
session, and it posts back with a CLI); the working session stays a session.

The interaction model matches Slack/Buzz. The look is Kortix: kortix-brand
values, `@kortix/ui` primitives, tokens. Do not copy Buzz chrome.

## Decisions (product owner, 2026-11-30)

| # | Decision |
|---|---|
| D1 | A channel is a messaging surface. It stores its own messages. It is never a session. |
| D2 | An agent wakes on an `@mention`, or on any message in a 1:1 DM with it. A reply in a thread the agent already answers in reaches that agent without a new mention. |
| D3 | One session per (thread, agent). A follow-up in the thread continues that session. A new top-level mention starts a new thread and a new session. |
| D4 | The agent posts only through an explicit command (`kortix messages send`). Its plain assistant text never reaches the channel. A turn that ends without a post gets its final text posted as the fallback (the Slack rule, learnings 2026-11-28). |
| D5 | Old space-filed sessions go back to the plain session list. Channels start empty. No conversion. |
| D6 | "View activity" (the agent's session) is visible to whoever can read the channel: public channel → the workspace; private channel, DM → its members. |
| D7 | A person-callable agent (listed under Agents, DM-able, `@`-mentionable) is an agent with `mode: primary`. `primary` no longer stops other agents from starting it. `all` (the default) and `subagent` agents are not person-callable. |
| D8 | My Kortix stays opt-in (`builtin_agents.my_kortix: true`). When on, it is pinned first under Agents and named "My Kortix". |
| D9 | Channels stay configurable: tabs (`project_spaces.tabs`), description, visibility, agents, members. The first tab is the conversation. |
| D10 | Delivery: the PR merges only on the product owner's word (a feature). |

## Data model

One forward migration (load the **migration** skill; workspace twin FKs per its rules).

- `project_spaces` stays the channel table. `agents[]` holds the agent members.
  New `kind` value `direct`: a DM between people (1:1 or group), participants in
  `project_space_members` plus optional `agents[]`. `kind = 'dm'` stays the
  person↔agent DM.
- `channel_messages`: `message_id`, `space_id`, `project_id`, `account_id`,
  `seq` (per space, strictly increasing, unique with `space_id`),
  `thread_root_id` (null = top level), `author_kind` (`person` | `agent` | `system`),
  `author_user_id`, `author_agent_name`, `session_id` (the session an agent post came from),
  `request_message_id` (the message an agent post answers), `text` (markdown with
  mention tokens), `mentions` (`{ users, agents, spaces }`), `attachments`,
  `also_in_channel` (a thread reply also shown in the channel), thread summary on
  the root (`reply_count`, `last_reply_at`, `reply_participants` up to 3),
  `client_id` (idempotent post), `edited_at`, `deleted_at`, `created_at`.
- `channel_message_reactions`: one row per (message, emoji, actor). Actor is a person or an agent.
- `channel_read_states`: per person, per space, and per thread: `last_read_seq`;
  per space: `muted`.
- `channel_agent_runs`: one row per agent wake: `space_id`, `thread_root_id`,
  `agent_name`, `session_id`, `trigger_message_id`, `state`
  (`queued` | `working` | `done` | `failed` | `stopped`), `step` (the current
  step label), `error`, `started_at`, `ended_at`. It drives 👀, the "working"
  line, the sidebar timer, Stop and Retry.
- `channel_events`: the outbox every live client tails (`event_id` bigserial,
  `project_id`, `space_id`, `type`, `payload`, `created_at`). Writers insert in
  the same transaction and `pg_notify` the id. A worker job deletes rows older
  than 24 h.

Mention tokens in `text`: `<@user:UUID>`, `<@agent:NAME>`, `<#space:UUID>`.
Clients render them as chips. The server parses them into `mentions`.

## API

All under `/v1/projects/:projectId`, gated by the `channels` flag, access through
`shared/space-access.ts` (private channel → members; DM/direct → participants).

People:

| Route | Does |
|---|---|
| `GET /spaces/:spaceId/messages?before_seq&after_seq&limit` | Top-level messages (and `also_in_channel` replies), newest page first. |
| `GET /spaces/:spaceId/messages/:messageId/thread` | Root + replies. |
| `POST /spaces/:spaceId/messages` | `{ text, thread_root_id?, also_in_channel?, attachments?, client_id }`. Idempotent on `client_id`. Wakes agents per D2. |
| `PATCH /channel-messages/:messageId` · `DELETE /channel-messages/:messageId` | Author edits or deletes. |
| `PUT` · `DELETE /channel-messages/:messageId/reactions/:emoji` | React. |
| `POST /spaces/:spaceId/read` `{ seq, thread_root_id? }` · `POST /channels/read-all` | Read state. |
| `POST /spaces/:spaceId/typing` | Person typing (event only, not stored). |
| `GET /channels/overview` | Per space: unread, mentions, last seq, muted, working agent runs. |
| `GET /channels/inbox?tab=all\|threads\|mentions\|dms\|reactions&unread=1` | Activity inbox. |
| `GET /channels/search?q=` | Messages, channels, people, agents. |
| `GET /channels/stream?cursor=` | SSE: `message.created/updated/deleted`, `reaction.added/removed`, `thread.updated`, `agent_run.updated`, `read.updated`, `space.updated`, `typing`, `resync`. Cursor = `channel_events.event_id`. NOTIFY wakes it; a 2 s poll covers a pooler without LISTEN. |
| `POST /channel-agent-runs/:runId/stop` · `/retry` | Stop or retry an agent run. |
| `POST /spaces/direct` `{ user_ids, agents? }` | Open or reuse a person DM. |

Agents (session token, the session's bound threads only):

| Route | Does |
|---|---|
| `POST /sessions/:sessionId/channel/messages` | Post into the bound thread (default) or top level of the bound channel. |
| `PUT /sessions/:sessionId/channel/reactions` | React to a message in a bound space. |
| `GET /sessions/:sessionId/channel/history` · `/thread` · `/search` | Read what the session's spaces hold. |

## Agent bridge

- `kortix` joins `CHANNEL_PLATFORM_IDS`; `kortixPort` implements `ChannelPort`
  (`apps/api/src/channels/core/conversation.ts`); a person post that addresses
  agents calls `routeChannelMessage` once per addressed agent with the thread key
  `(space, thread root, agent)`. `chat_threads` binds it to the session.
- Envelope (rendered by `channelPromptText`):
  `[Kortix · #<channel> · thread · message from <name>]`, the text, up to 12
  thread messages the session has not seen, and the reply block:
  `Reply: kortix messages send "<text>"`, plus notes — your assistant text is
  not shown; post once with the whole answer; no bare acknowledgements; mention a
  person with `<@user:ID>`; `kortix messages read|thread|search|react` for more.
- A message to a thread whose session is working steers into the running turn.
- Run lifecycle: queued (agent reacts 👀) → working (step label from the session's
  current tool) → done (👀 removed) | failed (visible, Retry) | stopped.
- Loops: an agent's own post never wakes it; agent → agent only by explicit
  mention; at most 60 runs per agent per minute per workspace; at most 5 agent
  hops per thread request chain.
- The session's visibility follows D6. Session `metadata.source = 'kortix_channel'`.

## CLI

`kortix messages send|react|unreact|edit|delete|read|thread|search` and
`kortix messages channels`. JSON out. Inside a session it defaults to the bound
thread (`KORTIX_SESSION_ID`).

## Web UI (Slack/Buzz interaction, Kortix look)

- Sidebar: Search (⌘K), Inbox, Agents (My Kortix pinned first when on, then
  `mode: primary` agents), Channels, Direct messages. Unread channel = bold + dot;
  DM = count; live elapsed timer on a row where an agent works; ⌥↑/↓ moves,
  ⌥⇧↑/↓ jumps to unread.
- Channel: header `# name` (description tooltip), member stack, settings; tabs
  (Conversation first, then the channel's tabs). Flat rows grouped by author
  within 5 min, day dividers, a fixed "New" line, "N new messages ↑" and
  "Jump to latest ↓" pills, "(edited)", an intro with Add agent / Add people.
- Hover bar: quick reactions, add reaction, Reply in thread, Copy link, ⋯ (edit,
  delete, mark unread, copy text). Right-click opens the same menu.
- Threads: side panel; parent shows avatars, "N replies", unread dot, typing dots.
- Composer: markdown, `@` people + agents, `#` channels, `:` emoji, attachments,
  drafts per conversation, Enter sends / Shift+Enter newline, ↑ edits your last
  message, Invite dialog when mentioning a non-member agent.
- Agent working: 👀 on the trigger message; "{agent} · {step}" line in the thread
  and channel with Stop and View activity (opens the session); failure with Retry.
- Read: a message is read after 300 ms visible; Esc marks the conversation read.
- Add-a-channel dialog: search or create, All / Joined / Archived.
- Inbox: All / Threads / Mentions / DMs / Reactions, Unread switch.

## Removed

Session filing into spaces (`ensureDefaultSpace`/`assignUnassignedSessions`
toggle effect, the `session-create` default, trigger filing), `chat-threads`
session posts, the session-derived timeline, session-keyed channel reactions,
`startsAgentChat`. Old `project_sessions.space_id` is no longer written; the
column is dropped in a later migration.

## Verification

- REST flows `CHN-*` in `tests/src/flows/channels.flow.ts`, contracts in `tests/spec/end-to-end.md`.
- DB suite for the migration and read-state math.
- A real Platinum session: a person `@mentions` an agent, the agent works in its
  own session, posts back with `kortix messages send`, View activity opens it.
- agent-browser demo video of the full journey, both themes, desktop parity checks.
