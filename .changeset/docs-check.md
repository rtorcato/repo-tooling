---
"@rtorcato/repo-tooling": minor
---

New `docs-check` command (#1060): flags a PR that adds a feature, public export, CLI option or skill file without touching the docs (`apps/docs/**`, `docs/**`, `README.md`, `SKILL.md`) or carrying the `no-docs-needed` label plus a `No docs needed: <reason>` body line. A breaking `fix!:` counts, and a repo with generated API docs (`docsCheck.generatedApi` in `.repo-tooling.json`) only gets a warning on export changes. Warn-only by default (`--mode enforce` fails). Also adds a `docs-check` input and `docs-check-mode`/`cli-version` inputs to the reusable `js-ci.yml`, a standalone `docs-check.yml`, and a `Docs check` item in `doctor` (`optional-missing` until adopted).
