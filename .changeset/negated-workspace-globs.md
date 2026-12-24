---
'@rtorcato/repo-tooling': patch
---

`doctor` no longer counts a package excluded by a `!` workspace glob as published, so `bun publish specs` agrees with the release guard.
