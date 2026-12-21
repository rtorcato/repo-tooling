---
'@rtorcato/repo-tooling': minor
---

`setup --package-manager bun` now writes a Bun scaffold (#1181), step 2 of the Bun plan (#1179). It installs with `bun install` and formats through `bunx`, checks `bun --version` first (no `corepack enable` hint, since Corepack can't install Bun), and pins `package.json#packageManager` to `bun@x.y.z`. The generated scripts (`verify`, `treeshake`), the pre-push hook, README, CONTRIBUTING, PR template, `.gitignore` and next-step messages name Bun commands, and workspaces go in `package.json#workspaces` instead of `pnpm-workspace.yaml`. `fix` follows the repo's package manager for its scripts and reminders, and the Biome and ESLint presets also ignore `bun.lock`. The generated `.github/` workflows and Dependabot config still use pnpm until the later steps of the plan, so a real Bun scaffold is not complete yet. pnpm output is unchanged.
