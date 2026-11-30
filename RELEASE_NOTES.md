Pinned triggers stay pinned, queued commands run, and refusals say why

### New
- Custom model providers hold up to 500 models, and `--import-models` reads the endpoint's own model list with the saved key. (#13345)
- `kortix secrets request NAME --scope provider` asks a person for a model provider key. The key is saved under Models → Providers, where the gateway uses it. (#13341)
- A session's agent can read, wake and copy files from every session it may message. (#13336)
- New workspaces always get a Kortix-managed repository. (#13330)

### Improved
- A failed App deploy explains itself. Before the failed machine is removed, the release log keeps its diagnostics: the App supervisor's state, the listening ports, the mounted volumes and the last app output. (#13333)
- Refusals say why. An agent that cannot read a session gets the reason instead of "not found", a session you can only read answers `session_read_only`, and a Git refusal names the grant it needs. (#13332, #13328, #13334)
- `kortix secrets ls` shows when a secret is withheld from the agent, and why. (#13341)
- The session chat stays in order, holds still, and re-renders less. (#13361)
- Kortix email is sent from kortix.com. (#13342)
- The first-workspace form is shorter. (#13349)
- The mobile app sends product events to analytics, without session replay or tap autocapture. (#13353)
- Agents and docs say that a blocked name does not resolve, now that DNS is filtered. (#13337)

### Fixed
- A pinned trigger never delivers to another session. When its session cannot take the prompt, the run fails with the reason and the fix. (#13328)
- A queued or steered extension command (`/name`) runs its handler instead of reaching the model as text. (#13327)
- A running session gets repository access as soon as its agent's grant allows it, with no restart. (#13334)
- An agent's message to its own sub-session is delivered after the parent session is shared. An agent message that cannot be delivered now tells the sender. (#13331)
- Only someone who can open a private session can see or answer its questions. (#13357)
- My Kortix receives the network-enforced and broker secrets its person can use. (#13356)
- Network-enforced secrets work on sandboxes that connect over IPv6. (#13341, #13346)
- An MCP connector that uses an API key asks for the key instead of opening a sign-in. An account shared with an agent works in that agent's sessions. Sign-in works with servers that register public clients only. (#13335)
- Change requests show their latest push, in the API and in `kortix cr show`. (#13329, #13343)
- `kortix sessions chat` for a session's own id works from a clone linked to another workspace. (#13327)
- `kortix triggers info` finds triggers created at runtime, and trigger run lists say how many runs they leave out. (#13328)
- App viewer sessions keep their second-factor check for the full 8 hours, and App module files no longer answer 202 while the App starts. (#13333)
- Apps in accounts without funds no longer fail a refresh every hour. (#13355)
- A replayed inbound email is answered as a duplicate. (#13329)
- Each saved memory page is a history version again. (#13351)
- Message reactions follow a workspace transfer and a purge. (#13347)
- Copying a message and decoding icon links take linear time on any input. (#13348)
