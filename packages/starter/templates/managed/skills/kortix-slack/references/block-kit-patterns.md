# Block Kit patterns for Slack answers

Read this file before you write a `--blocks-file`. Most answers need no blocks: write Markdown and the platform renders it (see `SKILL.md`, "Markdown is the default"). Use a pattern here only when the content needs a card, a carousel, a chart, a data table, a layout or buttons.

Every template below returns `{"ok":true}` from `blocks.validate`. All data is synthetic. Replace every id, URL and number with real values from your work.

## How to use a pattern

1. Copy the template into a file, for example `/tmp/answer.json`. The file holds the `blocks` array only.
2. Replace the content. Keep the shape.
3. Validate the shape. No token is needed:

   ```sh
   curl -s https://slack.com/api/blocks.validate --data-urlencode "blocks@/tmp/answer.json"
   # {"ok":true}
   ```

   `blocks.validate` checks each block's fields. It does not check rules that count across a message: one `table`, two `data_visualization` blocks, 12,000 characters of `markdown`, `alert` in messages. Follow the limits in `SKILL.md` for those.
4. Send it with the answer in one line as `--text`:

   ```sh
   slack send --text "Deploy of api-gateway to production failed at the health check." --blocks-file /tmp/answer.json
   ```

   `--text` is the notification line, the screen-reader text and the fallback. If Slack rejects the blocks, the thread shows `--text` rendered as Markdown. Never write "Done." or "See below".

## Rules for every pattern

- **Lead with the point.** The first block says what happened or what is needed.
- **Buttons only.** Use `button` elements. A select menu, overflow menu, date picker, checkbox or input in an agent message does not pass the picked value to you.
- **Link button** (`url`): opens the link. It does not start a turn.
- **Action button** (`action_id` + `value`, no `url`): a click starts your next turn with this text:

  ```text
  [Button click] The user clicked *Approve*.
  action_id: `approve_item_1`
  value: `item:1:approve`

  Continue the turn based on this choice.
  ```

  Put everything you need to act in `value` (up to 2,000 characters): the object id and the action, for example `pr:128:merge`. Every click starts a new turn, a repeated click too. Check whether the action already ran before you run it again.
- **One `primary` button per message**, on the main action. Leave Skip, Cancel and Reject unstyled.
- **Unique `action_id`s.** Do not start one with `approval_`, `qa_`, `review_`, `set_agent`, `set_model` or another Kortix prefix. The server renames those to `agent_…`.
- **Images must be public.** Slack fetches every `image_url` when it posts. One URL it cannot fetch fails the whole message, and the thread falls back to `--text`. With no public image, use `slack_icon` or leave the image out.
- **No `plan`, `context_actions`, `file` or `auth_provider` blocks.** The platform owns the plan block and the footer. The server drops these.
- **Approvals that grant something stay with Kortix.** Connector approvals, access requests and permission grants use Kortix's own approval card. An agent's Approve button only tells you to go ahead with your own next step. It never grants a permission.

## Prose next to a card

**Use when:** a short explanation and one card or button row belong in one message.

```json
[
  {
    "type": "markdown",
    "text": "PR #128 is ready to merge. All 12 checks pass and the preview looks right.\n\n- Adds retry with backoff to the billing webhook\n- 4 files, +120 −18"
  },
  {
    "type": "card",
    "slack_icon": {"type": "icon", "name": "code"},
    "title": {"type": "plain_text", "text": "Merge PR #128 into main"},
    "subtitle": {"type": "mrkdwn", "text": "`feat/billing-retry` · commit `a1b2c3d`"},
    "actions": [
      {"type": "button", "text": {"type": "plain_text", "text": "Merge"}, "action_id": "merge_pr", "value": "pr:128:merge", "style": "primary"},
      {"type": "button", "text": {"type": "plain_text", "text": "View Diff"}, "url": "https://git.example.com/org/api/pull/128/files"}
    ]
  }
]
```

- The server renders a `{"type":"markdown","text":"…"}` block with the same renderer as a Markdown answer: headings, lists, a table, code.
- All `markdown` blocks of one message share 12,000 characters.
- `slack_icon` takes a named icon: `code`, `check`, `rocket`, `warning`, `calendar`, `bug` and others.

## Notification with action

**Use when:** an event happened and one person must act on it: a failed deploy, a broken job, a threshold crossed.

```json
[
  {"type": "header", "text": {"type": "plain_text", "text": "Deploy failed: api-gateway"}},
  {
    "type": "section",
    "text": {
      "type": "mrkdwn",
      "text": "The deploy to *production* failed at the health check.\n*Error:* `Connection timeout after 30s` · *Commit:* `a1b2c3d`"
    }
  },
  {
    "type": "context",
    "elements": [{"type": "mrkdwn", "text": "Triggered by <@U0123ABCD> · <!date^1764583800^{date_short} at {time}|Dec 1, 2026 10:10 UTC>"}]
  },
  {
    "type": "actions",
    "elements": [
      {
        "type": "button",
        "text": {"type": "plain_text", "text": "Retry Deploy"},
        "action_id": "retry_deploy",
        "value": "deploy:456:retry",
        "style": "primary"
      },
      {"type": "button", "text": {"type": "plain_text", "text": "View Logs"}, "url": "https://ci.example.com/deploys/456"}
    ]
  }
]
```

