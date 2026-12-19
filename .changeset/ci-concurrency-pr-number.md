---
'@rtorcato/repo-tooling': patch
---

The generated CI workflow now groups its concurrency by pull request number instead of `github.ref`. A label change on an already merged PR runs with `github.ref` set to the default branch and used to cancel the push run on `main` (#1109).
