---
'@rtorcato/repo-tooling': patch
---

The generated `codeql.yml` now skips on a private repo, where the results upload is rejected without code scanning, and runs once the repo is public. A private repo that has code scanning opts back in by setting the `CODEQL_ENABLED` repository variable to `true`.
