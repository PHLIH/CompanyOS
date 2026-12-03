# Decisions

## 2026-12-03

- **One model for people and agents**: relationship-based tuples, a small
  policy layer, delegation, one decision function that every write path asks
  (Marko: "ok go").
- **In-house, shaped like OpenFGA**: tuples in Postgres, the model in
  `packages/access` written so that an OpenFGA server could replace the store
  mechanically (Marko: "ok").
- **Git**: a push to the default branch is the workspace's highest write
  permission (`git_admin`); any subject holding it may push, an agent
  included, and granting it to an agent always asks (Marko: "unless they have
  the WORKSPACE level git grants").
- **D1–D6 accepted as recommended** (Marko: "EXECUTE ENTIRELY e2e hardcore go
  ahead"). #13290 is not merged by this (merge only on the word "merge"):
  the work is on branch `access-control`, stacked on `kortix-surface`.
- **Revoke is `POST /relations/revoke`**: a DELETE with a body is not portable
  (the SDK's client sends none).
- **Deployed environments run `KORTIX_ACCESS_ENGINE=shadow`**: the role tables
  decide and the model's differences are logged; tests run `model`. Flip a
  deployed environment to `model` after its logs show no difference.
