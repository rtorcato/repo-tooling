---
'@rtorcato/repo-tooling': minor
---

`setup` takes a `packageManager` setting, `pnpm` or `bun` (#1180), the first step of the Bun plan (#1179). It is an optional field in `ProjectConfig` and its JSON Schema, a wizard question, and `setup --package-manager <pnpm|bun>`; a missing field still means pnpm. It is separate from the `bun` runtime flag. `doctor` and `fix` now ask `detectPackageManager`, which reads `.repo-tooling.json`, then `package.json#packageManager`, then `pnpm-lock.yaml` or `bun.lock`. `setup` refuses Bun with Vite+, Turborepo, Nx or a `.gitlab-ci.yml`. Nothing generates Bun files yet: `--package-manager bun` only works with `--dry-run` until the scaffold lands, and pnpm output is unchanged.
