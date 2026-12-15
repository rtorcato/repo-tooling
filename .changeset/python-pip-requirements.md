---
'@rtorcato/repo-tooling': patch
---

`fix python-ci` and `fix python-gitlab-ci` on a pip repo that has a `requirements.txt` now install it (`pip install -r requirements.txt`) before the project and the tools, so the typecheck and pytest jobs no longer die with `ImportError` on the first third-party import. Repos without a requirements file, and uv repos, get the same CI as before (#1134).
