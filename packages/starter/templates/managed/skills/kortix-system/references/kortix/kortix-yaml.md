# kortix.yaml: key reference

The example is in `SKILL.md` → `<manifest>`. This page lists the keys and
rules. The schema is the authority: `kortix schema` prints it
(https://kortix.com/schema/kortix.schema.json). `kortix validate` also
checks the cross-key rules. Unknown keys are errors.

The format has no version. It changes only by adding optional keys whose
defaults keep today's behavior, so a valid file stays valid.

## Top-level keys

| Key | Holds |
| --- | --- |
| `default_agent` | The agent that runs when nothing names one, and the agent My Kortix starts when it names none. A declared, enabled agent that is not `mode: subagent`, or `mykortix` when My Kortix is on. Omitted: My Kortix when it is on. |
| `project` | `name`, `description`: shown in the dashboard. |
| `imports` | Repository paths of more YAML files or folders (below). |
| `env` | `required` and `optional` secret names. Values live in Kortix, never here. |
| `environments` | The machines agents work on: name → image, size, network, repos, setup (below). |
| `default_environment` | The environment of every agent that names none. Omitted: the Kortix image, open internet. |
| `skills` | Registry: name → folder that holds `<name>/SKILL.md`. |
| `tools` | Registry: name → `.ts`/`.js` module (`tools.md`). |
| `commands` | Registry: name → `{ description, prompt \| prompt_file }`. |
| `extensions` | Registry: name → `{ pi: <npm pin or repo path> }` (`../pi.md`). |
| `connectors` | List of connectors (the `kortix-connectors` skill). |
| `apps` | Map of Apps and their settings (the `kortix-apps` skill). |
| `triggers` | List of triggers (below). |
| `policy`, `policies`, `approvals` | Connector call policies and how long a held call stays decidable (`approvals.ttl`: `30m`, `4h`, `7d`; default 24h). Approve runs the held call once, as its caller, and resumes the agent with the result: the agent does not repeat it. A caller without a workspace-scoped token repeats it within 15 minutes. |
| `builtin_agents` | `my_kortix: true` adds My Kortix, the built-in agent (slug `mykortix`). Absent, `false` or an unreadable file = off. |
| `spaces` | Work in progress: channels per area of work (below). |
| `agents` | Map of agent name → agent block. Omitted: My Kortix only. |

## Agent block

| Key | Value |
| --- | --- |
| `description` | What the agent does. The caller of `agent` reads it. |
| `mode` | `primary`, `subagent` or `all`. A subagent target needs `subagent` or `all`. |
| `prompt` / `prompt_file` | The system prompt inline, or a repository `.md` path. Not both. |
| `model`, `variant` | Model id and reasoning tier. Omitted: the workspace default. |
| `temperature`, `top_p`, `steps` | Sampling, and the most model steps in one turn. |
| `hidden` | `true` hides the agent from pickers. (`color` and `options` validate; pi ignores them.) |
| `permission` | Tool rules (`../pi.md` → Permissions): `allow`, `ask` or `deny`; `"*"` and `all` also mean `allow`. Omitted: `allow`. No `skill` or `task` key. |
| `enabled` | `false`: no session can start with this agent. Default `true`. |
| `codemode` | `on` (default), `only`, `off`. |
| `tools` | `"*"`, `none`, a list, or `{ exclude: [names] }`. Set it on every agent: omitted is every tool, with a warning. |
| `skills`, `extensions` | `"*"`, `none` (default), registered names, or `{ exclude: [names] }`: every one but those. Kortix skills count as registered. |
| `subagents`, `commands` | `"*"`, `none` (default) or registered names. `subagents` is who this agent may call with the `agent` tool. |
| `connectors`, `secrets`, `apps` | `"*"`, `none` (default) or names. |
| `policy_sets` | Connector slug → policy set name for this agent. |
| `kortix_permissions` | `"*"`, `none` (default) or a list of `workspace.*` values (`project.*` names still validate). |

`"*"` is every name, on every grant above. Quote it: a bare `*` is a YAML
alias, so `tools: *` does not parse and `kortix validate` prints the quoted
line. `all` is the accepted alias, and a list that holds `"*"` is every name
too.
| `environment` | The `environments` entry its sessions run in, or `default` (the Kortix image, open internet). Omitted: `default_environment`. A name `environments` does not declare is a sandbox template made in the dashboard (a warning). |
| `space` | Work in progress: the space the agent works in. Grouping only, never a grant. |

## spaces (work in progress)

A space is a channel for one area of work, with configured tabs
(`goals`, `apps`, `artifacts`, `files`, `app`, `artifact`, `link`, `board`).
It grants nothing. Spaces show only while the workspace flag
`chat` is on; it is off by default, and while it is off the
keys are kept but have no effect. A Goals tab needs `goals` (off by
default). Do not build a space
unless the user asks and `kortix workspaces features` lists
`chat` on.

```yaml
spaces:
  sales: { label: Sales, order: 1, tabs: [{ type: apps }, { type: files, path: sales }] }
agents:
  closer: { space: sales, prompt: You run the sales pipeline., tools: "*" }
```

## Registries

- A name is lowercase words joined by `-`, 64 characters at most (tools:
  snake_case). A `kortix-` skill name is reserved.
- A skill folder must end in the skill's name: `skills: { triage: skills/triage }`.
- A command sets exactly one of `prompt` or `prompt_file`. `$ARGUMENTS` and
  `$1`, `$2`, … take the arguments. A command runs on the agent that
  enables it.
- An extension sets `pi`: `"npm:<package>@<x.y.z>"`, a repository path, or
  `{ source, extensions, skills, prompts, themes }` to load part of a package.
- A skill, command or extension reaches only the agents that grant it. A
  tool reaches every agent whose `tools` allows it.

## kortix_permissions

Whether an agent may use the Kortix API (the CLI, the API and Git), and the
older way to limit it.

- An agent's access has three parts, the same words a person's access uses:
  its **role** (the most it can reach; Members and the agent's Role page set
  it, default: every permission an agent may hold), its **connectors**
  (Kortix is one), and its **rules** on each connector (Allow, Ask, Block;
  Connectors › Kortix › Tools & rules).
- `kortix_permissions: "*"` turns the Kortix API on: the role and the Kortix
  rules decide. This is the Kortix switch on the agent's Connectors page.
  Omitted or `none`: off. Write `"*"` and narrow with the role and rules.
- A list still works: listed values run, every other one is blocked, and no
  rule can ask a person first. The agent's Role page shows it and offers "Use
  role and rules", which writes `"*"`.

- `kortix validate --scopes` prints every grantable value. Write the
  `workspace.*` names. `"*"` (alias `all`) is every grantable value. The older
  `project.*` names still validate and grant the same action; `kortix validate
  --fix` rewrites them to their `workspace.*` names and keeps `"*"`.
- Every workspace action is grantable except the people-only ones: minting
  credentials (`workspace.token.create`, `workspace.token.personal.create`,
  `workspace.credentials.issue`, `workspace.gateway.keys.manage`) and moving
  money (`workspace.billing.write`, `workspace.account.delete`,
  `workspace.delete`). No agent session holds them, whatever its grant.
- Your effective grant is your `kortix_permissions` within your ceiling role.
  `workspace.read` in your own workspace is always granted.
- Old names (`project.cr.*`, `project.customize.*`) still validate and are
  rewritten to the current values. Write the current values.
- You grant only what you hold, in the agent editor, a scope route or a
  merged CR.

| `403` code | Meaning | Do |
| --- | --- | --- |
| `agent_scope_insufficient` | The action (`workspace_action` in the body) is not in your `kortix_permissions`. | Propose a CR that adds it. |
| `agent_ceiling_insufficient` | Your ceiling role does not allow it. | Ask an admin. |
| `agent_human_only_action` | Only a person may do it. | Ask the user. |
| `agent_not_accessible` | The person may not run that agent. | Ask the user. |
| `agent_grant_escalation` | You tried to grant more than you hold. | Ask the user to grant it. |
| `credential_fence_refused` | This credential is bound to one workspace, and the route is outside it. | Run it in that workspace, or ask the user. No grant changes it. |

`kortix whoami --token-only` prints your grant. It says `none` right after a
`kortix.yaml` change? The change broke your grant: revert it first.

## imports

```yaml
imports:
  - triggers/          # every .yaml/.yml below it, any depth, sorted by path
  - agents.yaml        # one file
```

- Paths are relative to the repository root: no `..`, no absolute path, no
  glob. At most 8 levels and 200 files.
- An imported file declares only `triggers`, `connectors`, `agents`,
  `environments`, `apps`, `tools`, `skills`, `commands`, `extensions` and
  `imports`.
- One name lives in one file. A duplicate fails the whole manifest.
- A dashboard, CLI or API edit lands in the file that declares the entry;
  a new entry lands in `kortix.yaml`.

## env

`required` and `optional` are lists of secret names (`^[A-Z_][A-Z0-9_]*$`,
at most 64 characters, no `KORTIX_` prefix). A session starts without a
`required` value: its system prompt then names each missing one, and the
agent mints one secret link for all of them before work that needs them. Set
a value with `kortix secrets set` or a link (`credentials-and-setup-links.md`);
the session sees it on its next prompt.

## environments

An environment is the machine an agent works on: its image, its size, its
outbound network, and what the session prepares when it starts. An agent
names one with `environment`; `default_environment` covers the rest.

```yaml
environments:
  research:
    name: Research              # the dashboard label; default: the key
    image: python:3.12-slim     # or dockerfile: Dockerfile.ml, or dockerfile_inline: |
    cpu: 2                      # cores
    memory: 4                   # GiB
    disk: 20                    # GiB
    network:
      allow: [pypi.org, files.pythonhosted.org, "*.githubusercontent.com"]
    repos:
      - { path: /workspace/app, sparse: [src] }
    setup:
      - pip install -r app/requirements.txt
      - { run: make seed, cwd: app }
  offline:
    network: { allow: [] }      # no internet; the Kortix image
default_environment: research
agents:
  researcher: { prompt: Research., tools: "*", environment: research }
  reviewer: { prompt: Review., tools: "*", environment: offline }
```

| Key | Holds |
| --- | --- |
| `name` | The label in the dashboard. |
| `image` / `dockerfile` / `dockerfile_inline` | At most one: a public image with a tag or digest, a Dockerfile path in the repository, or the Dockerfile text itself (`dockerfile_inline: \|`, starts with `FROM`). None: the Kortix image. |
| `cpu`, `memory`, `disk` | Cores, GiB, GiB. Default: the platform default. |
| `entrypoint`, `container_runtime` | The container entrypoint; `true` runs Docker inside the sandbox. |
| `network` | Outbound access (below). Omitted: open internet. |
| `repos` | Clones onto the session branch: `path` under `/workspace`, optional `sparse` folders. Needs `workspace.gitops.read` on the agent. |
| `setup` | Steps after the clones: a command, or `{ run, cwd }`; each its own shell, in the first clone's folder unless `cwd` says otherwise. |

- An environment that sets `image`, `dockerfile`, `dockerfile_inline`, `cpu`,
  `memory`, `disk`, `entrypoint` or `container_runtime` is built as its own
  image when the CR merges (`kortix sandboxes builds`); sessions that start
  after the build use it. One that sets only `network`, `repos` or `setup`
  runs on the Kortix image and builds nothing.
- `network`, `repos` and `setup` apply per session; they never change the
  image. `repos` and `setup` run in the background after the session starts
  and never hold its first turn; progress is in `/tmp/kortix/workspace-setup.json`.
- `kortix validate` lints each Dockerfile, inline ones too: no `COPY` from
  the repository, no `RUN` heredoc, a Debian-family base.
- Kortix adds its own layer on top of every image: the CLI, the daemon,
  agent-browser, the document tools, and on an `ubuntu:24.04` base the desktop.
- `default` is reserved: the Kortix image with open internet. An
  environment cannot take that name.
- A package installed in a session can be gone when it reopens. To keep one
  for every session, put it in the environment's image
  (`dockerfile_inline: |` with `FROM ubuntu:24.04` and a `RUN apt-get install
  -y --no-install-recommends <pkg>` line), point the agent at it, run
  `kortix validate`, then open a CR.
- Changing `environments`, `default_environment` or an agent's
  `environment` needs `workspace.sandbox.write`.

### network

The sandbox's outbound network. The sandbox provider enforces it outside the
sandbox, on the host (Platinum: nftables and an SNI/Host egress proxy), so a
program in the sandbox cannot turn it off or ignore it.

| Value | Reaches |
| --- | --- |
| omitted | The whole internet. |
| `allow: [entries]` | Only these. `allow: []` is no internet. |
| `deny: [ranges]` | The whole internet except these IPv4 addresses and ranges (each `/8` or narrower). Not with `allow`. |
| `residential_proxy: true` or `{ country: us }` | Web traffic leaves through a residential IP address, billed per GB from credits. Sessions start only where the deployment offers it. |

An `allow` entry is a domain (`api.example.com`), a wildcard for its
subdomains (`*.example.com`, which does not match `example.com` itself), an
IPv4 address or an IPv4 CIDR range. At most 56 entries.

- Kortix's own hosts stay reachable under every policy: the API (and with it
  the `kortix` CLI, git and the secrets relay), the model gateway and the
  stores the sandbox boots from. A session never cuts itself off.
