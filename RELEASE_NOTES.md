Mentions in chat, channel failure alerts and a node-tar security update

### New

- **Mention anything in chat.** Type `@` or `+` in the composer to mention files, agents, connectors and more. The composer controls are cleaner, and badges have no border.
- **Voice dictation gets the whole composer row.** A live glow shows that Kortix hears you. On mobile, a failed dictation keeps its recording, so Retry works.
- **Simpler agent questions.** An agent's question is a short card, and you can answer or ask back in the chat, on web and on mobile.
- **Channel failures reach the people who can fix them.** When a Slack, email or bot message fails to deliver, the workspace's managers get a notification, and another when the channel recovers.
- **Slack replies read like Slack.** Agent replies render as Block Kit instead of a wall of text. Agents can page through Slack history and limit it to a time range.
- **The session that opened a change request hears when it merges.**
- **Apps in the Artifacts gallery.** Apps are listed as an App-type artifact.
- **Service-account credentials in project secrets.** Create them directly where the secrets live.
- **Allowlist agents on a shared connector account** from the CLI. The connector's agent list shows only the agents that account allows.
- **New workspaces from the setup guide live in a Kortix-hosted repository.**
- **Instance admins from the admin page.** An admin can make any user an instance admin, including users who sign in with SSO.
- **Customize "ask in chat" actions** open in a prompt you can edit before you send.

### Improved

- **Security: archive handling.** Kortix now uses node-tar 8, which closes 18 advisories published on 1–2 December (symlink escapes and forged archive headers). It covers App deploys, the CLI and the sandbox daemon. `ws`, `minimatch`, `terser` and `fast-xml-parser` also move to patched versions.
- **An open App has the same title bar as the file viewer.**
- **Tooltips** open after 80 ms, and the tooltip next to an open one opens at once.
- **The working run of steps stays open while it works,** so you see the agent work.
- **Running-computer charges** explain what they are for.
- **My Kortix** forks artifacts that a chat made, and stops loops of page QA.
- **Kimi is never the default model.** It runs only when someone picks it, and a failed request never falls back to it.

### Fixed

- **Sandboxes recover by themselves.** A box that agent tool commands starve recovers in place. A restart, or a stop of a dead daemon, cold-boots instead of resuming the stall. The reaper repairs a silent daemon at once, not after a 6-hour cached check.
- **A program agent runs in a workspace with no model.**
- **Triggers check shared capacity before they fire.**
- **A change request merges** even when `main` moved during the merge.
- **Config commits follow the workspace policy.**
- **Abandoned OAuth connector accounts are revoked.** A refused MCP sign-in names the API-token way in.
- **The connector catalog honors connector authorization,** and onboarding shares the connector selection before setup.
- **`kortix ship`** reports a host mismatch, not a deleted workspace.
- **The gateway** no longer cuts long upstream requests on an implicit idle timeout.
- **Shared session history** stays complete after a gap in the stream.
- **My Kortix inbox mail** follows its binding, and a moved schedule replaces the old one. Send rules hold every send, and a yes covers its change request.
- **Navigation lives in one sidebar.** The icon rail beside it is removed.
- **Android:** a rejected Google sign-in reports Google, not "other".
- **The annotation toolbar** stays out of production builds.
