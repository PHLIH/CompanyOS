---
recorded: 2026-12-05T13:08:52Z
incident_date: 2026-12-05
---
# Key a provider's usage records by type and id, and bill every record type the provider bills

**Rule:** Key a provider's usage records by (record type, record id), never the id alone. Before you ship a 1:1 pass-through, list every record type the provider bills on a real account and charge each one.

**Trigger surface:** Writing or reviewing a usage sweep that charges provider records to the wallet: `apps/api/src/channels/phone/billing.ts` (Telnyx detail records), and the same pattern for any new metered provider.

**Incident:** 2026-12-05, found while opening phone numbers to every destination. Telnyx bills one call leg as several detail records (`call-control`, `sip-trunking`, `recording`, `text-to-speech`, `amd`) that share the leg's id. `phone_usage_charges` used `record_id` as its primary key, so the first type charged hid the rest: in 50 recent legs, 24 recordings shared an id with a charged control fee. The sweep also never listed `sip-trunking` (the carrier minutes, larger than the control fee), `text-to-speech` or `amd`. Every call since the phone launch on 2026-12-03 was under-billed by those items. Mostly internal test workspaces; no back-billing.

**Enforcement:** `apps/api/src/channels/phone/billing.integration.test.ts` ("a call leg's records share its id and are each charged") goes red when the ledger key loses the type or a billed type leaves `TELNYX_BILLED_RECORD_TYPES`. A new provider record type still needs a person to list types on a real account: none yet for that.
