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
- Open: D1–D6 in [`README.md`](README.md), section 7.
