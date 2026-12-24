<!-- brand-kit:banner:start -->
<picture>
  <source media="(max-width: 640px)" srcset="./brand/banner-mobile.png">
  <img src="./brand/banner.png" alt="One wizard to scaffold TypeScript, linting, testing, and releases for any JS project." width="1600">
</picture>
<!-- brand-kit:banner:end -->

<br>

[![CI](https://github.com/rtorcato/repo-tooling/actions/workflows/ci.yml/badge.svg)](https://github.com/rtorcato/repo-tooling/actions/workflows/ci.yml)
[![npm version](https://badge.fury.io/js/@rtorcato%2Frepo-tooling.svg)](https://badge.fury.io/js/@rtorcato%2Frepo-tooling)
[![npm downloads](https://img.shields.io/npm/dm/@rtorcato%2Frepo-tooling)](https://www.npmjs.com/package/@rtorcato/repo-tooling)
[![Bundle size](https://img.shields.io/bundlephobia/minzip/@rtorcato/repo-tooling)](https://bundlephobia.com/package/@rtorcato/repo-tooling)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

[<img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" alt="Buy me a coffee" height="40">](https://buymeacoffee.com/rtorcato)


One CLI to scaffold, audit and fix your repo's whole toolchain — linting, tests, commits, releases & CI.


Most tooling libraries give you one piece — just TypeScript configs, or just an ESLint preset. **repo-tooling** covers the entire lifecycle: TypeScript, Biome/ESLint, Vitest/Jest, Commitlint, Husky, Semantic Release, GitHub Actions CI, and supply-chain security (Dependabot + CodeQL) — all wired together. The interactive `setup` wizard scaffolds everything in one shot; `doctor` checks an existing project for drift; `fix` applies the missing pieces incrementally.

**[Full documentation →](https://docs.torcato.dev/repo-tooling/)**

> **Supported stack:** pnpm, Biome, Vitest, tsup, Changesets, GitHub Actions,
> and the trunk and staged flows. Python (uv, Ruff, mypy, pytest) is
> **supported** with `python-library` / `python-cli` presets. Swift, Go, Rust, Perl and Kotlin
> are **partial** (`doctor` and `fix`, plus `swift-library`, `go-library` and `rust-library`
> presets; no guarantees). Everything else is **unsupported**:
> still usable through `rules.exceptions`, with no guarantees. See the
> [supported stack](https://docs.torcato.dev/repo-tooling/docs/guides/supported-stack/).

> **Package manager: pnpm by default, Bun opt-in** (`--package-manager bun`).
> Bun has [limits](https://docs.torcato.dev/repo-tooling/docs/guides/bun-package-manager/)
> and is outside the supported stack. npm and Yarn aren't generated.

## Install the AI skills

repo-tooling ships two agent skills (`repo-tooling` and `npm-publish`). Install them either way:

```bash
# Claude Code plugin marketplace
/plugin marketplace add rtorcato/repo-tooling
/plugin install repo-tooling@repo-tooling

# Any agent that supports skills (skills.sh)
npx skills add https://github.com/rtorcato/repo-tooling
```

## Start a new project

```bash
npx @rtorcato/repo-tooling setup
```

The wizard asks about each piece and scaffolds the project. To skip the
questions, start from a preset:

```bash
npx @rtorcato/repo-tooling setup --preset library -d ./acme-lib --yes
# presets: minimal | library | web-app | node-api | nextjs-app | react-app | swift-library | python-library | python-cli | go-library | rust-library | vite-plus | vite-plus-app

# The same, without the AI agent files (AGENTS.md, CLAUDE.md, .claude/, .cursor/, Copilot, .mcp.json.example)
npx @rtorcato/repo-tooling setup --preset library -d ./acme-lib --yes --no-ai-setup
```

`minimal` is tsconfig + Biome + Vitest and nothing else. `swift-library`
scaffolds a SwiftPM package instead of an npm one, and `python-library` /
`python-cli` a uv-managed Python package, `go-library` a Go module and
`rust-library` a Rust crate. `vite-plus` and `vite-plus-app`
put the repo on [Vite+](https://docs.torcato.dev/repo-tooling/docs/guides/vite-plus/)
instead of Biome, tsup and a separate Vitest. Without `--yes` in a terminal,
a preset first lists every file it would write and lets you uncheck parts.

## Already have a project?

Don't rerun `setup`. Use `doctor` and `fix`:

```bash
npx @rtorcato/repo-tooling doctor   # find what's missing or drifted
npx @rtorcato/repo-tooling fix      # apply fixes, asking before each one
```

Just want one config file? `npx @rtorcato/repo-tooling copy biome` (or
`tsconfig`, `oxlint`, `changesets`, …).

## Commands

| Command | What it does | Example |
| --- | --- | --- |
| `setup` | Interactive wizard that scaffolds a whole new project (add `--preset` to run non-interactively). | `npx @rtorcato/repo-tooling setup` |
| `list` | List every `fix` target, from the same registry as `fix --list` (`--json` for machine output). | `npx @rtorcato/repo-tooling list` |
| `copy <config>` | Copy a single config file into the current project. | `npx @rtorcato/repo-tooling copy biome` |
| `doctor` | Diagnose an existing project for missing or drifted tooling. | `npx @rtorcato/repo-tooling doctor` |
| `docs-check` | Fail a PR that adds a feature, export, CLI option or skill without touching the docs (`--mode warn\|enforce`). | `npx @rtorcato/repo-tooling docs-check --base origin/main` |
| `fix [target]` | Apply scaffolders for what `doctor` flagged (`--yes`, `--dry-run`, `--diff`). | `npx @rtorcato/repo-tooling fix` |

Every command takes `-d, --directory <path>`; run any with `--help` for its full flags.

`doctor` also ships as a GitHub Action, so CI can fail on drift:

```yaml
- uses: rtorcato/repo-tooling@v6.0.1  # pin the latest release tag
```

## Use with AI agents

| You use | Install |
| --- | --- |
| **Claude Code** | The plugin: `/plugin marketplace add rtorcato/repo-tooling`, then `/plugin install repo-tooling@repo-tooling` |
| **Any other agent** (Cursor, Copilot, Codex, …) | `npx @rtorcato/repo-tooling fix agents-md --yes` |

The [AI setup guide](https://docs.torcato.dev/repo-tooling/docs/guides/ai-setup/)
covers the other routes and what each file is for.

## Learn more

- [Getting started](https://docs.torcato.dev/repo-tooling/docs/guides/getting-started/): the full walkthrough
- [`.repo-tooling.json`](https://docs.torcato.dev/repo-tooling/docs/reference/repo-tooling-json/): the optional lockfile that lets `doctor` tell an opt-out from drift
- [GitHub Actions](https://docs.torcato.dev/repo-tooling/docs/reference/github-actions/#run-doctor-as-a-github-action): the `doctor` action's inputs and outputs
- [Biome](https://docs.torcato.dev/repo-tooling/docs/reference/biome/): extending the preset, and the Tailwind CSS v4 workaround
- [Using with repo-ai](https://docs.torcato.dev/repo-tooling/docs/guides/ai-issue-loop/): the optional companion that puts agents on your issue queue
- [Docs site](https://docs.torcato.dev/repo-tooling/docs/guides/docs-site/): the reusable deploy workflows (sites themselves come from [`@rtorcato/shared-docs`](https://github.com/rtorcato/shared-docs))

## What's new

See [CHANGELOG.md](CHANGELOG.md) for the full history.

## Related packages

- [@rtorcato/js-common](https://github.com/rtorcato/js-common) — General TypeScript/JS utilities (strings, dates, numbers, async, errors)
- [@rtorcato/browser-common](https://github.com/rtorcato/browser-common) — Browser Web API wrappers (clipboard, observers, storage, etc.)

## Roadmap

Direction and progress are tracked entirely on GitHub — see the
[milestones](https://github.com/rtorcato/repo-tooling/milestones) and
[open issues](https://github.com/rtorcato/repo-tooling/issues).

## Contributing

Contributions welcome — see [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT — see [LICENSE](LICENSE).

<!-- js-tooling:skills:start -->
## Install the skills (`npx skills`)

Any agent that supports the [`skills`](https://www.npmjs.com/package/skills) CLI can install this repo's skills straight from GitHub — no clone, no package install:

```bash
npx skills add https://github.com/rtorcato/repo-tooling --skill 'npm-publish'
npx skills add https://github.com/rtorcato/repo-tooling --skill 'repo-tooling'
```
<!-- js-tooling:skills:end -->
