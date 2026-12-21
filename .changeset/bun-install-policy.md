---
'@rtorcato/repo-tooling': minor
---

A Bun repo now gets the install policy pnpm repos get from `pnpm-workspace.yaml` (#1182), step 3 of the Bun plan (#1179). `setup --package-manager bun` merges `linker = "isolated"`, `minimumReleaseAge` and a `minimumReleaseAgeExcludes` list of the repo's own scoped packages into the one `bunfig.toml`, and adds `esbuild` to `package.json#trustedDependencies` for bundlers built on it. `doctor` reports `bun settings`, `bun build approvals` and the `bun@` pin, and `fix bun-install` merges what is missing without overwriting a value or dropping a `trustedDependencies` entry. The checks only appear for a Bun repo; pnpm output is unchanged.
