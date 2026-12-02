---
title: Core managed skill consolidation
status: implemented, awaiting independent review
owner: engineering
updated: 2026-12-02
---

# Core managed skill audit (KRTX-5373)

Scope: the issue says 18 named skills but names none. Audited the complete managed inventory: 21 skills, 26 references; also inspected the base kortix-cli stub and the loader/API/overlay adapters. Counts include each skill and all its Markdown references. No skill deleted or renamed. Every reference path remains available. Non-Markdown files: none.

| Skill | References | Lines before → after | Words before → after | Disposition |
|---|---:|---:|---:|---|
| kortix-apps | 8 | 1893 → 1896 | 13356 → 13302 | Updated |
| kortix-artifacts | 2 | 522 → 495 | 4270 → 3941 | Updated |
| kortix-calendar | 0 | 91 → 91 | 826 → 757 | Updated |
| kortix-channel-memory | 0 | 121 → 93 | 1060 → 801 | Updated |
| kortix-chrome | 0 | 119 → 119 | 1062 → 1062 | Retained |
| kortix-computer | 0 | 198 → 198 | 1722 → 1556 | Updated |
| kortix-connectors | 2 | 720 → 720 | 4766 → 4766 | Retained |
| kortix-design | 3 | 799 → 799 | 7009 → 7009 | Retained |
| kortix-drives | 0 | 189 → 191 | 1660 → 1619 | Updated |
| kortix-evals | 0 | 295 → 295 | 2336 → 2247 | Updated |
| kortix-genui | 0 | 228 → 231 | 3368 → 3278 | Updated |
| kortix-goals | 0 | 194 → 194 | 1781 → 1715 | Updated |
| kortix-harness-refinement | 0 | 207 → 207 | 1679 → 1610 | Updated |
| kortix-memory | 0 | 217 → 217 | 1457 → 1430 | Updated |
| kortix-onboarding | 0 | 362 → 362 | 3273 → 3161 | Updated |
| kortix-program-agents | 0 | 104 → 104 | 888 → 853 | Updated |
| kortix-slack | 1 | 1457 → 1457 | 10241 → 10133 | Updated |
| kortix-system | 7 | 1500 → 1500 | 14490 → 14323 | Updated |
| kortix-teams | 0 | 393 → 393 | 3309 → 3236 | Updated |
| kortix-ui | 3 | 1184 → 1184 | 9078 → 9004 | Updated |
| kortix-user-memory | 0 | 119 → 120 | 866 → 831 | Updated |

## Ownership and structural changes

- kortix-artifacts owns readable-deliverable routing, publication, show delivery, naming, visibility and revision rules. Its checklist remains the sharing owner; its design reference remains the HTML/doc contract owner. Repeated descriptions of these contracts were replaced with references, not moved into a new skill.
- kortix-drives owns mount discovery, file persistence, memory placement and common memory-file format. kortix-channel-memory now loads that owner instead of repeating the format. Channel privacy, DM visibility, member configuration, sources, concurrency and forgetting remain.
- kortix-system owns credentials, CRs, scheduling and runtime. Its machine section points to Drives and Artifacts instead of competing storage advice. Capability map now says artifacts by default and preserves exports.
- kortix-genui remains the inline-visual syntax owner. Explicit inline charts/cards remain inline. Onboarding retains its special GenUI shapes.
- kortix-apps remains the hosted/stateful application owner. Read-only deliverables route to Artifacts; persistent data, sign-in, services and scheduled execution remain Apps.
- kortix-connectors remains external-system/account/policy owner. Its descriptions were already short; no body or credential changes made. The App-specific connector reference remains an adapter recipe, not a new policy owner.
- Slack and Teams retain their native file transport, message limits, consent flows, approval and refusal behavior. Their descriptions are shortened, not their transport contracts. Generic show instructions do not replace native channel delivery.
- Memory/user-memory keep their distinct workspace/user rubrics. Goals, evals and harness refinement keep lifecycle/verifier/permission rules. Browser and computer keep physical-machine access and no-cookie/no-token extraction rules. UI/design keep library/token/accessibility and review requirements.
- My Kortix now asks its colleague for a private artifact link for readable output; explicit export files retain copy-to-parent and Drive persistence. No tool grant, role, API, visibility implementation, authentication or data retention changes.

## Boundaries checked

Entry: SKILL.md descriptions in the catalog and bodies loaded from @kortix/starter. Adapters: API /v1/skills, compiled embedded fallback, image materializer, runtime overlay. Caller exercise: normal fetch and full=1, one exact reference, traversal and unknown skill. Materialization and runtime overlay match all 48 files byte-for-byte. Existing starter tests exercise missing roots and both starter variants. Existing catalog tests exercise unknown skills and references.

## Evaluation limits

Baseline starter: 71 pass, 0 fail. Head starter: 71 pass, 0 fail. API prompt/catalog/routes: 39 pass, 0 fail. Overlay/manifest: 54 pass, 0 fail.

Existing model task artifact-from-chat was inspected, not executed. kortix evals suites --json returned {"suites": []}. This worker is explicitly forbidden to start sessions; model eval trials and independent G9 therefore belong to the coordinator/scheduled gate. No behavioral model score or quality improvement is claimed. No regression-first source-text assertions were added: this is an instruction-only change, not executable behavior, and the repository forbids source-text tests. The already-existing source drift and embedded guards were run unchanged.

Rollback: revert this PR and redeploy the API/managed skills. No data or permission rollback required.
