---
'@rtorcato/repo-tooling': patch
---

The tree-shake check now lists the repo root (`.`) in the workspace next to `apps/*`, so Changesets can see the package. `fix treeshake-check` also adds both, plus the esbuild build approval, to an existing `pnpm-workspace.yaml` (before, a settings-only file left the check app outside the workspace and `treeshake` passed without running), and writes `package.json#workspaces` rather than a pnpm file in a Bun repo.