- Write the severity in words in the `header`. `alert` blocks do not work in messages; the server converts one to a section.
- `<!date^<unix>^{date_short} at {time}|<fallback>>` shows the time in each reader's time zone.
- `--text`: `Deploy of api-gateway to production failed at the health check.`

## Status update with tag pills

**Use when:** you report the state of several items in one glance.

```json
[
  {
    "type": "rich_text",
    "elements": [
      {
        "type": "rich_text_section",
        "elements": [
          {"type": "tag", "text": "In review", "color": "blue"},
          {"type": "text", "text": " PR #128 "},
          {"type": "text", "text": "Billing retry", "style": {"bold": true}},
          {"type": "text", "text": " · due "},
          {"type": "date", "timestamp": 1764619200, "format": "{date_short_pretty}", "fallback": "Dec 1, 2026"}
        ]
      },
      {
        "type": "rich_text_list",
        "style": "bullet",
        "elements": [
          {
            "type": "rich_text_section",
            "elements": [{"type": "tag", "text": "Done", "color": "green"}, {"type": "text", "text": " Retry with backoff"}]
          },
          {
            "type": "rich_text_section",
            "elements": [{"type": "tag", "text": "Blocked", "color": "red"}, {"type": "text", "text": " Load test waits for staging data"}]
          },
          {"type": "rich_text_section", "elements": [{"type": "tag", "text": "To do", "color": "gray"}, {"type": "text", "text": " Runbook update"}]}
        ]
      }
    ]
  }
]
```

- `tag` colors: `gray`, `brown`, `purple`, `indigo`, `blue`, `green`, `yellow`, `orange`, `red`. Do not let color alone carry the meaning: the tag text says the state.
- The `date` element localizes. `format` takes tokens such as `{date_short_pretty}`, `{time}`, `{ago}`.
- For one item, write one Markdown line instead: `**PR #128** is in review, due today.`

## Approval card

**Use when:** you propose one action with a real effect (send, post, create, delete, spend) and wait for a yes.

```json
[
  {
    "type": "card",
    "slack_icon": {"type": "icon", "name": "check"},
    "title": {"type": "plain_text", "text": "Send the weekly summary to #eng-updates"},
    "subtitle": {"type": "mrkdwn", "text": "Draft ready · 5 bullets, 2 open risks"},
    "body": {"type": "mrkdwn", "text": "Shipped: billing retry, export to CSV. Risks: load test blocked, one flaky test. Posts as me."},
    "subtext": {"type": "mrkdwn", "text": "Nothing is sent until you click Send."},
    "actions": [
      {
        "type": "button",
        "text": {"type": "plain_text", "text": "Send"},
        "action_id": "send_summary",
        "value": "summary:2026-w49:send",
        "style": "primary"
      },
      {"type": "button", "text": {"type": "plain_text", "text": "Edit First"}, "action_id": "edit_summary", "value": "summary:2026-w49:edit"},
      {"type": "button", "text": {"type": "plain_text", "text": "Read Draft"}, "url": "https://docs.example.com/drafts/weekly-49"}
    ]
  }
]
```

- A card can stand alone. Title and subtitle up to 150 characters, body and subtext up to 200, up to 3 buttons.
- The title names the action and its scope. The body says what will happen. The subtext says when it happens.
- Ask only before actions with a real effect. Do not ask "are you sure?" for reads.
- When the click arrives, do the action, then answer with the result.

## Approval carousel

**Use when:** you propose 2 to 10 independent actions and each one gets its own decision.

```json
[
  {"type": "section", "text": {"type": "mrkdwn", "text": "*3 follow-ups are ready.* Approve each one, or skip it."}},
  {
    "type": "carousel",
    "elements": [
      {
        "type": "card",
        "block_id": "followup_1",
        "title": {"type": "plain_text", "text": "Close 4 stale issues"},
        "subtitle": {"type": "mrkdwn", "text": "No activity for 60 days"},
        "body": {"type": "mrkdwn", "text": "All 4 are duplicates of #311. I add a comment that links #311."},
        "actions": [
          {"type": "button", "text": {"type": "plain_text", "text": "Approve"}, "action_id": "approve_item_1", "value": "item:1:approve"},
          {"type": "button", "text": {"type": "plain_text", "text": "Skip"}, "action_id": "skip_item_1", "value": "item:1:skip"}
        ]
      },
      {
        "type": "card",
        "block_id": "followup_2",
        "title": {"type": "plain_text", "text": "Reply to the vendor"},
        "subtitle": {"type": "mrkdwn", "text": "Email · 3 sentences"},
        "body": {"type": "mrkdwn", "text": "Confirms the Dec 12 date and asks for the updated quote."},
        "actions": [
          {"type": "button", "text": {"type": "plain_text", "text": "Approve"}, "action_id": "approve_item_2", "value": "item:2:approve"},
          {"type": "button", "text": {"type": "plain_text", "text": "Skip"}, "action_id": "skip_item_2", "value": "item:2:skip"}
        ]
      },
      {
        "type": "card",
        "block_id": "followup_3",
        "title": {"type": "plain_text", "text": "Book the review"},
        "subtitle": {"type": "mrkdwn", "text": "Calendar · 30 min"},
        "body": {"type": "mrkdwn", "text": "Thu 14:00 UTC with the 3 reviewers. All 3 are free."},
        "actions": [
          {"type": "button", "text": {"type": "plain_text", "text": "Approve"}, "action_id": "approve_item_3", "value": "item:3:approve"},
          {"type": "button", "text": {"type": "plain_text", "text": "Skip"}, "action_id": "skip_item_3", "value": "item:3:skip"}
        ]
      }
    ]
  },
  {"type": "context", "elements": [{"type": "mrkdwn", "text": "Each click starts my next step."}]}
]
```

