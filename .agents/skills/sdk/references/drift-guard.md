# SDK/API drift guard

`.github/workflows/sdk-drift.yml` runs for ordinary pull requests into `dev`
that touch the API, contract, or SDK. It does not require the `test` label,
credentials, or a database. Run the same check from `apps/api`:

```sh
KORTIX_BILLING_INTERNAL_ENABLED=false KORTIX_URL=http://localhost:8008 \
  PLATINUM_API_KEY=not-a-real-drift-guard-key PLATINUM_API_URL=http://127.0.0.1:1 \
  bun test --env-file=scripts/test.env scripts/sdk-drift.test.ts
```

- `UNWRAPPED`: a canonical operation in the public OpenAPI document has no
  resolved SDK caller. Add an SDK call, or document why the operation is not
  an SDK surface (for example, a webhook).
- `UNMATCHED`: a statically resolved SDK method and path are not registered in
  the API. Use the served route or add it to the API.
- `RESPONSE`: the SDK transport's explicit object type and a documented JSON
  success response disagree on a top-level field, its type, or its optionality.
  Align the handler, response schema, and SDK type. Version-dependent omissions
  may justify keeping an SDK field optional.
  If the SDK declares different responses for one route, the guard pairs
  success variants with SDK responses by the closest set of field names.
  It still checks every comparable success variant.
- `HANDLER`: the actual sandbox-providers response disagrees with its
  documented shape. This is not baselined.

Use `apps/api/scripts/sdk-drift-baseline.txt` for exceptions. Each exact
finding is one line. The file lists the six known compatibility decisions
separately at the top. It also records the branch's pre-existing discrepancies;
the entries are not all verified API bugs. Remove entries that an intentional
fix resolves. To refresh the list, prepend `WRITE_SDK_DRIFT_BASELINE=1` to the
command above and review the diff. Do not accept newly detected drift by
refreshing the list. If a new exception is intentional, keep only its exact
lines and add a comment with the reason.

The guard uses static SDK REST call analysis and the API's registered OpenAPI
schemas. It skips non-OpenAPI route discovery, unresolved or external transports,
nested fields, opaque or open object schemas, and SDK response unions. It
checks the actual body only for the sandbox-providers handler. A handler that
changes an untested payload without changing the declared schema can still
drift. Add an output assertion when changing those handlers.
