---
'@rtorcato/repo-tooling': patch
---

Harden what a Bun repo gets:

- The generated `docs.yml` restores only Bun's download cache, not `node_modules`, since that job can write to the repo.
- Generated commands use `bunx --no-install`, so a missing tool fails instead of being downloaded.
- `fix github-actions` and `fix typedoc` pin `packageManager` to `bun@x.y.z` when it isn't set, so `setup-bun` doesn't float to the latest release.

`fix` never replaces an existing `docs.yml`: in a Bun repo that has one, remove the `node_modules` line from its cache step by hand.

pnpm output is unchanged.