- A carousel holds 1 to 10 cards, cards only.
- Give each card its own `block_id`, `action_id` and `value`. Each click starts its own turn.
- No `primary` style here: a message carries at most one primary button.

## Deploy / PR preview card

**Use when:** a build, deploy or preview finished and the reader wants to open it.

```json
[
  {
    "type": "card",
    "hero_image": {
      "type": "image",
      "image_url": "https://example.com/previews/pr-128.png",
      "alt_text": "Billing settings page in the preview, with the new retry banner"
    },
    "title": {"type": "plain_text", "text": "Preview ready: PR #128"},
    "subtitle": {"type": "mrkdwn", "text": "`feat/billing-retry` · commit `a1b2c3d`"},
    "body": {"type": "mrkdwn", "text": "The billing page shows the retry banner. Build 2 m 14 s. 0 failed checks."},
    "actions": [
      {"type": "button", "text": {"type": "plain_text", "text": "Open Preview"}, "url": "https://pr-128.preview.example.com", "style": "primary"},
      {"type": "button", "text": {"type": "plain_text", "text": "View PR"}, "url": "https://git.example.com/org/api/pull/128"}
    ]
  }
]
```

- `hero_image` is a 4:3 screenshot at a public URL. Without one, use `slack_icon` (`rocket`, `code`).
- Both buttons are link buttons, so a click starts no turn.
- A failed deploy uses the "Notification with action" pattern instead.

## Ticket list: data table

**Use when:** more than 5 items share the same columns, or the reader wants to sort or page.

```json
[
  {"type": "section", "text": {"type": "mrkdwn", "text": "*7 open tickets are assigned to you.* 2 are high priority."}},
  {
    "type": "data_table",
    "caption": "Open tickets assigned to you, highest priority first",
    "page_size": 5,
    "row_header_column_index": 0,
    "rows": [
      [
        {"type": "raw_text", "text": "Ticket"},
        {"type": "raw_text", "text": "Title"},
        {"type": "raw_text", "text": "Priority"},
        {"type": "raw_text", "text": "Action"}
      ],
      [
        {
          "type": "rich_text",
          "elements": [{"type": "rich_text_section", "elements": [{"type": "link", "url": "https://tickets.example.com/WEB-1098", "text": "WEB-1098"}]}]
        },
        {"type": "raw_text", "text": "Adjust homepage borders"},
        {"type": "rich_text", "elements": [{"type": "rich_text_section", "elements": [{"type": "tag", "text": "High", "color": "red"}]}]},
        {
          "type": "action_cell",
          "element": {"type": "button", "text": {"type": "plain_text", "text": "Triage"}, "action_id": "triage_WEB-1098", "value": "ticket:WEB-1098:triage"},
          "fallback": {"type": "raw_text", "text": "Triage"}
        }
      ],
      [
        {
          "type": "rich_text",
          "elements": [{"type": "rich_text_section", "elements": [{"type": "link", "url": "https://tickets.example.com/MOB-2011", "text": "MOB-2011"}]}]
        },
        {"type": "raw_text", "text": "Deep-link search results"},
        {"type": "rich_text", "elements": [{"type": "rich_text_section", "elements": [{"type": "tag", "text": "High", "color": "red"}]}]},
        {
          "type": "action_cell",
          "element": {"type": "button", "text": {"type": "plain_text", "text": "Triage"}, "action_id": "triage_MOB-2011", "value": "ticket:MOB-2011:triage"},
          "fallback": {"type": "raw_text", "text": "Triage"}
        }
      ],
      [
        {
          "type": "rich_text",
          "elements": [{"type": "rich_text_section", "elements": [{"type": "link", "url": "https://tickets.example.com/API-311", "text": "API-311"}]}]
        },
        {"type": "raw_text", "text": "Retry webhook sender"},
        {"type": "rich_text", "elements": [{"type": "rich_text_section", "elements": [{"type": "tag", "text": "Medium", "color": "yellow"}]}]},
        {
          "type": "action_cell",
          "element": {"type": "button", "text": {"type": "plain_text", "text": "Triage"}, "action_id": "triage_API-311", "value": "ticket:API-311:triage"},
          "fallback": {"type": "raw_text", "text": "Triage"}
        }
      ],
      [
        {
          "type": "rich_text",
          "elements": [{"type": "rich_text_section", "elements": [{"type": "link", "url": "https://tickets.example.com/API-318", "text": "API-318"}]}]
        },
        {"type": "raw_text", "text": "Rate-limit export job"},
        {"type": "rich_text", "elements": [{"type": "rich_text_section", "elements": [{"type": "tag", "text": "Medium", "color": "yellow"}]}]},
        {
          "type": "action_cell",
          "element": {"type": "button", "text": {"type": "plain_text", "text": "Triage"}, "action_id": "triage_API-318", "value": "ticket:API-318:triage"},
          "fallback": {"type": "raw_text", "text": "Triage"}
        }
      ],
      [
        {
          "type": "rich_text",
          "elements": [{"type": "rich_text_section", "elements": [{"type": "link", "url": "https://tickets.example.com/DOC-87", "text": "DOC-87"}]}]
        },
        {"type": "raw_text", "text": "Update runbook link"},
        {"type": "rich_text", "elements": [{"type": "rich_text_section", "elements": [{"type": "tag", "text": "Low", "color": "gray"}]}]},
        {
          "type": "action_cell",
          "element": {"type": "button", "text": {"type": "plain_text", "text": "Triage"}, "action_id": "triage_DOC-87", "value": "ticket:DOC-87:triage"},
          "fallback": {"type": "raw_text", "text": "Triage"}
        }
      ],
      [
        {
          "type": "rich_text",
          "elements": [{"type": "rich_text_section", "elements": [{"type": "link", "url": "https://tickets.example.com/DOC-91", "text": "DOC-91"}]}]
        },
        {"type": "raw_text", "text": "Fix typo in setup guide"},
        {"type": "rich_text", "elements": [{"type": "rich_text_section", "elements": [{"type": "tag", "text": "Low", "color": "gray"}]}]},
        {
          "type": "action_cell",
          "element": {"type": "button", "text": {"type": "plain_text", "text": "Triage"}, "action_id": "triage_DOC-91", "value": "ticket:DOC-91:triage"},
          "fallback": {"type": "raw_text", "text": "Triage"}
        }
      ],
      [
        {
          "type": "rich_text",
          "elements": [{"type": "rich_text_section", "elements": [{"type": "link", "url": "https://tickets.example.com/WEB-1102", "text": "WEB-1102"}]}]
        },
        {"type": "raw_text", "text": "Footer link color"},
        {"type": "rich_text", "elements": [{"type": "rich_text_section", "elements": [{"type": "tag", "text": "Low", "color": "gray"}]}]},
        {
          "type": "action_cell",
          "element": {"type": "button", "text": {"type": "plain_text", "text": "Triage"}, "action_id": "triage_WEB-1102", "value": "ticket:WEB-1102:triage"},
          "fallback": {"type": "raw_text", "text": "Triage"}
        }
      ]
    ]
  }
]
```

