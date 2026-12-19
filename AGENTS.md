# AGENTS.md

Orientation for coding agents working with `@rtorcato/repo-tooling`. Human-readable docs live at https://docs.torcato.dev/repo-tooling/.

## What this is

A one-package JavaScript / TypeScript tooling distribution. Ships every preset (TypeScript, Biome, ESLint, Prettier, Vitest, Jest, Commitlint, semantic-release, tsup, esbuild, Vite, Playwright) plus a CLI to scaffold and audit projects. Consumers get one install.

**Swift** repos (detected via `Package.swift`) are covered end to end: `setup --preset swift-library` scaffolds a SwiftPM package, and `doctor`/`fix` run the language-agnostic checks plus SwiftLint / Periphery / `.gitignore` / `Package.swift`. **Python** is first-class (#1089): `setup --preset python-library` / `python-cli` scaffold a uv-managed package (PEP 621 `pyproject.toml`, `src/` layout, Ruff, mypy, pytest, CI, Dependabot `uv`), and `doctor`/`fix` check uv, the dev tools, Ruff / mypy / pytest / `.gitignore` / CI / git hooks, including a Python package inside a pnpm workspace. **Perl** distributions (detected via `cpanfile` / `Makefile.PL` / `dist.ini`) get the same deal: Perl::Critic / perltidy / `.gitignore` / CI / git hooks, no `setup` preset. **Go** modules (detected via `go.mod`) are partial (#1093): `setup --preset go-library` scaffolds a module, and `doctor`/`fix` check `go.mod`, golangci-lint v2, `.gitignore`, tests, CI (`go vet`, golangci-lint, `go test -race`), SHA-pinned actions and git hooks, with Dependabot on `gomod`. **Kotlin / Android** Gradle repos (`settings.gradle.kts` / `build.gradle.kts`) get `doctor`/`fix`, no `setup` preset: wrapper, version catalog, ktlint, detekt, `.gitignore`, CI, Dependabot `gradle`. **Rust** crates and workspaces (detected via `Cargo.toml`) are partial too (#1095): `setup --preset rust-library` scaffolds a crate, and `doctor`/`fix` check `rust-toolchain.toml`, `deny.toml`, `.gitignore`, CI (`cargo fmt --check`, `cargo clippy -D warnings`, `cargo test`, `cargo deny`), SHA-pinned actions and git hooks, with Dependabot on `cargo` and `rust-toolchain`. See `src/languages/` — one directory per language module, `src/base/` for what's shared.

repo-tooling stands alone. The **ai-issue-loop** pipeline (the `loop` commands, its skills, and the label / agent-user / skills checks) is an optional companion package, `@rtorcato/repo-ai`, since #658. Nothing here requires it or checks for it; `repo-tooling loop` only prints a pointer there. Its settings live in repo-ai's own `.repo-ai.json`. The old `rules.aiLoop` and `rules.requiredSkills` keys in `.repo-tooling.json` are deprecated: they still validate, repo-tooling carries them forward without reading them; `apps/docs/docs/guides/ai-setup.md` says how to move them. See `apps/docs/docs/guides/ai-issue-loop.md` for how the two fit together.

## CLI surface (agent-friendly)

Every command supports `--json` and a non-interactive mode. Combine with `--yes` for fully autonomous use.

| Command | Non-interactive | JSON output | Use case |
|---|---|---|---|
| `setup --preset <name>` | ✅ (non-TTY, or with `--yes`) | `--dry-run` only | Scaffold a new project. Presets: `minimal`, `library`, `web-app`, `node-api`, `nextjs-app`, `react-app`, `swift-library`, `python-library`, `python-cli`, `go-library`, `rust-library`, and the opt-in `vite-plus` / `vite-plus-app` (Vite+ owns lint, format, test and build; see `apps/docs/docs/guides/vite-plus.md`). In an interactive terminal it first prints the file list and lets you deselect; pass `--yes` for the one-shot behaviour. Add `--no-ai-setup` to skip the AI agent files (also works with `--config` and the wizard). |
| `setup --config <path>` | ✅ | `--dry-run` only | Scaffold with a full `ProjectConfig` JSON file. See `setup --config-schema`. |
| `setup --config-schema` | ✅ | ✅ (JSON Schema) | Print the JSON Schema for `ProjectConfig`. Use to validate configs before scaffolding. |
| `setup --dry-run` | ✅ | ✅ | Print resolved config + file list without writing. Pair with `--preset` or `--config`. |
| `doctor --json` | ✅ | ✅ | Audit a project. Returns `{ directory, results: [{ check, status, detail, hint? }] }`. Status: `ok` / `drift` / `missing` / `optional-missing` / `declared` / `skipped`. |
| `doctor --offline` | ✅ | ✅ | Skip every check that reads live GitHub state via `gh` (branch protection, repo settings, secrets, milestones); they report `status: "skipped"`. Use it for CI gates, so the result never depends on timing or on which account runs it. |
| `doctor --rules-from <owner/repo>` | ✅ | ✅ | Report how this repo's `config`/`rules` differ from a reference repo's `.repo-tooling.json` (read over `gh`). Informational only — adds a `rulesReference` key to the JSON, never a check result, never affects the exit code. |
| `doctor --snapshot` | ✅ | ✅ | Read the live GitHub settings over `gh` and merge them into `rules.github` in `.repo-tooling.json` (#863). Runs no checks; the only `doctor` mode that writes. The JSON lists `omitted` fields the token couldn't read and `departures` from the standard. Refuses `--offline` and a missing or pre-v4 lockfile. |
| `setup --from <owner/repo>` | ❌ (seeds the wizard) | `--dry-run` only | Seed the wizard's defaults from a reference repo's recorded config. Seeded, not skipped — every question is still asked. |
| `fix --json --yes` | ✅ | ✅ | Walk every doctor finding, apply fixers. Returns `FixActionRecord[]` with `status: applied | dry-run | skipped | already-ok | unsupported`. |
| `fix <target> --json --yes` | ✅ | ✅ | Apply one fixer. Targets from `list --json`. |
| `fix --dry-run` | ✅ | ✅ | Print what each fixer would write without writing. Combine with `--json`. |
| `list --json` | ✅ | ✅ | Enumerate every fix target, from the same registry as `fix --list --json`: `targets[]`, each `{ target, description, appliesTo, outputs, riskLevel, canFixDrift }`. The old `tools[]` shape is still emitted, derived from the registry, until the next major. |
| `copy <name>` | ✅ | text only | Copy a single preset (`biome`, `tsconfig`) into the current directory. |

## Recommended workflows

### Scaffolding a new project from scratch

```bash
npx @rtorcato/repo-tooling setup --preset library -d ./acme-lib --skip-install
```

For full control:

```bash
# 1. Get the schema
npx @rtorcato/repo-tooling setup --config-schema > project-config.schema.json

# 2. Write a config matching it
cat > project.json <<EOF
{
  "projectName": "@your-scope/acme-lib",
  "projectType": "library",
  "typescript": {"enabled": true, "config": "base"},
  "linting": {"tool": "biome"},
  "formatting": {"tool": "biome"},
  "testing": {"framework": "vitest", "environment": "node"},
  "gitHooks": true,
  "commitLint": true,
  "semanticRelease": true,
  "securityAutomation": true,
  "bundler": "tsup"
}
EOF

# 3. Preview, then scaffold
npx @rtorcato/repo-tooling setup --config project.json --dry-run
npx @rtorcato/repo-tooling setup --config project.json -d ./acme-lib --skip-install
```

### Auditing an existing project

```bash
# Get findings
npx @rtorcato/repo-tooling doctor --json -d ./existing-repo > doctor.json

# Apply every fixable finding (no prompts, no surprises)
npx @rtorcato/repo-tooling fix --yes --json -d ./existing-repo > applied.json

# Re-audit to confirm clean
npx @rtorcato/repo-tooling doctor --json -d ./existing-repo
```

### Targeted fixes

```bash
# Apply one fixer from the list (run `list --json` for every target)
npx @rtorcato/repo-tooling fix dependabot --yes --json
npx @rtorcato/repo-tooling fix engines --yes --json
npx @rtorcato/repo-tooling fix bun --yes --json         # Bun runtime/test config
```

## Drift policy (important)

`fix` defaults the confirm prompt to **No** for drift cases (existing file that doesn't extend our preset). The `--yes` flag is required to overwrite drift. Safe-merge fixers (`biome`, `engines`, `husky`, `package-json`) never overwrite — they add/merge — and use friendlier prompt wording. `fix --json` implies `--yes` (prompts would corrupt JSON output).

Fixers marked `explicitOnly` are exempt from `fix` all *and* from `fix --yes` — they only run when named as the target. Today that is `github-settings` (applies `rules.github`, which can weaken protection, #866), `release-environment` (changes what a merge does), `milestones` (closing one fires `release.yml`, #833), `npm-trusted-publisher` (registers an OIDC trusted publisher on npm via `npm trust github`; refuses when the package isn't on npm yet, local npm < 11.15.0, or not logged in) and `changesets-migrate` (swaps semantic-release for Changesets, #967).

The same goes for every `optional-missing` finding: a bulk `fix` records it `skipped`, because optional tools are often mutually exclusive (Biome / ESLint / Prettier / Oxlint, semantic-release / Changesets / Release Please) and installing them all is never the intent (#630). Name the one you want — `fix editorconfig --yes`.

A fixer may also **refuse** — the target file holds something the generator cannot reproduce, so overwriting would destroy it. Today that is `dependabot` against a config with repo-local `ignore:` rules (#422), `biome` against a `biome.json` that does not parse, whose settings cannot be merged (#587), and `milestones` when a workflow, in the working tree or on the default branch, runs on milestone close, since closing would publish (#833, #838). A targeted `fix dependabot` then exits 1 with `error: dependabot-ignore-rules`; a bulk `fix --yes` records it `skipped` and carries on with the rest. Neither `--yes` nor `--json` overrides it — resolve the named rules by hand and re-run.

## Source-of-truth files in the repo

- `src/cli/commands/setup.ts` — `ProjectConfig` interface and the setup orchestrator
- `src/cli/commands/setup-presets.ts` — preset definitions, JSON Schema, config validator, `computeFileList`
- `src/cli/commands/doctor.ts` — all checks and the public `runDoctor(dir)` / `evaluateNodeVersion(version)` / `nextStepSuggestions(results)`
- `src/cli/commands/fix.ts` — `Fixer` interface, fixer registry, `fixCommand`
- `src/cli/commands/fix-targets.ts` — shared check → fix target map (used by both doctor's footer and fix's lookup)
- `src/cli/generators/` — one file per concern (linting, testing, build, git, github-actions, security, misc)
- `tooling/` — every shipped preset, mirrored 1:1 with `package.json` `exports`

## Freeze: no new `rules.*` keys (#1021)

Do not add new `rules.*` keys to `.repo-tooling.json` until the reference-model ADR is accepted. `rules.github` already behaves like a GitHub-settings manager inside a scaffolder (`src/base/github-settings.ts`), and every new key adds drift surface, admin-token edge cases and migration work. Defer requests such as #998 (`rules.flow`) and anything similar: loop agents must not pick those issues up, and should leave them for a human. Bug fixes to existing keys are still fine.

## Conventions in this repo

- Conventional commits enforced via commitlint; header max 100 chars, body/footer line length unenforced
- Biome for lint + format (run via `pnpm run check`, i.e. `biome check .` over the whole repo — the same script this package emits to consumers)
- Tests live alongside source in `tests/`; vitest with no separate config
- Releases use Changesets (#940). A PR that changes the published package adds a changeset (`pnpm changeset`). Merging to `main` does not release: each push opens or updates the "Version Packages" PR, which bumps `package.json`'s `version` and writes `CHANGELOG.md`. Merging that PR is the release, and its `publish` job in `release.yml` waits for one `release` approval. Keep the filename and the environment name: npm trusted publishing is bound to both. See RELEASING.md
- `pnpm-workspace.yaml` lists `.` so Changesets sees the root package; drop it and every changeset fails with "not in the workspace"

## Pointers

- Site index for LLMs: https://docs.torcato.dev/repo-tooling/llms.txt
- Full CLI guide: https://docs.torcato.dev/repo-tooling/docs/guides/cli/
- For AI agents: https://docs.torcato.dev/repo-tooling/docs/guides/for-ai-agents/
- Source: https://github.com/rtorcato/repo-tooling
