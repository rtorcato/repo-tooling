---
'@rtorcato/repo-tooling': patch
---

Running a Python preset over an existing `pyproject.toml` now writes CI that can run: missing dev tools (ruff, mypy, pytest) are added to the `dev` dependency group, and a repo with no tests gets a placeholder. A requirements-file or Poetry repo keeps the pip flow (#1113).