- `caption` is required. `page_size` is 1 to 100 (default 5). Rows: a header row plus up to 200.
- The header row takes `raw_text` only. Data cells take `raw_text`, `raw_number`, `rich_text` (links, tags) or `action_cell`.
- Every row has the same number of cells. A column sorts by number only when every cell in it is `raw_number`.
- `action_cell` buttons work only in `data_table`, not in `table`. In a shared copy of the message they are disabled.

## Ticket list: small

**Use when:** 5 items or fewer, each with its own button.

```json
[
  {"type": "section", "text": {"type": "mrkdwn", "text": "*3 tickets need triage.*"}},
  {
    "type": "section",
    "text": {"type": "mrkdwn", "text": "*<https://tickets.example.com/WEB-1098|WEB-1098>* Adjust homepage borders"},
    "accessory": {"type": "button", "text": {"type": "plain_text", "text": "Triage"}, "action_id": "triage_WEB-1098", "value": "ticket:WEB-1098:triage"}
  },
  {"type": "context", "elements": [{"type": "mrkdwn", "text": "High · Bug · reported 2 d ago"}]},
  {
    "type": "section",
    "text": {"type": "mrkdwn", "text": "*<https://tickets.example.com/MOB-2011|MOB-2011>* Deep-link search results"},
    "accessory": {"type": "button", "text": {"type": "plain_text", "text": "Triage"}, "action_id": "triage_MOB-2011", "value": "ticket:MOB-2011:triage"}
  },
  {"type": "context", "elements": [{"type": "mrkdwn", "text": "High · Feature · reported 5 d ago"}]},
  {
    "type": "section",
    "text": {"type": "mrkdwn", "text": "*<https://tickets.example.com/API-311|API-311>* Retry webhook sender"},
    "accessory": {"type": "button", "text": {"type": "plain_text", "text": "Triage"}, "action_id": "triage_API-311", "value": "ticket:API-311:triage"}
  },
  {"type": "context", "elements": [{"type": "mrkdwn", "text": "Medium · Bug · reported 1 w ago"}]}
]
```

- Without buttons, a Markdown list is better: `- [WEB-1098](https://…) Adjust homepage borders (high)`.
- One message for the whole list, not one message per item.

## Budget / expense table

**Use when:** rows of numbers sit next to buttons, a card or a chart. On its own, a Markdown table renders the same native table with numbers right-aligned, so prefer Markdown.

