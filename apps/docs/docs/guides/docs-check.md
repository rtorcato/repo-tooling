---
title: Docs check
description: Fail a PR that adds a feature, export, CLI option or skill without touching the docs.
---

`repo-tooling docs-check` compares a PR against its base and reports when the change is user-visible but no docs changed. It ships as a CLI subcommand, an input on the reusable `js-ci.yml`, and a standalone reusable workflow, `docs-check.yml`.

## What triggers it

A PR needs a docs change when any of these hold, unless its title type releases nothing:

| Trigger | Detected by |
| --- | --- |
| Title starts `feat:` | The PR title |
| Breaking change | `!` before the colon in any type, such as `fix!:` |
| Export map | `exports` / `bin` keys that appeared or disappeared in `package.json` (root and `packages/*`) |
| Entry-point exports | The set of exported names in the source files `exports` points to |
| CLI | `.command()` / `.option()` declarations added or removed under the `bin` source directory |
| Skills | Files under `skills/**` other than `SKILL.md` |

Skipped: titles typed `docs`, `chore`, `ci`, `test`, `build`, `style` or `refactor` (unless breaking), `changeset-release/*` branches and Dependabot PRs.

## What satisfies it

- Any change under `apps/docs/**` or `docs/**`, to a `README.md`, or to a `SKILL.md`.
- Or the `no-docs-needed` label **and** a PR body line `No docs needed: <reason of at least 10 characters>`. A label with no reason fails.

## Generated API docs

A repo that builds its API reference from source (TypeDoc) sets this in `.repo-tooling.json`, so export-name changes only warn. `feat:`, breaking, manifest, CLI and skill triggers stay hard:

```json
{ "docsCheck": { "generatedApi": true } }
```

## Modes

`--mode warn` (the default) annotates the PR and exits 0. `--mode enforce` fails the check. Start in `warn`, count false positives, then switch.

## Wiring it into CI

Either set the input on `js-ci.yml`:

```yaml
jobs:
  checks:
    uses: rtorcato/repo-tooling/.github/workflows/js-ci.yml@<full sha> # vX.Y.Z
    with:
      docs-check: true
      docs-check-mode: warn
```

or call the standalone workflow from a PR job, and add that job to your final `ci` job's `needs`:

```yaml
on:
  pull_request:
    types: [opened, synchronize, reopened, edited, labeled, unlabeled]
jobs:
  docs-check:
    permissions: { contents: read }
    uses: rtorcato/repo-tooling/.github/workflows/docs-check.yml@<full sha> # vX.Y.Z
```

`labeled`, `unlabeled` and `edited` matter: adding the label or the reason line re-runs the check. The `cli-version` input pins which CLI runs. It defaults to the release pinned in the workflow, not `latest`; pass a version to override it.

## Run it locally

```bash
npx @rtorcato/repo-tooling docs-check --base origin/main --title "feat: add x"
```

Flags: `--head`, `--title`, `--body`, `--labels a,b`, `--head-ref`, `--author`, `--mode`, `--json`. The same values are read from `PR_TITLE`, `PR_BODY`, `PR_LABELS`, `PR_HEAD_REF`, `PR_AUTHOR`, `DOCS_CHECK_BASE`, `DOCS_CHECK_HEAD` and `DOCS_CHECK_MODE`.

## doctor

`doctor` has a `Docs check` item. It is `optional-missing` until a workflow calls `docs-check.yml` (or `js-ci.yml` with `docs-check: true`), and it flags a caller whose `pull_request.types` lack `labeled`.

## Limits

Export detection reads `export` statements with a regex and follows no re-export into its target, so a new name behind `export * from` is missed. A behaviour change that keeps every name is also missed; the release docs check is the backstop.
