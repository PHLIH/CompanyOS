Amazon Ergo replaces Kimi, EU data boundary, and primary agents

### New

- **Amazon Ergo replaces Kimi K3.1 Pro.** When Kimi K3.1 Pro leaves the Kortix-managed lineup, a workspace default, an agent model or a session that picked it moves to Amazon Ergo by itself. The abliterated Kimi moves to the abliterated DeepSeek for workspaces that have it.
- **EU data boundary.** An owner can turn on an EU data boundary for a workspace. It refuses every feature that would process data outside the EU and warns at model setup, since where a model's data goes depends on the provider. `kortix accounts data-boundary` takes `--workspace` like other commands.
- **DPA signing on a Documenso link.** The Data Processing Addendum is signed through a Documenso link from Settings › Legal.
- **Per-agent 2FA authenticator (behind a flag).** Each agent gets its own 2FA key ring, never a shared one.
- **Primary agents.** `primary: true` is the only difference between agents. Primary agents sit up front; the rest run in the background. A new agent rail (flag `agent_rail`) gives the project and each primary agent its own sidebar.
- **Apps and extensions in one place.** One Apps and extensions surface for every download, and one Apps library row in the sidebar for Apps and artifacts.
- **Command palette.** The palette is organized around commands, with nested sub-palettes.
- **Triggers.** A reminder set while triggers are paused shows how to run it. Trigger sessions can start the agents named in their subagents list. Roles and agents can hold `project.config.automerge`.

### Improved

- An agent run folds under one "Worked for" line, on web and mobile.
- Artifact pages keep their loaded pages across navigation.
- The ChatGPT sign-in step says to turn on device code sign-in for Codex first. Claude asks for its code at sign-in.
- Eval task metadata loads in one batch.
- The white-label page states only terms the agreement backs.

### Fixed

- A secret value that no environment variable can carry (a NUL byte, or more than 128 KiB) is refused at write and never takes a sandbox down.
- A large `kortix.yaml` no longer stalls the API.
- Dictation reaches the server again on the latest mobile app.
- Self-hosted config archives use the project snapshot store instead of Supabase Storage.
- Repair credentials are released when a rotation fails.
- Security: patched scanner and daemon lockfiles, and Slack HTML is stripped from channel text.