```json
[
  {"type": "section", "text": {"type": "mrkdwn", "text": "*Q4 budget:* $4,289.70 of $18,000 spent (24%). Travel is the largest category."}},
  {
    "type": "table",
    "column_settings": [{"align": "left"}, {"align": "right"}, {"align": "right"}, {"align": "right"}],
    "rows": [
      [
        {"type": "raw_text", "text": "Category"},
        {"type": "raw_text", "text": "Budget ($)"},
        {"type": "raw_text", "text": "Spent ($)"},
        {"type": "raw_text", "text": "Left ($)"}
      ],
      [
        {"type": "raw_text", "text": "Travel"},
        {"type": "raw_number", "value": 8000, "text": "8,000.00"},
        {"type": "raw_number", "value": 2316.5, "text": "2,316.50"},
        {"type": "raw_number", "value": 5683.5, "text": "5,683.50"}
      ],
      [
        {"type": "raw_text", "text": "Software"},
        {"type": "raw_number", "value": 6000, "text": "6,000.00"},
        {"type": "raw_number", "value": 1450.2, "text": "1,450.20"},
        {"type": "raw_number", "value": 4549.8, "text": "4,549.80"}
      ],
      [
        {"type": "raw_text", "text": "Meals"},
        {"type": "raw_number", "value": 4000, "text": "4,000.00"},
        {"type": "raw_number", "value": 523, "text": "523.00"},
        {"type": "raw_number", "value": 3477, "text": "3,477.00"}
      ],
      [
        {"type": "raw_text", "text": "Total"},
        {"type": "raw_number", "value": 18000, "text": "18,000.00"},
        {"type": "raw_number", "value": 4289.7, "text": "4,289.70"},
        {"type": "raw_number", "value": 13710.3, "text": "13,710.30"}
      ]
    ]
  },
  {
    "type": "actions",
    "elements": [
      {"type": "button", "text": {"type": "plain_text", "text": "Export CSV"}, "action_id": "export_budget_csv", "value": "budget:2026-q4:csv"},
      {"type": "button", "text": {"type": "plain_text", "text": "Open Sheet"}, "url": "https://sheets.example.com/budget-2026-q4"}
    ]
  }
]
```

- One `table` block per message. The server renders a second one as monospace text.
- Up to 100 rows, 20 columns and 10,000 characters across all cells.
- `raw_number` takes `value` (the number) and `text` (how it shows). Put the unit in the header, right-align number columns.
- Put the takeaway in the section above the table. Notifications and screen readers do not read tables.

## Data visualization: bar

**Use when:** you compare one number across a few categories or days.

```json
[
  {"type": "section", "text": {"type": "mrkdwn", "text": "*Deploys doubled after the pipeline change:* 6 per day to 12 per day."}},
  {
    "type": "data_visualization",
    "title": "Deploys per day, this week",
    "chart": {
      "type": "bar",
      "series": [
        {
          "name": "Deploys",
          "data": [
            {"label": "Mon", "value": 6},
            {"label": "Tue", "value": 7},
            {"label": "Wed", "value": 11},
            {"label": "Thu", "value": 12},
            {"label": "Fri", "value": 12}
          ]
        }
      ],
      "axis_config": {"categories": ["Mon", "Tue", "Wed", "Thu", "Fri"], "x_label": "Day", "y_label": "Deploys"}
    }
  }
]
```

## Data visualization: line

**Use when:** you show a trend over time, or compare 2 to 3 trends.

```json
[
  {"type": "section", "text": {"type": "mrkdwn", "text": "*p95 latency fell from 410 ms to 180 ms* after Wednesday's cache fix."}},
  {
    "type": "data_visualization",
    "title": "p95 latency (ms), this week vs last",
    "chart": {
      "type": "line",
      "series": [
        {
          "name": "This week",
          "data": [
            {"label": "Mon", "value": 410},
            {"label": "Tue", "value": 405},
            {"label": "Wed", "value": 220},
            {"label": "Thu", "value": 185},
            {"label": "Fri", "value": 180}
          ]
        },
        {
          "name": "Last week",
          "data": [
            {"label": "Mon", "value": 400},
            {"label": "Tue", "value": 415},
            {"label": "Wed", "value": 398},
            {"label": "Thu", "value": 420},
            {"label": "Fri", "value": 410}
          ]
        }
      ],
      "axis_config": {"categories": ["Mon", "Tue", "Wed", "Thu", "Fri"], "x_label": "Day", "y_label": "ms"}
    }
  }
]
```

## Data visualization: pie

**Use when:** you show the share of a whole with 5 slices or fewer.

```json
[
  {"type": "section", "text": {"type": "mrkdwn", "text": "*Cloud spend in November: $12,400.* Compute is 58%."}},
  {
    "type": "data_visualization",
    "title": "Cloud spend by category, November",
    "chart": {
      "type": "pie",
      "segments": [
        {"label": "Compute", "value": 7192},
        {"label": "Storage", "value": 2480},
        {"label": "Network", "value": 1612},
        {"label": "Other", "value": 1116}
      ]
    }
  }
]
```

Chart rules:
- At most 2 `data_visualization` blocks per message. The server drops a third.
- `title` up to 50 characters. Types: `bar`, `line`, `area`, `pie`.
- Bar, line and area: 1 to 12 series, each with 1 to 20 points. Each series `name` is unique and up to 20 characters. Every series has exactly one point per entry in `axis_config.categories` (each up to 20 characters). `x_label` and `y_label` up to 50 characters.
- Pie: 1 to 12 `segments`, each `label` up to 20 characters and `value` above 0.
- Always state the key number in the section above the chart. Mobile clients have no expanded chart view.

## KPI strip

**Use when:** you report 2 to 3 headline numbers side by side.

```json
[
  {
    "type": "layout",
    "label": "This week",
    "is_label_visible": true,
    "grid_lines": "outer",
    "rows": [
      {
        "items": [
          {"block": {"type": "section", "text": {"type": "mrkdwn", "text": "*Sessions*\n1,187 (up 12%)"}}},
          {"block": {"type": "section", "text": {"type": "mrkdwn", "text": "*Credits used*\n21,400"}}},
          {"block": {"type": "section", "text": {"type": "mrkdwn", "text": "*Failed runs*\n3 (down from 9)"}}}
        ]
      }
    ],
    "fallback": [{"type": "section", "text": {"type": "mrkdwn", "text": "*This week:* 1,187 sessions (up 12%) · 21,400 credits · 3 failed runs"}}]
  }
]
```

