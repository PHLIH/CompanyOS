Browser accounts, Kortix inboxes, connectors you build as Apps, and change request reverts

Browser accounts, Kortix inboxes, connectors you build as Apps, and change request reverts

### New

- **Agents can use websites as you, with Browser accounts.** An agent signs in to a site once in a visible browser, then works there headless; agents can add your Browser account themselves when a task needs one. (#13788, #13805, #13810)
- **Kortix inboxes in one click.** A workspace gets its own email inbox, paid from credits at Resend's price. (#13798, #13803)
- **Apps show their own icon.** Each App has its own favicon, and agents ship one with the App. (#13807, #13811)
- **Revert a change request.** Undo a merged change request from the CLI, the web app or the mobile app. (#13758)
- **Pick your tools during onboarding.** Choose from the full app list, then connect each in one click. (#13742)
- **Connect more MCP servers in one click.** Servers without client registration now sign in without a client ID. (#13786)
- **Download the original HTML** from the artifact viewer. (#13739)
- **Watch an agent browse, and take over.** With the `session_browser` flag, a session browses in a cloud browser that you watch live and can take control of. The browser starts before the agent's first call, runs next to the session's computer, and an agent can hand it to you and resume when you select Done. Session browsers let the platform pick the network per site, and Browser accounts keep one address. (#13808, #13826, #13836, #13841, #13846, #13847, #13855, #13858)
- **Build your own connector as an App.** An App can be a connector with its own events and actions that agents and triggers use. (#13819)
- **`kortix events catalog`** lists every event type a trigger can listen to. (#13820)

### Improved

- **One form to create a workspace,** on both routes, with Advanced collapsed below Create. (#13777, #13789)
- **Settings are easier to scan.** Feature flags sit in four groups, experimental flags are marked behind a Show experimental switch, and Security moves into General. The US sandboxes setting locks after a workspace's first session. (#13730, #13767, #13737)
- **Apps and Artifacts are separate pages again.** The single Library page is behind the `library` flag. (#13776)
- **The desktop title-bar toolbar** is behind the `desktop_toolbar` flag. (#13779)
- **The Claude sign-in code has its own labeled field.** (#13775)
- **Mobile:** queued messages show once, and the queue matches the chat. (#13773)

### Fixed

- **Change requests merge and revert once,** also when git is flaky. (#13728)
- **Slack posts once per answer:** no duplicate replies, and buttons only on the newest status post. (#13738, #13740, #13748, #13750)
- **Embedded child sessions** open their own files, images and previews. (#13732, #13759, #13782, #13785)
- **Payments:** an agent stores a card a person sends in chat, and a card's billing address keeps only the parts the person gave. (#13795, #13799)
- **Usage:** the cost summary lists member spend only for members you can see. (#13764)
- **Connectors:** disconnecting an OAuth connection revokes it upstream after the change is saved. (#13765)
- **Model setup opens** when you send a message with no model. (#13772)
- **The model picker loads** without a hard refresh. (#13809)
- **Browser accounts:** a failed add leaves no account behind when the browser platform is down. (#13832)
- **Agents read pages faster:** lean page snapshots and pages read as text, and agents learn the browser does not solve captchas yet. (#13843, #13844)
- **The download page opens without a loader,** and the release notice can be dismissed over the chat controls. (#13749, #13787)
- **Workspace Git copy** names only the Git hosts that are configured. (#13784)
- **The subprocessor list** names only the vendors production uses. (#13729)
- **Security:** sandbox previews refuse `//` paths, the hosted MCP server no longer offers the `kortix` CLI tool (use `call_api` and `run_command`), the git push gate checks each packet length and keeps its CPU, memory and output bounded on every push, Browser account proxy credentials stay on the account, audit events are retried when the database refuses a connection, cleared sign-in cookies keep their protections, public shares no longer echo the caller's origin, preview links open with a single-use ticket instead of the session token, credentials in link paths stay out of logs, and sign-out clears the page cache. `cross-spawn` is 7.1.1. (#13790, #13812, #13814, #13825, #13828, #13804, #13815, #13753, #13760, #13830, #13831, #13852, #13861)

- **Billing:** a browser captcha solve is charged per solve, like residential proxy traffic. (#13845)

### Removed

- **Pipedream connectors are removed.** Existing `kortix.yaml` entries keep syncing with a warning. The SDK drops its Pipedream exports, so this is a minor version. (#13725)


