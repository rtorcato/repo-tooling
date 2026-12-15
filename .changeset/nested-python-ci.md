---
'@rtorcato/repo-tooling': patch
---

`fix python-ci --directory <dir>` for a Python package below the repo root now writes `.github/workflows/python-<dir>.yml` at the root, with `working-directory` set, instead of a nested workflow GitHub ignores. `doctor --directory <dir>` judges CI at the root too, so the drift clears (#1114).
