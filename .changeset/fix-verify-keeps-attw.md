---
'@rtorcato/repo-tooling': patch
---

`fix verify` keeps `attw` in the `verify` script when the package has an `attw` script, and builds first so there is a `dist/` to check (#1220).
