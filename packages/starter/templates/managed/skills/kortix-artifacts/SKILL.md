---
name: kortix-artifacts
description: "Default delivery for briefs, reports, plans, research, comparisons, decks and dashboards: private artifacts shown with show. Load for readable deliverables, artifact links or revisions. Short answers stay in chat; honor explicit file formats."
---

<skill name="kortix-artifacts">

<checklist>
Before every publish:
1. **Title = a name**, 2–4 words, no colon, dash or arrow: `--title "Scheduler migration"`,
   never `--title "Scheduler migration: off the cron VM"`. The explanation goes in
   `--description`, one sentence shown under the title.
2. **Private unless told otherwise.** A named person ("send it to Ada") →
   `--with <email>`. Only an explicit "everyone in the workspace" →
   `--visibility project`. "The team" or "for review" names nobody: ask who,
   or share with the people named in the thread. In a private channel
   (`/drives/README.md` says so) never use `--visibility project` or `public`:
   the artifact stays private to the channel's members.
3. **Answer first**: the recommendation or result is the first paragraph.
4. **One artifact per thing.** Revising an existing one? Save into it (`--id`).
5. **Name the kind** of an html artifact: `--kind slides` for a deck,
   `--kind sheet` for a spreadsheet-like table page, `--kind page` for a
   dashboard, tool or any other page. A doc needs none (it is `doc`).
6. **Hand it over with `show`**: `url` = the artifact's app link, `title` = its
   name. The user sees it in the chat and opens it beside the chat. Then one
   line on what it shows.
</checklist>

<overview>
An artifact is a folder in the workspace's Drive, shared. Its files are ordinary
files (`index.md` for a doc, `index.html` plus its images and scripts for a
page). The artifact adds a place in the Artifacts gallery, a viewer, version
history (the Drive history of that folder) and share links. Keep a code change
in the repository.

Before you write one, read `references/design.md` (the page contract and the
design method). For any diagram, read `references/diagrams.md`.
</overview>

<when>
Default to a private artifact for briefs, reports, plans, research, comparisons,
decks and read-only dashboards. Use doc for prose and html for slides or layout.
Publish with `kortix artifacts publish`, then call `show` with its app link.
Short answers stay in chat. An explicit inline chart or cards request uses
`kortix-genui`; do not turn it into a saved deliverable unless asked.

Honor explicit PDF, DOCX, PPTX, XLSX, CSV, JSON or other file-format requests:
create that format, save it through `kortix-drives`, and show the file. Never
substitute HTML for a requested export. Code belongs in its repository; an
App with persistent shared data or sign-in belongs to `kortix-apps`.

Update an existing artifact with `--id`, never make a second copy. If publishing
is unavailable or refused, say why and show the local file when allowed. Never
broaden visibility, change grants or copy private-channel content elsewhere to
get delivery working. Sharing and private-channel limits are in `<checklist>`.
</when>

<method>
1. **Read the request.** Name the subject, the reader and the page's single
   job. Choose the type:
   - **doc** for words people read and edit (plans, specs, reports, memos);
   - **html** for anything that needs layout, charts, interaction or slides.

   Choose the treatment (utilitarian, UI or editorial) from
   `references/design.md`.
2. **Gather real content first.** Get real numbers with units and dates, real
   names of things, the user's own terms. Never use lorem ipsum. If data is
   missing, the page says so.
3. **Plan.** For html, write the token plan (colors, type roles, a layout
   line) as the `:root` block before anything else. For a doc, write the
   heading outline first.
4. **Write it once, well.** Lead with the answer. Follow the fundamentals in
   `references/design.md`.
5. **Name it.** Give it a `--title` and a one-sentence `--description` (rules
   below).
6. **Publish, look once, fix once.** See "Check once" in
   `references/design.md`. No loops.
7. **Hand it over.** Call `show` with the app link (`url`) and the name
   (`title`): the chat shows the artifact itself, and the user opens it beside
   the chat. End your reply with one line on what the
   artifact shows. Never paste its content into the chat. Mention the design
   in at most one plain sentence.
</method>

<naming>
Use the user's name for the thing, otherwise a specific short noun phrase.
Keep it stable across saves. The checklist owns title and description rules;
the doc's own heading may say more than its gallery title.
</naming>

<planning>
Plans, proposals and decision records are the most common artifact. Make each
one a **doc**, in this order. Skip a section that has nothing true to say.

1. `# <Name>`, then **the recommendation or the decision asked for** in the
   first paragraph: what to do, by when, and what it costs in time or risk.