- `layout`: up to 5 rows of up to 3 items. Items stack on mobile.
- `fallback` is what older clients show. It takes only `context`, `divider`, `header`, `image`, `rich_text`, `section`, `table` and `video`.
- A `layout` cannot hold a `markdown` block.

## Deep research result

**Use when:** research ends in a recommendation with sources and detail that most readers skip.

```json
[
  {"type": "header", "text": {"type": "plain_text", "text": "Recommendation: vendor B"}},
  {
    "type": "rich_text",
    "elements": [
      {
        "type": "rich_text_section",
        "elements": [
          {"type": "text", "text": "Vendor B meets EU data residency at "},
          {"type": "text", "text": "38% lower cost", "style": {"bold": true}},
          {"type": "text", "text": " than vendor A, with p95 latency under 120 ms "},
          {
            "type": "citation",
            "url": "https://vendor-b.example.com/regions",
            "text": "Vendor B regions",
            "index": 1,
            "details": {"citation_type": "web", "display_name": "vendor-b.example.com", "title": "Regions", "snippet": "EU regions with p95 under 120 ms"}
          },
          {"type": "text", "text": "."}
        ]
      },
      {
        "type": "rich_text_list",
        "style": "bullet",
        "elements": [
          {
            "type": "rich_text_section",
            "elements": [{"type": "text", "text": "A: ", "style": {"bold": true}}, {"type": "text", "text": "compliant, highest cost"}]
          },
          {
            "type": "rich_text_section",
            "elements": [{"type": "text", "text": "B: ", "style": {"bold": true}}, {"type": "text", "text": "compliant, lowest cost"}]
          },
          {
            "type": "rich_text_section",
            "elements": [
              {"type": "text", "text": "C: ", "style": {"bold": true}},
              {"type": "text", "text": "backups leave the EU "},
              {
                "type": "citation",
                "url": "https://vendor-c.example.com/backups",
                "text": "Vendor C backups",
                "index": 2,
                "details": {"citation_type": "web", "display_name": "vendor-c.example.com", "title": "Backups", "snippet": "Backups replicate to us-east"}
              }
            ]
          }
        ]
      }
    ]
  },
  {
    "type": "container",
    "title": {"type": "plain_text", "text": "Full comparison"},
    "is_collapsible": true,
    "default_collapsed": true,
    "child_blocks": [
      {
        "type": "section",
        "text": {
          "type": "mrkdwn",
          "text": "*Cost:* A $4,100/mo, B $2,540/mo, C $2,300/mo for 2 TB and 40M requests.\n*Latency:* A 95 ms, B 112 ms, C 140 ms (p95, Frankfurt).\n*Contract:* B needs a 12-month term. A and C bill monthly."
        },
        "expand": true
      }
    ]
  },
  {
    "type": "actions",
    "elements": [{"type": "button", "text": {"type": "plain_text", "text": "Open Full Report"}, "url": "https://docs.example.com/reports/eu-residency"}]
  },
  {
    "type": "context",
    "elements": [
      {
        "type": "mrkdwn",
        "text": "Sources: <https://vendor-a.example.com/pricing|[A] pricing> · <https://vendor-b.example.com/regions|[1] B regions> · <https://vendor-c.example.com/backups|[2] C backups>"
      }
    ]
  }
]
```

- Order: the recommendation (header), the reason with inline citations, the options, collapsed detail, a link to the full report, the sources.
- A `citation` element takes `url`, `text`, `index` and `details` with a `citation_type` of `web`, `file`, `external`, `message` or `memory`.
- A `container` holds up to 10 child blocks: `section`, `rich_text`, `context`, `actions`, `divider`, `header`, `image`, `table` and a few more. It cannot hold `markdown`, `card`, `carousel`, `data_table` or `data_visualization`.
- Put a report longer than ~400 words in a file or document and link it. Do not paste it into the container.
- Without citation elements, Markdown does the same job: a one-line answer, `##` sections, a comparison table and a `Sources` list at the end.

## Log output

**Use when:** a command failed and the log explains why.

```json
[
  {"type": "section", "text": {"type": "mrkdwn", "text": "*Build failed at step 3 of 5.* `tsc` found 2 errors in `billing.ts`."}},
  {
    "type": "container",
    "title": {"type": "plain_text", "text": "Last 4 log lines"},
    "is_collapsible": true,
    "default_collapsed": true,
    "child_blocks": [
      {
        "type": "rich_text",
        "elements": [
          {
            "type": "rich_text_preformatted",
            "elements": [
              {
                "type": "text",
                "text": "src/billing.ts(42,7): error TS2322: Type 'string' is not assignable to type 'number'.\nsrc/billing.ts(88,3): error TS2345: Argument of type 'null' is not assignable.\nFound 2 errors in the same file.\nexit code 2"
              }
            ]
          }
        ]
      }
    ]
  },
  {
    "type": "actions",
    "elements": [
      {
        "type": "button",
        "text": {"type": "plain_text", "text": "Fix and Rebuild"},
        "action_id": "fix_build",
        "value": "build:9:fix",
        "style": "primary"
      },
      {"type": "button", "text": {"type": "plain_text", "text": "Full Log"}, "url": "https://ci.example.com/builds/9"}
    ]
  }
]
```

