---
title: Python
description: Scaffold a uv-managed Python package, and the Ruff, mypy and pytest checks doctor runs on a pyproject.toml repo.
---

Python is a first-class language module: see the [supported stack](../guides/supported-stack.md). `setup` scaffolds a package, and `doctor` and `fix` audit and repair one.

The standard here is **uv for the environment and lockfile, Ruff for lint *and* format, mypy for types, pytest for tests**, on a `src/` layout.

## Scaffold a package

```bash
npx @rtorcato/repo-tooling setup --preset python-library -d ./my-lib --yes
npx @rtorcato/repo-tooling setup --preset python-cli     -d ./my-tool --yes
```

`setup` refuses a package name that would scaffold a broken project: a Python keyword (`class`), a standard-library module (`logging`) or a tool the scaffold installs (`pytest`). The wizard rejects it at the prompt too, and `--dry-run` writes nothing, not even the target directory.

`python-cli` is the library plus a `[project.scripts]` entry point and a `cli.py` with a `main()`. Both write:

- `pyproject.toml` (PEP 621 metadata, `requires-python = ">=3.10"`, a uv `[dependency-groups]` dev group with ruff, mypy and pytest, a hatchling build)
- `src/<package>/` with `py.typed`, and a `tests/` file that passes
- `ruff.toml`, `mypy.ini`, `pytest.ini`, a Python `.gitignore` and an `.editorconfig` section
- `.github/workflows/ci.yml` running Ruff, mypy and pytest through `uv run`, Dependabot on the `uv` ecosystem, CodeQL, and `.githooks/`
- the usual README and AI agent files, and `.repo-tooling.json`. `AGENTS.md`, the Cursor and Copilot rules and the Claude skill describe uv, Ruff, mypy and pytest instead of TS/JS; `fix ai` replaces JS ones written earlier

When uv is on `PATH`, setup also runs `uv lock` to write `uv.lock`. It is skipped with `--skip-install`, or when uv is missing or offline; setup then tells you to run `uv sync` and commit the lockfile, because CI installs with `uv sync --locked`. There is no release workflow: publishing to PyPI is out of scope.

### Over an existing `pyproject.toml`

Setup keeps your manifest and scaffolds nothing under `src/`. It does two things so the CI it writes can pass:

- adds whichever of ruff, mypy and pytest the `dev` dependency group lacks, without touching the rest of the file, then locks again
- writes `tests/test_smoke.py`, a placeholder, when the repo has no tests (pytest fails when it collects nothing)

A repo already on uv (`uv.lock`, `[tool.uv]` or `[dependency-groups]`, including a workspace root) stays on uv. Otherwise a repo that installs from requirements files, or a manifest with no `[project]` table, keeps the pip flow, and so does a Poetry project without a `uv.lock`: the manifest is not edited, and CI and Dependabot use pip.

## Checks

| Check | Status when absent | Fix target |
|---|---|---|
| `pyproject.toml` | `missing` | — (package metadata you write) |
| uv | `optional-missing` | `uv-lock` |
| Ruff | `missing` | `ruff` |
| mypy | `missing` | `mypy` |
| pytest | `missing` | `pytest` |
| Python dev tools | `optional-missing` | — (`uv add --dev ruff mypy pytest`) |
| Python .gitignore | `missing` | `python-gitignore` |
| Python tests | `missing` | — (write tests, or `python-ci`) |
| Git hooks | `optional-missing` | `python-git-hooks` |
| Pre-push hook | `optional-missing` | `python-git-hooks` |
| lockfile | `optional-missing` | `python-lockfile` |
| Python (`<dir>`) | `drift` | — (see below) |

