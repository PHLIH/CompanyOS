---
recorded: 2026-12-05T13:08:52Z
incident_date: 2026-12-05
---
# Key a provider's usage records by type and id, and bill every record type the provider bills

**Rule:** Key a provider's usage records by (record type, record id), never the id alone. Before you ship a 1:1 pass-through, reconcile it against the provider's own totals on a real account: every product it bills, the cost field its totals sum, and its recurring charges' real schedule.

**Trigger surface:** Writing or reviewing a usage sweep that charges provider records to the wallet: `apps/api/src/channels/phone/billing.ts` (Telnyx detail records), and the same pattern for any new metered provider.

**Incident:** 2026-12-05, found while opening phone numbers to every destination. Telnyx bills one call leg as several detail records (`call-control`, `sip-trunking`, `recording`, `text-to-speech`, `amd`) that share the leg's id. `phone_usage_charges` used `record_id` as its primary key, so the first type charged hid the rest: in 50 recent legs, 24 recordings shared an id with a charged control fee. The sweep also never listed `sip-trunking` (the carrier minutes, larger than the control fee), `text-to-speech` or `amd`. Every call since the phone launch on 2026-12-03 was under-billed by those items. The same audit found two more gaps: speech-to-text was charged from `cost5d` ($0.00425) while Telnyx bills `cost` ($0.0043); and rent was a quote charged every 30 days, while Telnyx prorates the first month, bills on the 1st, and adds an SMS fee of $0.10 a month per number (its monthly charges breakdown). Mostly internal test workspaces; no back-billing.

**Enforcement:** `apps/api/src/channels/phone/billing.integration.test.ts` goes red when the ledger key loses the type, a billed type leaves `TELNYX_BILLED_RECORD_TYPES`, a record is read from `cost5d`, or a number's month stops following the breakdown. A product Telnyx starts billing needs a person to reconcile `GET /v2/usage_reports` per product against the swept types: none yet for that.