- A domain covers ports 80 and 443, matched by the TLS SNI or the HTTP Host.
  Any other port, SSH (`git@host:22`) included, needs an address or a range.
  Clone over HTTPS.
- IPv6, UDP and QUIC are refused under `allow` and `deny`.
- A blocked HTTPS connection closes without a reply; a blocked HTTP request
  returns `403` with `X-Platinum-Egress: blocked`. `kortix sessions network`
  lists the session's policy and every blocked destination (host, port,
  count), never a path or a body.
- A restricted network runs on Platinum only. On another provider the session
  does not start (`[network-policy]`); it never falls back to open internet.
- A change applies at once: a merged CR updates every running sandbox of the
  workspace, and a stopped one takes it before it starts again.
- A secret delivered at the network edge (`kortix secrets delivery … egress`)
  is spent by Kortix, outside the sandbox: its hosts need no `allow` entry.
- Common hosts to allow: npm `registry.npmjs.org`; PyPI `pypi.org`,
  `files.pythonhosted.org`; GitHub `github.com`, `codeload.github.com`,
  `objects.githubusercontent.com`; Debian/Ubuntu packages `deb.debian.org`,
  `security.debian.org`, `archive.ubuntu.com`, `security.ubuntu.com`; Go
  `proxy.golang.org`, `sum.golang.org`; crates `crates.io`, `static.crates.io`,
  `index.crates.io`.

