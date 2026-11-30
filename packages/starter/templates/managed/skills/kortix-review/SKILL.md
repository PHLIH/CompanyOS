---
name: kortix-review
description: "The workspace's Review inbox: change requests, connector calls held for approval, and the outputs, decisions and batches agents submit for sign-off. Use `kortix review` to put your work up for a person's sign-off, report what waits in Review with a recommendation per item, and decide items when a person asks you to. Load before you submit work for approval, when someone asks what is in Review or asks you to go through it, approve or reject items, and when the API answers `review_own_item` or `review_origin_not_caller`."
---

<skill name="kortix-review">

<overview>
Review is one queue for the whole workspace. People see it on the web page
**Review**. The id tells you the source:

| Id | Item | A decision does |
| --- | --- | --- |
| `cr:<id>` | A change request (`kind: change`) | `approve` merges, `reject` closes, `changes` sends a note back to its session |
| `call:<id>` | A connector call a rule holds for approval (`kind: approval`) | Only a person decides it, on the card or in Review. Never you |
| a uuid | An output, decision or batch an agent submitted | `approve`, `reject`, `changes`, `answer` (a decision; the note is the answer), `dismiss` |

Segments: `needs_you` (open), `waiting` (open, waits on someone else),
`done`. `origin_session_id` is the session that raised the item. Yours is
`$KORTIX_SESSION_ID`.
</overview>

<submit>
## Put your work up for sign-off

`kortix review submit --kind output|decision|batch --title "<what>"
--summary "<why, one line>" --risk none|low|medium|high --detail '<json>'`.
Put what the person must judge in `--detail` (`{"preview":"<the draft>"}`).
The item is your session's: it always records your session as the origin.
Then set up a wake-up for the verdict (`kortix-system` →
`references/scheduling.md` → Follow-through).
Withdraw an item that is no longer needed: `kortix review act <id> dismiss`.
</submit>

<review>
## Go through the inbox

1. `kortix review ls --segment needs_you --json`. Filter with `--kind`.
2. `kortix review show <id> --json` for each item you report on. Read
   `detail`. For a `cr:` item, also `kortix cr diff <n>`.
3. Report to the person: per item the id, what it is, your recommendation
   (approve, reject or changes) and the reason in one line. Quote the risk.
4. Decide only when the person asked you to and your grant holds
   `workspace.review.act` (`kortix whoami --token-only`):
   `kortix review act <id> <verdict> --message "<reason>"`. Several native
   items at once: `kortix review bulk <verdict> <id> …`. A `cr:` item takes
   `approve`, `reject` or `changes`.
</review>

<rules>
## What the API refuses

- `403 review_own_item`: your own session raised the item. A person signs off
  your own work. Tell them it waits in Review. `dismiss` still works.
- `403 review_origin_not_caller`: `--session` named another session. Submit
  from your own session and omit `--session`.
- A `call:` item, from any session: `403 APPROVAL_REQUIRES_HUMAN` (in a bulk
  result: `forbidden`). Send the person to the card or to Review.
- A `403` that names `project.review.act`: your grant does not hold it.
  Recommend, and the person decides.
- Never decide an item a person did not ask you to decide.
</rules>

</skill>
