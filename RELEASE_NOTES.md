Kortix moves to Frankfurt, workspace events, and agent and group budgets

### New

- **Kortix runs in Frankfurt.** The database, API, gateway, file storage and email moved from London and Ohio to Frankfurt (eu-central-1). The subprocessor list shows the new locations.
- **Workspace events.** The workspace runs on one event log. Event triggers start work from it, and a live Events tab shows it.
- **Agent and group budgets** sit next to the workspace budget.
- **Pause a model provider account**, or stop using it when it reaches a usage limit.
- **EU data boundary.** An account can turn on the EU data boundary. Features that send data outside the EU are refused, and model setup warns about a model that runs outside the EU. `kortix accounts data-boundary` takes `--workspace` like other commands.
- **Primary agents.** `primary: true` is the only difference between agents. A trigger session can start the agents named in its subagents list.
- **One Apps and extensions page** for every download, and one Apps library row in the sidebar for Apps and artifacts.
- **The command palette** is organized around commands, with nested sub-palettes.

### Improved

- **An agent run folds under one "Worked for" line,** on web and on mobile.
- **The ChatGPT sign-in step** says to turn on device code sign-in for Codex first.
- **A reminder set while triggers are paused** shows how to run it.
- **Roles and agents can hold `project.config.automerge`.**
- **Model routing:** picks of Kimi K3.1 Pro move to Amazon Ergo, and picks of the abliterated Kimi move to the abliterated DeepSeek, once Platinum drops them.

### Fixed

- **Sign-in links:** a mail scanner that opens a sign-in link can no longer use up the link or its code.
- **Email links** open on the Kortix web app, not on the Supabase host.
- **Security:** the MCP command bridge refuses a blocked command however its flags are ordered.
- **A large `kortix.yaml` no longer stalls the API.**
- **A secret value that no environment variable can carry** never takes a sandbox down.
- **Password managers** fill, generate and save workspace secrets.
- **A follow-up the agent already read** no longer shows Waiting in the chat.
- **Artifacts** keep their loaded pages across navigation.
- **A failed credential rotation** releases its repair credentials.
- **Eval task lists** fetch their metadata in one batch.
- **Self-host:** config archives use the project snapshot store, not Supabase Storage.
- **The white-label page** states only terms the agreement backs.
