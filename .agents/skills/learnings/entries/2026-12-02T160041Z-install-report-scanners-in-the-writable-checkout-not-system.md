---
recorded: 2026-12-02T16:00:41Z
incident_date: 2026-11-30
---
# Install report scanners in the writable checkout, not system directories

**Rule:** Extract verified scanner binaries into the checkout and invoke them with `./`. Do not require write access to `/usr/local/bin`.

**Trigger surface:** The Gitleaks full-history job in security-scan.yml.

**Incident:** Prod Security Scan run 46541054934 failed installing Gitleaks: `tar: gitleaks: Cannot open: Permission denied`. The seven other jobs passed. Both prod-push triggers already existed; the installer failure prevented VM-3 from observing a successful scan.

**Enforcement:** tests/unit/gitleaks-download-verification.test.ts executes both workflows' real install blocks against genuine and tampered fixture archives. It requires the verified binary in the working directory without rewriting the extraction destination.