- Up to ~15 lines: a fenced code block in a Markdown answer is enough.
- Longer: keep the last lines that matter in a collapsed container, link the full log, or attach it with `slack send --file`.

## Itinerary / schedule

**Use when:** a plan has dates, times and places.

```json
[
  {"type": "header", "text": {"type": "plain_text", "text": "Team offsite: Dec 8–9"}},
  {
    "type": "section",
    "fields": [
      {"type": "mrkdwn", "text": "*Where*\nHarbor Hall, Room 4"},
      {"type": "mrkdwn", "text": "*When*\n<!date^1765184400^{date_short_pretty}|Dec 8> – <!date^1765299600^{date_short_pretty}|Dec 9>"}
    ]
  },
  {"type": "divider"},
  {"type": "context", "elements": [{"type": "mrkdwn", "text": ":spiral_calendar_pad: *Day 1*"}]},
  {
    "type": "section",
    "text": {"type": "mrkdwn", "text": "*Planning session*"},
    "fields": [
      {"type": "mrkdwn", "text": "<!date^1765184400^{time}|09:00> – <!date^1765195200^{time}|12:00>"},
      {"type": "mrkdwn", "text": "Host: the product team"}
    ]
  },
  {
    "type": "section",
    "text": {"type": "mrkdwn", "text": "*Dinner*"},
    "fields": [
      {"type": "mrkdwn", "text": "<!date^1765216800^{time}|18:00> – <!date^1765224000^{time}|20:00>"},
      {"type": "mrkdwn", "text": "3 dietary requests noted"}
    ]
  },
  {"type": "context", "elements": [{"type": "mrkdwn", "text": ":spiral_calendar_pad: *Day 2*"}]},
  {
    "type": "section",
    "text": {"type": "mrkdwn", "text": "*Roadmap review*"},
    "fields": [
      {"type": "mrkdwn", "text": "<!date^1765270800^{time}|09:00> – <!date^1765281600^{time}|12:00>"},
      {"type": "mrkdwn", "text": "Bring Q1 proposals"}
    ]
  },
  {
    "type": "actions",
    "elements": [{"type": "button", "text": {"type": "plain_text", "text": "Add to Calendar"}, "url": "https://calendar.example.com/events/offsite-dec"}]
  }
]
```

- `<!date^<unix>^{time}|<fallback>>` shows each time in the reader's time zone. Compute the Unix timestamps; do not guess.
- `fields`: up to 10 per section, 2 columns, 2,000 characters each.

## Search results

**Use when:** you return several hits, each with a link and one line of context.

```json
[
  {"type": "section", "text": {"type": "mrkdwn", "text": "*12 results* for `retry policy`. The top 3:"}},
  {
    "type": "section",
    "text": {"type": "mrkdwn", "text": "*<https://docs.example.com/retry-policy|Retry policy for webhooks>*\nBackoff starts at 2 s and doubles to 5 tries."}
  },
  {"type": "context", "elements": [{"type": "mrkdwn", "text": "Doc · updated <!date^1764320400^{date_short}|Nov 28>"}]},
  {
    "type": "section",
    "text": {"type": "mrkdwn", "text": "*<https://docs.example.com/incident-311|Incident 311 review>*\nRetries without jitter overloaded the queue."}
  },
  {"type": "context", "elements": [{"type": "mrkdwn", "text": "Post-mortem · <!date^1763715600^{date_short}|Nov 21>"}]},
  {
    "type": "section",
    "text": {"type": "mrkdwn", "text": "*<https://docs.example.com/api-guidelines|API client guidelines>*\nSection 4 covers idempotency keys for retries."}
  },
  {"type": "context", "elements": [{"type": "mrkdwn", "text": "Guide · <!date^1762246800^{date_short}|Nov 4>"}]},
  {
    "type": "actions",
    "elements": [{"type": "button", "text": {"type": "plain_text", "text": "Show 3 More"}, "action_id": "search_more", "value": "search:retry policy:page:2"}]
  }
]
```

- Show the count, then the top 3 to 5 hits. A "Show More" button starts your next turn with the page in `value`.

## Incident summary

**Use when:** you summarize an incident: status, impact, timeline, cause, next update.

```json
[
  {"type": "header", "text": {"type": "plain_text", "text": "Incident: checkout API degraded (SEV-2)"}},
  {
    "type": "section",
    "fields": [
      {"type": "mrkdwn", "text": "*Status*\nMitigated"},
      {"type": "mrkdwn", "text": "*Started*\n<!date^1764592320^{time}|14:32 UTC>"},
      {"type": "mrkdwn", "text": "*Impact*\n3% of checkout requests failed for 19 min"},
      {"type": "mrkdwn", "text": "*Owner*\n<@U0123ABCD>"}
    ]
  },
  {
    "type": "rich_text",
    "elements": [
      {"type": "rich_text_section", "elements": [{"type": "text", "text": "Timeline", "style": {"bold": true}}]},
      {
        "type": "rich_text_list",
        "style": "ordered",
        "elements": [
          {"type": "rich_text_section", "elements": [{"type": "text", "text": "14:32 deploy api@a3f1 reached 100%"}]},
          {"type": "rich_text_section", "elements": [{"type": "text", "text": "14:35 error rate rose to 3%"}]},
          {"type": "rich_text_section", "elements": [{"type": "text", "text": "14:51 rollback to api@9c0d, errors back to baseline"}]}
        ]
      }
    ]
  },
  {"type": "section", "text": {"type": "mrkdwn", "text": "*Root cause:* the new auth middleware dropped the trace header on retries."}},
  {
    "type": "actions",
    "elements": [
      {"type": "button", "text": {"type": "plain_text", "text": "Open Incident"}, "url": "https://status.example.com/incidents/311"},
      {"type": "button", "text": {"type": "plain_text", "text": "View Dashboard"}, "url": "https://metrics.example.com/d/checkout"}
    ]
  },
  {"type": "context", "elements": [{"type": "mrkdwn", "text": "Next update <!date^1764604800^{time}|18:00 UTC> · post-mortem due Dec 3"}]}
]
```