## triggers

```yaml
triggers:
  - slug: digest
    on: { cron: "0 0 9 * * 1-5", timezone: Europe/Berlin }
    run: { agent: writer, prompt: "Write the digest." }
  - slug: deploy-hook
    on: { webhook: { secret: DEPLOY_HOOK_SECRET } }
    run: { prompt: "Check the deploy {{ body.id }}." }
  - slug: nightly-sync
    on: { every: 24h }
    run: { app: crm-sync, path: /sync }
  - slug: handle-reply
    on: { event: reply.received, app: inbox-poller }
    run: { prompt: "Answer {{ event.data.subject }}." }
  - slug: verify-prod          # flat form: a merged change request has no on: shape
    type: change_request
    filter: { base: main }     # optional: merges into main only
    agent: writer
    prompt: "CR #{{ change_request.number }} merged. Verify prod."
```

| `on:` | Fires |
| --- | --- |
| `cron` (+ `timezone`, default UTC) | At each slot of a 6-field croner expression, at most once a minute. |
| `every` | Each fixed period: `5m`, `2h`; at least `60s`. |
| `at` | Once, at an ISO-8601 instant. |
| `webhook: { secret: <NAME> }` | On a signed `POST /v1/webhooks/workspaces/<workspace_id>/<slug>` (the older `/v1/webhooks/projects/<workspace_id>/<slug>` answers the same). |
| `event: <name> \| "*"`, `app: <slug>` | When that App posts the event (`../scheduling.md` → Watch 24/7). |
| `event: <TYPE>`, `connector: <slug>` | When the connected app reports that event (flag `event_triggers`; types: `kortix triggers events --connector <slug>`). |

