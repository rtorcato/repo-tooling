---
'@rtorcato/repo-tooling': minor
---

A Bun repo now gets a Bun `ci.yml` (#1183), step 4 of the Bun plan (#1179): `oven-sh/setup-bun` pinned to a commit, a cache of `~/.bun/install/cache` and `node_modules` keyed on `bun.lock`, `bun install --frozen-lockfile`, and `bun run` / `bunx` commands. `setup`, `fix github-actions` and `doctor` all use it, as do the typedoc docs workflow and the install step `fix github-actions` writes when it moves a release job out of `ci.yml`. A Bun repo always gets the inline pipeline, not the pnpm reusable workflow. The release workflow still uses pnpm until the next step. pnpm output is unchanged.