`pyproject.toml` is checked for two things no tool infers for you: a `[project]` table (or Poetry's `[tool.poetry]`), and a `requires-python` floor. Without the floor, pip installs the package on an interpreter it cannot run on and the failure lands on the user at import time. There's no fixer — that content is the project's own metadata.

`Python tests` has two halves: a suite must exist (`tests/`, `test/`, or a root-level `test_*.py`), and some pipeline (`.github/workflows/*` or `.gitlab-ci.yml`) must actually run `pytest`. A `tests/` directory nothing executes reads as covered, which is worse than having none.

Each tool config is accepted in any of its standard homes — `ruff.toml`, `mypy.ini`, `pytest.ini`, `setup.cfg`, `tox.ini`, or the matching `[tool.*]` table in `pyproject.toml`. A repo that already configures them in `pyproject.toml` passes untouched.

`uv` is `ok` with a committed `uv.lock`, `drift` when uv is configured (`[tool.uv]` or a `[dependency-groups]` table) but nothing is locked, `ok` for a Poetry project, and `optional-missing` otherwise: pip and requirements files keep working, uv is the recommendation. `Python dev tools` looks for ruff, mypy and pytest in `pyproject.toml`, the requirements files and `uv.lock`, so CI and every contributor share one version of each.

`python-lockfile` records the `python-library` config, or `python-cli` when `pyproject.toml` declares `[project.scripts]`.

## Python inside a JS repo

A pnpm workspace can hold a Python package (a `pyproject.toml` at the root beside `package.json`, or one or two levels down). `doctor` audits each one and reports a `Python (<dir>)` row: `ok`, or `drift` naming the failing checks. CI is judged at the repo root, where the workflows live, and the root `.gitignore` is not re-checked. Run `doctor --directory <dir>` for the full Python report, and `fix --directory <dir>` to repair it.

GitHub only runs workflows from the repo root, so CI for a package below it goes there too:

```bash
npx @rtorcato/repo-tooling fix python-ci --directory packages/pylib
# writes .github/workflows/python-packages-pylib.yml at the repo root
```

The workflow runs the same lint, typecheck and test jobs with `working-directory: packages/pylib`, and leaves your `ci.yml` alone. Its jobs are not part of `ci.yml`'s `ci` gate. To block merges on them, add `python-packages-pylib`, that workflow's own gate job, to branch protection's required checks. A later `fix python-ci` leaves the file as it is while it still runs `pytest`; delete it to regenerate.

Dependabot gets a block for each nested project too: `uv` where `uv.lock` is committed, `pip` otherwise. `fix dependabot` writes them and `doctor` flags a config without them.

## Configs

```bash
npx @rtorcato/repo-tooling fix ruff     # ruff.toml
npx @rtorcato/repo-tooling fix mypy     # mypy.ini
npx @rtorcato/repo-tooling fix pytest   # pytest.ini
npx @rtorcato/repo-tooling fix python-gitignore
```

All three are also available via `copy`:

```bash
npx @rtorcato/repo-tooling copy ruff
```

They're written as standalone files rather than merged into `pyproject.toml`: that file is the project's own metadata, and merging a table into it needs a TOML round-tripper this CLI doesn't carry.

### Ruff

Ruff is the linter **and** the formatter. **black is deliberately not part of the standard** — Ruff's formatter is black-compatible, and a second *rewriting* formatter fights the first. (Same reasoning as SwiftFormat on the [Swift](./swift.md) side.) `flake8`, `isort` and `pyupgrade` are likewise absent: the `select` list covers all three.

```toml
line-length = 100
target-version = "py310"

[lint]
select = ["E", "W", "F", "I", "UP", "B", "SIM", "RUF"]
ignore = ["E501"]

[format]
quote-style = "double"
indent-style = "space"
```

`E501` (line too long) is ignored on purpose: it's the formatter's job, and leaving it on makes every long string literal a lint error the formatter isn't allowed to fix.

### mypy

Strict on your own code, lenient on third-party packages that ship no types. Without the second half a single untyped dependency turns every import into an error and the whole run gets ignored.

```ini
[mypy]
python_version = 3.10
strict = True
warn_unused_configs = True
warn_unreachable = True
show_error_codes = True
```

### pytest

```ini
[pytest]
testpaths = tests
addopts = --strict-markers --strict-config
filterwarnings =
    error
```

`--strict-markers` and `--strict-config` turn a typo'd marker or config key into a failure instead of a silent skip. Warnings are errors for the same reason — a `DeprecationWarning` nobody sees is a bug waiting for the next major release.

### `.gitignore`

The `python-gitignore` fixer **appends** rather than replacing, so project-specific entries survive. It adds only what's absent:

```gitignore
__pycache__/
*.py[cod]
*.egg-info/
.eggs/
build/
dist/
.venv/
venv/
.env
.pytest_cache/
.mypy_cache/
.ruff_cache/
.coverage
htmlcov/
```

## Git hooks

Husky is an npm package, so a Python repo can't use it without dragging node into a toolchain that otherwise has none. The node-free equivalent is a committed hooks directory:

```bash
npx @rtorcato/repo-tooling fix python-git-hooks
```

| Hook | Runs |
|---|---|
| `.githooks/pre-commit` | `ruff format` then `ruff check --fix` |
| `.githooks/pre-push` | `ruff check`, `mypy .`, `pytest` — the same gate as CI |

In a uv-managed repo (the same test as [CI](#ci) below) every command goes through `uv run`, so the hooks work without activating `.venv`. Any other repo calls the tools from `PATH`.

The `pre-commit` *framework* (the Python tool of that name) is deliberately not used: it's a second config file, a second pinned-tool source, and a second place to keep the CI commands in sync. The hooks run the tools the same way CI does.

`core.hooksPath` is per-clone local git config, not a committed file, so `doctor` never reports its absence as drift. Each clone needs it once:

```bash
git config core.hooksPath .githooks
```

## CI

```bash
npx @rtorcato/repo-tooling fix python-ci          # .github/workflows/ci.yml
npx @rtorcato/repo-tooling fix codeql             # .github/workflows/codeql.yml
npx @rtorcato/repo-tooling fix python-gitlab-ci   # .gitlab-ci.yml
```

| Job | What it does |
|---|---|
| `lint` | `ruff check --output-format=github` + `ruff format --check` |
| `typecheck` | installs the project, then `mypy .` |
| `test` | `pytest`, matrixed over the supported interpreters |

A uv-managed repo (a `uv.lock`, `[tool.uv]` or `[dependency-groups]`) gets `astral-sh/setup-uv`, `uv sync --locked` and `uv run <tool>` in every job, so CI runs the versions the lockfile pins. Any other repo keeps the pip flow: the typecheck job installs the project (`pip install -e .`) before running mypy, because against bare source mypy reports every third-party import as missing. When the repo has a `requirements.txt`, `fix python-ci` and `fix python-gitlab-ci` run `pip install -r requirements.txt` first, before the project and the tools, so the typecheck and pytest jobs don't fail with `ImportError` on the first third-party import. A repo without one, and a uv repo, gets the same CI as before.

The test matrix is derived from `requires-python` in `pyproject.toml`: **two points, the declared floor and the newest release**, not every minor in between. Breaks show up at the ends of the range (a builtin removed in 3.10, a deprecation added in 3.13); the middle costs runner minutes to re-prove them absent. A repo declaring `requires-python = ">=3.13"` gets a single-entry matrix rather than a version that doesn't exist yet.

CodeQL uses `language: python`, and Dependabot uses `package-ecosystem: uv` for a uv repo and `pip` otherwise — both come from the language registry, so the shared `fix codeql` / `fix dependabot` targets do the right thing on a Python repo.

### GitLab

`.gitlab-ci.yml` runs `ruff` and `pytest` in the official `python:` image (uv's own `ghcr.io/astral-sh/uv` image for a uv repo), pinned to the newest interpreter the repo supports. No matrix: GitLab's `parallel:matrix` needs a per-job image override, and a mirrored repo is a secondary pipeline — the version sweep lives on the GitHub side.

## What isn't covered yet

- **README badges.** The check runs, but `fix badges` derives every URL from a package.json `name` + `repository`, which a Python repo hasn't got. `doctor` reports; you add them by hand.
- **Release automation.** No PyPI publish workflow yet — unlike the Swift module, which checks for a tag-triggered release.
