Bots, event triggers, one library and the EU data boundary

### New

- Kortix Bot teammates: one shared chat per bot, background tasks, and previews inside the panel (early access).
- Every trigger is an event. A trigger has one When field, lists Kortix's own events, and agents learn the event catalog. Events has its own page, and a new webhook shows its address.
- A person's Slack channel message can start an event trigger.
- One library for Apps and artifacts, with folders for every kind.
- Phone: set how the agent sounds on a number's calls (language, voice, name, greeting, style, model). A call can hand the agent a WebSocket URL with its live audio. Calls, voicemails and refused texts are their own events in the log.
- Phone numbers: add a number without searching, confirm opt-in on a first text, release a number right after buying it, and see what a number costs.
- Kortix Vault: each Vault is an account, shared like any other. People set up an agent's two-factor on the Vault page. `kortix --secrets-to` keeps Vault passwords and 2FA codes out of transcripts.
- EU data boundary: opt in when you create an account. The switch stays off until its blockers are cleared, and Files outside the EU ask you to contact us to move them.
- Sign up on `/signup` with Google or email on one page.
- Sign the DPA opens the DPA Kortix already signed. The DPA is a row in Security settings.
- Agent payment cards with a note (early access, behind a flag).
- An agent's change request can merge by itself (behind a flag).
- A flagged workspace serves its config from its volume (early access).

### Improved

- Drive lists every drive at the top level, apart from folders, with its own icon and card. An agent's, a space's and a bot's folder each list as a drive.
- Feature flags show as one sorted list with quieter rows.
- Onboarding: Connect signs an app in from a popup, and setup ends by inviting your team.
- The sign-in form is centered, without the app carousel.
- Agent rail names always open to the right. The composer under the rail has no agent picker.
- The docked question tray has a border, so it stands apart from the reply.
- Merged change requests show a green Merged pill. Agents see whether a change request merged or waits for a person.
- Production API logs and errors are stored in the EU.
- Workspace analytics count triggers, connectors, apps, artifacts, subscriptions and plan raises.

### Fixed

- People's own Drive folders are private from admins unless an owner opts in.
- Agent and skill reads and writes apply the member's resource scope.
- Apps survive bursts of warm connections, retry a page file the sandbox refuses for a moment, and a page load no longer breaks while the App starts.
- An agent-voice call hears the caller again, and a warm voice relay never loses its ready signal.
- US texts on hold say why, and a number joins the texting campaign once it is approved.
- Event triggers made through the API keep their silence alert.
- Sessions deleted for the EU boundary restore after the switch is on. Sessions on a workspace volume outside the EU block the switch.
- Volume config releases read only what they ship.
- Sign-in links in auth emails continue in the browser that asked for them.
- Searching a Space's threads lists the matching threads again.
- A manager outside a hidden channel can no longer change the channel's agents.
- The HTML sanitizer is updated for two DOMPurify advisories.