| `run:` | Does |
| --- | --- |
| `prompt` (+ `agent`, `model`, `session`, `session_key`, `session_id`) | Prompts an agent session. Without `agent` it runs `default_agent` (My Kortix when it is on and `default_agent` is omitted). |
| `app` (+ `path` default `/`, `method` `POST` or `GET`, `payload`) | Calls the App. No session, no model. |

- Other fields: `slug` (required, `[a-z0-9][a-z0-9_-]{0,127}`, unique across
  all files), `name`, `enabled` (default `true`), `filter` (dotted path →
  value that must match).
- `session`: `fresh` (default, a new session each fire), `reuse` (one
  long-lived session), `keyed` (with `session_key`), `pinned` (with
  `session_id`).
- `run:` takes `prompt` or `app`, never both.
- `type: change_request` fires once per merged change request of the
  workspace. `filter.base` is the branch it must merge into (any when absent);
  other `filter` keys match the payload as on any trigger.
- Webhook auth: `X-Kortix-Signature: sha256=<hex>` (or `X-Hub-Signature-256`)
  = HMAC-SHA256 of `<timestamp>.<body>` with the secret, plus the
  **required** `X-Kortix-Timestamp` (epoch seconds, within 5 minutes), so a
  captured delivery cannot replay. A signature without the timestamp, or of
  the bare body, is refused `401`. Or the static token: the secret as
  `X-Kortix-Token` or `Authorization: Bearer`, no timestamp. A plain GitHub
  webhook signs the bare body, so it uses the static token. Answers: `202`
  queued, `200` skipped (paused or capped), `401` for every miss before
  authentication (no such enabled webhook trigger, bad signature, missing or
  stale timestamp), `402` no usable model.
