---
'@rtorcato/repo-tooling': patch
---

`fix ci-permissions` now refuses to make `ci.yml` read-only when the workflow-level `env:` passes the token (`GH_TOKEN: ${{ github.token }}`), since any job may be writing with it (#1133).
