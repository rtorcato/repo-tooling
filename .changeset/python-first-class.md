---
"@rtorcato/repo-tooling": minor
---

First-class Python support (#1089). `setup --preset python-library` and `python-cli` scaffold a uv-managed package: PEP 621 `pyproject.toml` with a uv dev group, a `src/` layout, Ruff, mypy and pytest configs, CI that installs with `uv sync --locked` and runs every tool through `uv run`, Dependabot on the `uv` ecosystem, CodeQL, git hooks and the AI agent files. `uv.lock` is written when uv is on `PATH`. `doctor` gains `uv` and `Python dev tools` checks and audits a Python package nested in a pnpm workspace (`Python (<dir>)`), with Dependabot `uv`/`pip` blocks for it; `fix` gains `uv-lock` and `python-lockfile`. An existing pip-based repo keeps its pip CI flow.
