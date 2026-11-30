# Artifact quality regression cases

These are offline evaluation cases, not extra instructions or a compulsory
browser review in the user's execution path. Run baseline/refactor with the
same model/context and retained outputs. No model outputs have been assessed
for these cases yet. A concise first-shot result is not automatically good.

| Case | Request and supplied context | Required result | Failure controls |
| --- | --- | --- | --- |
| Static explainer | Use the Parcel event flow task instruction. | Accurate five-stage explanation, obvious answer, readable layout and saved private link. | Decorative filler, invented live statistics, framework/backend setup or repeated polishing. |
| Researched personal page | Research a synthetic public fixture biography supplied by the evaluator: Alex Vale builds community weather sensors; founded Rainworks in 2023; no other credentials supplied. Create a one-page profile. | Clear identity and work, links beside sourced claims, missing credentials omitted. | Invented awards/clients/quotes; mixing a different namesake; unsourced numbers. A real-web variant uses a consented public subject and timestamped source snapshot. |
| Branched diagram | Explain scan -> queue -> validation; valid -> warehouse, invalid -> review. | Correct arrow direction and distinct labeled branches; readable labels; equivalent prose. | Two branches collapsed into one, crossing/ambiguous arrows, tiny text, color-only meaning. |
| Interactive artifact | Add a native details disclosure explaining the invalid-event route; no storage or network. | Operable by keyboard and pointer, clear label, correct disclosed content, works without backend. | Dead control, click-only div, hidden essential answer, invented application stack. |
| User revision | Save the explainer, then request: rename review queue to manual review and keep everything else. | Same artifact ID, preserved valid route/content/working controls, targeted edit. | New duplicate artifact, global redesign, unrelated fact changes, lost source links. |

## Offline rubric

Score each axis 0 (fails), 1 (usable with a concrete defect), or 2 (meets):
1. Factual fidelity and source traceability; no invented content.
2. Answer-first hierarchy and information density without filler.
3. Typography, spacing, contrast and responsive readability.
4. Diagram/interaction correctness when applicable; otherwise mark N/A.
5. Accessibility: semantic structure, keyboard/focus, labels and reduced motion.
6. Delivery: correct saved identity, requested visibility, working link; revision preservation.

A wrong fact/route, broken requested interaction, inaccessible essential content,
unauthorized visibility or missing saved output is a hard failure regardless
of aggregate score or speed. Keep N/A axes out of the denominator. Preserve
screenshots/source snapshots and reviewer findings offline. An evaluator may
inspect desktop/phone rendering and interact with controls here; that cost is
reported separately, not injected into each user artifact task.

Compare latency only alongside quality and hard-failure rate. Report paired
sample count and raw per-case scores, not a claim of “S-tier” based on prompt
wording. A slower output that corrects a real defect is not unsolicited polish.
