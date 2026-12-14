---
'@rtorcato/repo-tooling': patch
---

Python git hooks run their tools through `uv run` in a uv-managed repo, so a fresh `python-library` or `python-cli` scaffold can commit and push without activating `.venv` (#1112).
