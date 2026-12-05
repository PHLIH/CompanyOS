---
name: kortix-session-browser
description: "This workspace's agent-browser runs in a cloud browser the person can watch and take over, not in this computer. Load before browsing a website, before opening a page served by this computer (localhost), before uploading or downloading a file in the browser, and when an agent-browser command answers `Auto-launch failed: Plugin 'kortix'`."
metadata:
  kortix-feature-flag: session_browser
---

<skill name="kortix-session-browser">

<overview>
Every `agent-browser` command here drives this session's **cloud browser**,
not a Chromium in this computer. Nothing changes in how you call it:
`agent-browser open <url>`, `snapshot -i`, `click @eN`, `fill`, `screenshot`,
`auth login … --credential-provider kortix` all work as documented.

- The first command starts the browser (a few seconds, up to a minute on a
  cold start). Every later command uses the same browser.
- The person watches it live in the session's **Cloud browser** panel and can take
  control. While they hold it, your clicks, typing and navigation are refused
  with an error that names the handoff; reading the page still works. Wait and
  try again, or ask them in the chat.
- It is headless unless the workspace picks headful; the person can watch
  either way. By default it leaves through a residential network in the
  workspace's country, with a desktop fingerprint: sites see a normal visitor.
- When the session uses a Browser account (`kortix connectors call
  kortix-browser open`), this browser IS that account's browser, signed in.
- Drive the tab in front. A tab behind another one (the person opened a tab
  in the panel) takes each click about 5 s later: `agent-browser tab list`,
  then `agent-browser tab <id>` to bring yours back.
- It is deleted when the session ends, when it is idle for about ten minutes,
  or when you run `agent-browser close`. The next command starts a fresh one,
  signed out. Do not run `agent-browser close` in the middle of a task.
</overview>

<tips>
- A site you revisit or sign in to: use its Browser account (kortix-browser-accounts
  skill). A saved profile loads about 2x faster and sends about 30x fewer bytes.
- Google search through this browser often gets Google's "unusual traffic" page
  (residential network): use web search for searching, the browser for the pages.
- A captcha image challenge or a "verify you are human" page is not solved by
  the browser alone: ask the person to take control and solve it.
- Never use a login page as a liveness check: open the account's own page.
</tips>

<limits>
The browser runs in the cloud, so it cannot reach this computer:

- **Pages served here** (`localhost`, `127.0.0.1`, a dev server you started):
  open them in this computer's own browser instead:
  `AGENT_BROWSER_PROVIDER= agent-browser --session local open http://localhost:3000`.
  Keep `AGENT_BROWSER_PROVIDER= … --session local` on every command for it.
- **Uploading a file** (`agent-browser upload`) is refused: the browser cannot
  read files from this computer. Use the local browser above when the site
  allows it, or ask the person to upload it in the Cloud browser panel.
- **`agent-browser download`** is refused. Fetch the file with `curl` when it
  needs no sign-in, or use the local browser.
- **Cookies and saved state** cannot be read: `cookies get` and `state save`
  are refused, so a login stays out of your reach. `cookies set` works.
</limits>

<status>
`kortix browser status` says where the browser runs and why the last launch
went there.

- `Auto-launch failed: Plugin 'kortix'` with status **starting**: the browser
  is still starting. Run the same command again.
- `CDP connect timed out`: the browser answered slowly in its first seconds.
  Run the same command again; it connects to the same browser.
- **refused** with `insufficient_credits`: the workspace is out of credits.
  Tell the person; do not retry.
- **refused** with `session_browser_account_not_open`: the session holds a
  Browser account whose browser is closed or whose `open` ran out. Run
  `kortix connectors call kortix-browser open` again, then the same command.
- **local**: the cloud browser is unavailable right now (the reason is shown),
  and agent-browser uses this computer's browser. Nobody can watch it in the
  Cloud browser panel then.
</status>

</skill>
