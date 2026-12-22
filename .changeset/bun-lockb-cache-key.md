---
'@rtorcato/repo-tooling': patch
---

The Bun `ci.yml` and `docs.yml` now key the dependency cache on `bun.lock` and `bun.lockb`. A repo with only the binary lockfile (Bun < 1.2) got a key that never changed, so its cache was never refreshed.