2. **The problem**, stated as the problem ("signups drop 40% at the email
   step"), not as a pre-chosen solution.
3. **Options:** a table, one row per option, with columns for what matters
   (effort, risk, reversibility, what it unblocks). If the options differ in
   structure, add one mermaid diagram that shows the difference.
4. **The plan:** numbered steps, each with an owner or a done-when.
5. **Risks and unknowns:** one line each (what, why it matters, what resolves
   it).
6. **Next steps:** a task list (`- [ ]`) the reader can tick in the doc.

Write it for a reader who decides without asking you a question. Revise the
same artifact as the plan changes: its history keeps every earlier version.
</planning>

<types>
| Type | For | The file |
|---|---|---|
| `doc` | specs, reports, memos, plans | a **Markdown** file (`report.md`). Kortix renders and styles it; people edit it in place and export it as PDF. |
| `html` | decks, dashboards, mockups, tools | an **HTML** file, or a folder with `index.html` and its assets. Served exactly as written. |

`kortix artifacts types <type>` prints the format rules and a starter.

Every artifact also has a **kind**: the tab it shows under in the gallery.
Pass it with `--kind` when you publish an html artifact:

| Kind | For | Type |
|---|---|---|
| `slides` | a slide deck | html |
| `sheet` | a spreadsheet-like table page: rows and columns to sort, filter or read across | html |
| `page` | a dashboard, a tool, a mockup, any other page (the default for html) | html |
| `pdf` | an html artifact whose entry is a PDF (set by the server for a `.pdf` entry) | html |
| `doc` | a doc (always, and only, for a `.md`) | doc |

A kind that does not fit the type (`--kind slides` on a `.md`, `--kind doc` on
html) fails with `kind_mismatch`.

The document and HTML page contracts live in `references/design.md` (sections
2–4 and 8). Read it before writing; do not add scripts or HTML layout to a doc.
</types>

<publish>
Two ways, same result:

    kortix artifacts publish report.md --title "Q3 churn report"   # uploads to your Artifacts folder in Drive
    kortix artifacts publish ./deck --kind slides                   # a folder with index.html: a deck
    kortix artifacts publish ./pipeline --kind sheet                # a spreadsheet-like table page
    kortix artifacts publish ./dashboard --kind page                # a dashboard, a tool, any other page
    kortix artifacts add /Company/Plans/roadmap                     # shares a folder already in Drive (index.md or index.html)

A `.md` file is a doc; anything else is html. The command prints the artifact
id, its path in Drive and its app link. Hand it over with `show` (the app link
as `url`) and one line on what it shows. Never paste the content into the chat.

Sharing follows `<checklist>`; public means an explicit request for public or
anyone-with-the-link access. Ask before public links. Never publish secrets,
tokens or customer data.

    kortix artifacts share <id> --visibility project        # only when explicitly requested
    kortix artifacts share <id> --with ada@example.com      # named people
    kortix artifacts share <id> --visibility public         # ask first
</publish>

<update>
Change the artifact, never publish a second one. Edit its file in Drive, or:

    kortix artifacts pull <id> ./work                       # prints the entry_version
    # edit ./work/<file>
    kortix artifacts publish ./work/<file> --id <id> --base-version <entry_version>

`--base-version` refuses the save (exit 3, `version_conflict`) when someone
saved after you pulled, for example a person editing the doc: pull again,
merge, save. `kortix artifacts versions <id>` lists every save from the Drive
history; `restore <id> <version-id>` writes one back as a new save.
`kortix artifacts rm <id>` stops sharing; the files stay in Drive.
If the request also asks to share, share the artifact you saved as far as the
user asked: `--with <email>` for named people, `--visibility project` only for
an explicit "everyone in the workspace".
</update>

<quality>
- Say the answer first: the doc's opening paragraph, the deck's title slide,
  the dashboard's header.
- Real content only. Every number has a unit and a date. Every chart is drawn
  to scale.
- Decks: one idea per slide, large type, arrow keys to move.
- Never publish secrets, tokens or customer data. Use synthetic examples
  marked as examples.
</quality>

<commands>
| Command | Does |
|---|---|
| `kortix artifacts types [<type>]` | types; one type's format and starter |
| `kortix artifacts publish <file\|dir> [--title --description --visibility --kind]` | upload and share; `--kind slides\|sheet\|page` for html |
| `kortix artifacts add <folder> [--title --visibility --kind]` | share a folder already in Drive; its `index.md` or `index.html` stands for the folder, any other lone file is refused (publish it instead) |
| `kortix artifacts publish <file\|dir> --id <id> [--base-version v] [--kind k]` | save new content; `--kind` re-marks what it is |
| `kortix artifacts ls [--mine\|--shared\|--pinned] [--type t] [--search q]` | list |
| `kortix artifacts info <id>` / `open <id>` | details, path, links |
| `kortix artifacts cat <id> [path] [--version v]` / `pull <id> <dir>` | read |
| `kortix artifacts share <id> --visibility … [--with …]` | share |
| `kortix artifacts versions` / `restore` / `rename` / `pin` / `unpin` / `rm` | manage |

Add `--json` for machine-readable output. Permissions (a role's, and for an
agent its `kortix_permissions` in kortix.yaml):

| Permission | Lets you |
|---|---|
| `workspace.artifact.read` | list, open, read versions and files |
| `workspace.artifact.write` | publish, add, save, restore; rename and share your own |
| `workspace.artifact.manage` | rename, share or stop sharing anyone's |
| `workspace.artifact.public` | give an artifact a public link |

Saving also needs write access to the folder in Drive. A refused public link
answers 403 `public_link_forbidden`: report the refusal. Do not share with the
workspace instead unless the user explicitly asks.
</commands>

</skill>
