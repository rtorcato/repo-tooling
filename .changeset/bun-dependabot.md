---
'@rtorcato/repo-tooling': minor
---

A Bun repo's `dependabot.yml` now uses the `bun` ecosystem (#1185), step 6 of the Bun plan (#1179), from `setup` and `fix dependabot` alike. Doctor reports an `npm` block in a Bun repo as drift, and notes that Dependabot opens no security-update PRs for bun, only version updates. `renovate.json` matches the `bun` manager too. pnpm output is unchanged.
