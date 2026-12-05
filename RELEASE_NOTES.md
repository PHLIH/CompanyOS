Bring your own Git repository, per-member usage, and faster App pages

### New
- Move a managed workspace repository to your own GitHub, GitLab, or Bitbucket repository, keeping its Git history. Workspace security settings now show where the workspace configuration is stored and offer repository migration.
- Revert a merged change request from its change-request page.
- Usage settings show spend per member and per model. Audit log, usage and access settings share one layout.
- Send several titled files in one Slack message.
- The desktop app has a sidebar toggle and Back and Forward buttons in the title bar.
- Mobile opens faster, keeps messages you send offline and delivers them when you are back, and copies and shares session links with the same access checks as the web app.

### Improved
- Workspace settings use a consistent card layout, and settings lists share one alignment. Mobile workspace management is in one place, and the Library list shows small file previews.
- Mobile pickers fit their sheets and remember agent and model choices per session. The library, review, sidebar and threads are cleaner, with lighter polling and uploads.
- Workspaces using config volumes read their configuration from the volume, and a configuration change is checked the same way on either store.
- Agents build cleaner, less crowded interfaces.

### Fixed
- Kortix Apps pages that load many files at once, such as the DPA signing page, load reliably and faster: each App port now uses one Platinum access token instead of one per file.
- A workspace transfer is refused while another workspace's repository signs in through its Git connection.
- Private work stays private unless its owner allows administrator access in Security settings. Audit-log searches and pages respect the reader's access.
- A forked sub-agent session copies the whole session, its last step and its workspace files.
- The EU data boundary card shows where data is stored.
- A mention chip keeps its colour after you send it. Help has one place, at the foot of the sidebar.
- A config-volume outage no longer looks like an empty configuration.
- Git clients display repository-access refusals instead of an opaque discovery error.
- Workspace handlers can read their own App events.
- Question-card controls fit phone screens. Mobile loading indicators stay centered, and idle chats no longer leave extra footer space.
- Restored notification guidance and strengthened release checks for UI behavior, workspace fixtures, migrations and cleanup.
- A third-party library that starts processes is updated to close a published security advisory.
