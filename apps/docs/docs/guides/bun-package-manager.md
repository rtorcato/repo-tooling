---
title: Bun as package manager
description: Scaffold a JS or TypeScript project that installs with Bun instead of pnpm, what changes, and what it can't do yet.
---

pnpm is the default. Bun is opt-in, for JavaScript and TypeScript projects.

:::caution Unsupported
Bun is outside the [supported stack](./supported-stack.md): it may work, but nothing is promised.
:::

This is about the **package manager**: what installs dependencies and runs scripts. Targeting the Bun **runtime** (`bunfig.toml` and a Bun-typed tsconfig) is a separate choice, covered in the [Bun reference](../reference/bun.md).

## Pick Bun

Install [Bun](https://bun.sh) first. Corepack can't install it. You still need Node, which the tools and npm publishing run on.

```bash
npx @rtorcato/repo-tooling setup --package-manager bun
npx @rtorcato/repo-tooling setup --preset library --package-manager bun
```

The wizard also asks which package manager you want. The choice is saved as `"packageManager": "bun"` in `.repo-tooling.json`.

`doctor` and `fix` treat a repo as a Bun repo from the first of these they find:

1. `packageManager` in `.repo-tooling.json`
2. `packageManager` in `package.json` (`bun@x.y.z`)
3. A `bun.lock` or `bun.lockb`, when there is no `pnpm-lock.yaml` or `pnpm-workspace.yaml`

There is no command that converts an existing pnpm repo to Bun.

## What changes

### Install and scripts

- Dependencies install with `bun install`. Commit `bun.lock`: CI installs with `--frozen-lockfile`.
- `package.json#packageManager` is pinned to `bun@x.y.z`, which `oven-sh/setup-bun` reads in CI. It takes the version of the Bun on your machine, or a fallback if Bun isn't on your `PATH`.
- Generated scripts, hooks and docs say `bun run …`.
- Workspaces are listed in `package.json#workspaces`. No `pnpm-workspace.yaml` is written.

### `bunfig.toml`

repo-tooling adds these `[install]` settings, keeping any value you already set:

| Setting | Why |
| --- | --- |
| `linker = "isolated"` | A package sees only the dependencies it declares. |
| `minimumReleaseAge = 86400` | Holds back versions published in the last day. |
| `minimumReleaseAgeExcludes` | Exempts your own scoped packages, listed by name. |

### `trustedDependencies`

Bun runs a dependency's install scripts only if it is trusted. repo-tooling adds `esbuild` to `package.json#trustedDependencies` when your bundler needs it.

The list **replaces** Bun's built-in one, so name every package whose script must run.

`doctor` checks both (`bun settings`, `bun build approvals`). Fix drift with:

```bash
npx @rtorcato/repo-tooling fix bun-install
```

### CI

The GitHub Actions workflows set up Bun with `oven-sh/setup-bun`, cache `~/.bun/install/cache` and `node_modules`, and install with `bun install --frozen-lockfile`. A Bun repo always gets the workflow inline, not a call to the shared reusable one.

### Releases

Bun repos publish with the **npm CLI**, because `bun publish` supports neither OIDC trusted publishing nor provenance. The release workflow keeps both.

With Changesets, the version step also runs `bun install --lockfile-only`, so `bun.lock` picks up the new versions.

Published packages can't use `workspace:` or `catalog:` specs in `dependencies`, `peerDependencies` or `optionalDependencies`, because npm publishes them as written. The release job fails before publishing if it finds one, and `doctor` reports it as `bun publish specs`. In a monorepo, depend on your own packages with a plain semver range.

### Dependabot

`dependabot.yml` uses the `bun` ecosystem, which reads the text `bun.lock` only, not the binary `bun.lockb`.

:::warning No security updates
Dependabot opens **no security-update PRs** for Bun, only version updates. GitHub also doesn't read `bun.lock`, so its alerts miss transitive dependencies. Run `bun audit`, and act on alerts yourself.
:::

## What stays pnpm-only

`setup` refuses `packageManager: bun` with any of these:

- GitLab CI (a `.gitlab-ci.yml` already in the repo)
- Vite+
- Turborepo
- Nx

It also refuses Bun for a language other than JavaScript or TypeScript. No Bun catalogs are written.
