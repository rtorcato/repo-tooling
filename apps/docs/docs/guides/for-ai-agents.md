---
title: For AI Agents
description: Use @rtorcato/repo-tooling non-interactively from automated agents, CI bots, and scripts.
---

This page is for autonomous agents (Claude Code, Cursor, GitHub Copilot, CI bots, self-hosted assistants) that need to scaffold, audit, or fix JS/TS projects without human prompts. Every CLI command supports a non-interactive mode and emits structured JSON.

Quick orientation: [llms.txt](pathname:///llms.txt) is a single-file index of every doc URL. The repo also ships an [AGENTS.md](https://github.com/rtorcato/repo-tooling/blob/main/AGENTS.md) for agents working from a checkout.

## Agent-friendly command catalog

All commands take `-d <path>` for the target directory (defaults to `process.cwd()`).

### `setup` — scaffold a new project

```bash
# Sane defaults per project type. --yes guarantees no prompts even from a terminal.
npx @rtorcato/repo-tooling setup --preset library -d ./acme-lib --skip-install --yes
npx @rtorcato/repo-tooling setup --preset react-app -d ./my-app --skip-install --yes
npx @rtorcato/repo-tooling setup --preset nextjs-app -d ./my-site --skip-install --yes

# Any preset, without the AI agent files (AGENTS.md, CLAUDE.md, .claude/, .cursor/, Copilot, .mcp.json.example)
npx @rtorcato/repo-tooling setup --preset library -d ./acme-lib --skip-install --yes --no-ai-setup

# Full control via a JSON config file
npx @rtorcato/repo-tooling setup --config ./project.json --skip-install

# Get the JSON Schema for the config file
npx @rtorcato/repo-tooling setup --config-schema > project-config.schema.json

# Preview without writing
npx @rtorcato/repo-tooling setup --preset library --dry-run
```

Available presets: `minimal`, `library`, `web-app`, `node-api`, `nextjs-app`, `react-app`, `swift-library`, `python-library`, `python-cli`, `go-library`, `rust-library`, `none`, `vite-plus`, `vite-plus-app`.

`minimal` is tsconfig + Biome + Vitest and nothing else. Pass `--yes` whenever a
human might be at the terminal: without it, `--preset` prints its file list and
opens a deselection prompt. A piped or redirected stream is treated as CI and
never prompts.

`swift-library` scaffolds a SwiftPM package — no `package.json`, no install step, and the file list is entirely different. See the [Swift guide](./swift.md).

`go-library` scaffolds a Go module (`go.mod`, golangci-lint v2, CI with `go test -race`, Dependabot `gomod`), also without pnpm. See [Go](../reference/go.md).

`rust-library` scaffolds a Rust crate (`Cargo.toml`, `rust-toolchain.toml`, `deny.toml`, CI with `cargo clippy -D warnings`, `cargo test` and `cargo deny`, Dependabot `cargo`), also without pnpm. See [Rust](../reference/rust.md).

`python-library` and `python-cli` scaffold a uv-managed Python package (`pyproject.toml`, `src/` layout, Ruff, mypy, pytest, CI, Dependabot) — no `package.json`, and no pnpm. When uv is on `PATH` and `--skip-install` is absent they also write `uv.lock`; otherwise the output says so. See [Python](../reference/python.md).

`vite-plus` (a library) and `vite-plus-app` are opt-in and put the repo on Vite+ (`vp check`, `vp test`, `vp pack` / `vp build`) instead of Biome, tsup and a separate Vitest. Set `vitePlus: true` with `linting`/`formatting` `none` to get the same from `--config`; it is rejected alongside Biome, ESLint, Prettier or `oxlint`. See the [Vite+ guide](./vite-plus.md).

**`--dry-run` output:**

```json
{
  "directory": "/Users/x/projects/acme-lib",
  "config": { "projectName": "acme-lib", "projectType": "library", "...": "..." },
  "files": [
    "package.json",
    ".editorconfig",
    ".nvmrc",
    "knip.json",
    "tsconfig.json",
    "biome.json",
    "vitest.config.ts",
    "tsup.config.ts",
    "release.config.mjs",
    ".github/workflows/ci.yml",
    ".github/dependabot.yml",
    ".github/workflows/codeql.yml",
    "..."
  ]
}
```

### `doctor` — audit an existing project

```bash
npx @rtorcato/repo-tooling doctor --json -d ./existing-repo
```

**Output shape:**

```json
{
  "directory": "/path/to/repo",
  "results": [
    { "check": "Node", "status": "ok", "detail": "v24.16.0" },
    { "check": "TypeScript", "status": "ok", "detail": "tsconfig.json extends \"@rtorcato/repo-tooling/typescript/*\"" },
    { "check": "Biome", "status": "drift", "detail": "biome.json found but does not extend \"@rtorcato/repo-tooling/biome\"", "hint": "Run `npx @rtorcato/repo-tooling copy biome` to scaffold" },
    { "check": "Dependabot", "status": "optional-missing", "detail": "no .github/dependabot.yml", "hint": "Run `npx @rtorcato/repo-tooling fix dependabot` to scaffold weekly dep updates" }
  ]
}
```

Status values: `ok`, `drift` (file exists but doesn't extend the preset), `missing` (required file absent), `optional-missing` (optional convention absent), `declared` (a real deviation `.repo-tooling.json` `rules.exceptions` records on purpose, with its reason — don't fix it).

### `fix` — apply fixers for items doctor flagged

```bash
# Walk every doctor finding, apply each (no prompts, no surprises)
npx @rtorcato/repo-tooling fix --yes --json -d ./repo

# Apply a single fixer
npx @rtorcato/repo-tooling fix dependabot --yes --json
npx @rtorcato/repo-tooling fix engines --yes --json

# Preview without writing
npx @rtorcato/repo-tooling fix --yes --dry-run --json
```

**Output shape (`FixJsonResult`):**

```json
{
  "directory": "/path/to/repo",
  "target": null,
  "actions": [
    { "target": "engines", "check": "engines.node", "status": "applied", "doctorStatus": "drift", "filesWritten": ["package.json"] },
    { "target": "dependabot", "check": "Dependabot", "status": "skipped", "doctorStatus": "optional-missing", "filesWritten": [] },
    { "target": null, "check": "GitLab CI", "status": "unsupported", "doctorStatus": "optional-missing", "filesWritten": [] }
  ]
}
```

Action statuses: `applied` (fixer ran, files written), `dry-run` (would have written), `skipped` (user declined, fixer chose to skip, or an `optional-missing` finding in a bulk run — name its target to apply it), `already-ok` (no action needed), `unsupported` (no fixer registered for this check).

**Drift policy:** without `--yes`, drift cases default to "No" in the confirm prompt — your customisations are preserved. With `--yes`, drift IS overwritten. Safe-merge fixers (`biome`, `engines`, `husky`, `package-json`) never overwrite even with `--yes` — they only add/merge.

### `list` — enumerate the fix targets

```bash
npx @rtorcato/repo-tooling list --json
```

**Output shape:**

```json
{
  "targets": [
    {
      "target": "biome",
      "description": "Point biome.json at the @rtorcato/repo-tooling preset (merged into any existing config), plus the scripts that run it",
      "appliesTo": ["Biome"],
      "outputs": ["biome.json", "package.json (scripts)"],
      "riskLevel": "safe-merge",
      "canFixDrift": true
    }
  ],
  "tools": [
    { "name": "biome", "description": "…", "exports": [], "fixTarget": "biome" }
  ]
}
```

`targets` is read from the fix registry, the same list `fix --list --json` prints. `appliesTo` holds the `doctor` check names each target fixes. `tools` is deprecated: it keeps the pre-#828 keys for existing readers, but `name` is now the fix target, `exports` is always `[]`, and it will be removed in the next major. Read `targets` instead.

## Recommended workflows

### "Set up tooling for this new repo"

```bash
# 1. Decide the project type (or read from existing pkg deps)
PRESET=library  # or minimal, web-app, node-api, nextjs-app, react-app, swift-library, python-library, python-cli, go-library, rust-library

# 2. Preview
npx @rtorcato/repo-tooling setup --preset $PRESET --dry-run

# 3. Scaffold
npx @rtorcato/repo-tooling setup --preset $PRESET -d . --skip-install --yes

# 4. Install deps yourself (the CLI skips install when --skip-install is set)
pnpm install

# 5. Format the generated files (skipped along with the install), or `biome check .` fails
pnpm biome check --write .
```

### "Bring this existing repo up to spec"

```bash
# 1. Audit
DOCTOR=$(npx @rtorcato/repo-tooling doctor --json -d .)

# 2. Parse, decide whether to fix everything or specific items
#    (For agents: filter results where status is "drift", "missing" or "optional-missing")

# 3. Apply all fixable findings
npx @rtorcato/repo-tooling fix --yes --json -d .

# 4. Confirm
npx @rtorcato/repo-tooling doctor --json -d .
```

### "Gate CI on doctor"

```bash
npx @rtorcato/repo-tooling doctor --json --offline -d .
```

`--offline` skips every check that reads live GitHub state over `gh` (repo settings, secrets, milestones). Those checks report `status: "skipped"` and never count toward the exit code, so the gate doesn't depend on timing or on which account runs it.

### "Add Dependabot to this repo (and nothing else)"

```bash
npx @rtorcato/repo-tooling fix dependabot --yes --json -d .
```

## Exit codes

- `setup` — `0` on success, `1` on failure (validation error, write failure).
- `doctor` — `0` if every check is `ok`, `optional-missing`, `declared`, or `skipped`; `1` if any `drift` or `missing`.
- `fix` — always `0` (intent expressed; rerun `doctor` to confirm state). Unknown target → `1` with a JSON error payload.
- `list` — `0`.
- `copy` — `0` on success, `1` on unknown config name.

## Stable JSON shapes

The TypeScript types for every JSON payload are exported from the package:

- `import type { CheckResult, CheckStatus } from '@rtorcato/repo-tooling/...'` (doctor)
- `import type { FixActionRecord, FixJsonResult } from '@rtorcato/repo-tooling/...'` (fix)
- `setup --config-schema` ships the canonical `ProjectConfig` JSON Schema

Versions of these shapes follow semver (additive changes only within a major).