- Put the severity in the header text. Fields hold the facts a reader scans first.
- Write all times as `<!date^…>` tokens.

## Error with recovery buttons

**Use when:** your work failed and the user can fix it with one click.

```json
[
  {
    "type": "section",
    "text": {
      "type": "mrkdwn",
      "text": "*I couldn't create the 3 issues.* The issue tracker connection expired. 2 of 3 steps finished, and the action items are saved below."
    }
  },
  {
    "type": "rich_text",
    "elements": [
      {
        "type": "rich_text_list",
        "style": "bullet",
        "elements": [
          {"type": "rich_text_section", "elements": [{"type": "text", "text": "Move the export job to the worker queue"}]},
          {"type": "rich_text_section", "elements": [{"type": "text", "text": "Add jitter to webhook retries"}]},
          {"type": "rich_text_section", "elements": [{"type": "text", "text": "Update the on-call runbook"}]}
        ]
      }
    ]
  },
  {
    "type": "actions",
    "elements": [
      {"type": "button", "text": {"type": "plain_text", "text": "Reconnect"}, "url": "https://example.com/connect/issue-tracker", "style": "primary"},
      {"type": "button", "text": {"type": "plain_text", "text": "Retry"}, "action_id": "retry_create_issues", "value": "run:create-issues:retry"},
      {"type": "button", "text": {"type": "plain_text", "text": "Post as List"}, "action_id": "post_issues_list", "value": "run:create-issues:list"}
    ]
  }
]
```

- Say what failed, why, and what is saved. Offer 2 to 3 next steps.
- A reconnect link comes from Kortix (`kortix connectors connect <slug>` prints the sign-in link). Never write a made-up link.
- A capability limit is not a transient error: do not offer Retry for it.

## Carousel of options

**Use when:** the user picks one of 2 to 10 options, and each option needs a picture or details to choose well.

```json
[
  {"type": "section", "text": {"type": "mrkdwn", "text": "*3 venues fit 40 people on Dec 12.* Pick one and I put a 48-hour hold on it."}},
  {
    "type": "carousel",
    "elements": [
      {
        "type": "card",
        "block_id": "venue_harbor",
        "hero_image": {"type": "image", "image_url": "https://example.com/venues/harbor.jpg", "alt_text": "Photo of Harbor Hall"},
        "title": {"type": "plain_text", "text": "Harbor Hall"},
        "subtitle": {"type": "mrkdwn", "text": "$1,800 · 10 min walk"},
        "body": {"type": "mrkdwn", "text": "Projector, catering on site. Free until 22:00."},
        "actions": [
          {"type": "button", "text": {"type": "plain_text", "text": "Hold This One"}, "action_id": "hold_venue_harbor", "value": "venue:harbor:hold"},
          {"type": "button", "text": {"type": "plain_text", "text": "Details"}, "url": "https://venues.example.com/harbor"}
        ]
      },
      {
        "type": "card",
        "block_id": "venue_loft",
        "hero_image": {"type": "image", "image_url": "https://example.com/venues/loft.jpg", "alt_text": "Photo of The Loft"},
        "title": {"type": "plain_text", "text": "The Loft"},
        "subtitle": {"type": "mrkdwn", "text": "$1,250 · 25 min by train"},
        "body": {"type": "mrkdwn", "text": "Open plan, bring your own catering."},
        "actions": [
          {"type": "button", "text": {"type": "plain_text", "text": "Hold This One"}, "action_id": "hold_venue_loft", "value": "venue:loft:hold"},
          {"type": "button", "text": {"type": "plain_text", "text": "Details"}, "url": "https://venues.example.com/loft"}
        ]
      },
      {
        "type": "card",
        "block_id": "venue_garden",
        "hero_image": {"type": "image", "image_url": "https://example.com/venues/garden.jpg", "alt_text": "Photo of Garden Room"},
        "title": {"type": "plain_text", "text": "Garden Room"},
        "subtitle": {"type": "mrkdwn", "text": "$2,100 · 5 min walk"},
        "body": {"type": "mrkdwn", "text": "Outdoor terrace. Needs a deposit by Dec 5."},
        "actions": [
          {"type": "button", "text": {"type": "plain_text", "text": "Hold This One"}, "action_id": "hold_venue_garden", "value": "venue:garden:hold"},
          {"type": "button", "text": {"type": "plain_text", "text": "Details"}, "url": "https://venues.example.com/garden"}
        ]
      }
    ]
  }
]
```

- For a plain choice with no picture or details, use the `question` tool instead.
- Up to 3 buttons per card. Put the choice in `value`. The click starts your next turn.