- Stop one trigger, or all: `../scheduling.md` → Stop a trigger.

Prompt variables, `{{ dotted.path }}` (a missing value renders empty; an object
or list renders as JSON; `{{ payload }}` is the whole payload). `run.payload`
adds fixed values under the fire's own keys; `kortix triggers fire <slug>
--dry-run --payload '<json>'` prints the rendered prompt and starts nothing:

| Fire | Variables |
| --- | --- |
| Every fire | `trigger.slug`, `trigger.type` |
| Schedule | `cron.schedule`, `cron.timezone`, `cron.scheduled_for`, `cron.last_scheduled_for` (empty on the first fire). No `fired_at`. |
| Webhook | `fired_at`, `body.*`, `headers.content_type`, `headers.user_agent`, `headers.forwarded_for` |
| App event | `event.name`, `event.data.*`, `event.id`, `event.emitted_at`, `app.slug` |
| Change request merged | `fired_at`, `change_request.cr_id`, `.number`, `.title`, `.base_ref`, `.head_ref`, `.merge_commit_sha` |
| Manual fire (`kortix triggers fire`) | `source`, `actor`, `message`; `--payload` deep-merges over them |

## Problems

`kortix validate` exits `1` on an error, unknown keys included. `kortix
ship`, the CR merge and every Kortix write refuse such a file. A file
already on the default branch never stops the workspace. What runs with an
error:

| The error is in | At run time |
| --- | --- |
| An unknown key, anywhere | Ignored. |
| An agent or a trigger | That entry is off. A session that names the agent fails with the issue. |
| A connector, App, skill, tool, command, extension or space | That entry is gone. |
| An environment | That environment is gone, and every agent that runs in it is off: a broken `network` never becomes open internet. |
| `project` or `default_agent` | The key falls back to its default. |
| `default_environment` | The key falls back to its default (the Kortix image). |
| Anything else (`env`, `policy`, `policies`, `approvals`, `imports`, an unknown format version, YAML syntax) | No workspace agent runs. My Kortix runs when the file sets `builtin_agents.my_kortix: true`, so it can fix the file. |

Each rule only takes access away. The workspace page shows the errors and
the warnings without a fix id, with **Fix with My Kortix**. Every session's
system prompt lists the errors.

A deprecated key is not an error: it still works, and `kortix validate`
warns with its replacement and a fix id. Run `kortix validate --fix` to
rewrite every deprecated key (and the files `imports:` names) to the latest
shape, comments kept. Never write a deprecated key in new config.

An older format still works: Kortix reads it converted, each agent `.md`
frontmatter as the agent's keys and its body as the prompt. `kortix
validate` warns once (`fix: legacy-format`), lists what has no place in
this format, and validates the converted file. `kortix validate --fix`
converts the files: it writes kortix.yaml, keeps only the prompt in each
agent `.md`, and deletes the old files it replaces. Commit all of it in one
CR. The other CLI commands that edit the file refuse until it is converted.

## Edits from the dashboard and the CLI

`kortix.yaml` owns what it declares. The web app, the API and the CLI
(`--apply`) commit their edits to it on the default branch. A push that
edits the file applies on the next sync. To change a declared setting,
change the file or use a command that commits to it. Keep an entry's shape
when you edit it: an `on:`/`run:` entry stays `on:`/`run:`.
