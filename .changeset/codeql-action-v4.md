---
'@rtorcato/repo-tooling': patch
---

The generated `codeql.yml` now pins CodeQL Action v4.39.7. v3 is deprecated and runs on Node 20. `fix` doesn't bump an existing workflow: move its `init`, `analyze` and `autobuild` pins by hand, or let Dependabot do it.
