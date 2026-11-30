Agent environments with an enforced network, a calmer session chat, and reactions

### New

- **Environments.** `kortix.yaml` describes the machine each agent works on in one place: `environments:` holds the image (`image`, `dockerfile` or an inline `dockerfile_inline`), size, repos, setup steps and outbound network, and an agent picks one with `environment:`. Existing `sandbox` and `workspace` keys keep working and `kortix validate --fix` rewrites them.
- **An enforced outbound network.** `network: { allow: [...] }` limits a session's sandbox to the hosts you list, and `deny` blocks address ranges. The limit is enforced outside the sandbox, Kortix itself stays reachable, a change reaches running sessions at once, and `kortix sessions network` shows a session's policy and what it was refused.
- **Reactions in channels.** React to a message, and answer an agent's question with one tap.
- **Templates for apps, slides, sheets and docs**, all in one gallery.
- **Spaces keep their own instructions** and a memory that updates itself.
- **Sources in answers.** A response shows the web pages it read, and the session panel lists them.
- **Mobile:** start a chat from an artifact with it attached; sources and turn details open in a bottom sheet.
- **Permissions:** a scoped permission to list sessions without reading them, and wildcards in permission groups.

### Improved

- **The session chat reads like a conversation:** steps sit in place, one live line shows what the agent is doing, the sent message stays put, errors appear where the turn failed, and the chat no longer leaves blank space below the last message.
- **My Kortix is more careful with keys and changes:** it never repeats a pasted key, says who a saved key reaches before asking for it again, offers a Save card instead of a link, asks before deleting a named file, and keeps an automation paused when its test run could not do the work.
- **Automations:** `run_now` waits for its test run and returns the outcome, several schedules test in one wait, and a turn that ends without a reply goes back to the model once.
- **A missing required secret** no longer stays silent: the session starts and the agent names the missing key and asks for it with one link.
- **The CLI** says when a saved key never reaches a schedule and warns when sharing a key would drop you from it.
- **Stopped, completed and failed sessions** can change model.

### Fixed

- Replies no longer vanish after leaving and re-opening a session.
- Scheduled and shared sessions reach their agent's drive folders with `kortix drive`.
- Figma, Vercel and 21st MCP sign-in no longer fail with a registration error, and every custom MCP connector shows its logo.
- A colleague's report reaches the Slack thread, and Slack-style labelled links render in sessions.
- Answers no longer end with a duplicate Sources list.
- The model gateway falls back on any error when the routed model's provider has no key.
- "Use a password" opens the password step without an email.
- The Chrome extension stays usable when Chrome refuses one tab.
- Mobile artifact pages keep their momentum after a flick on iOS and stay open across app restarts.
