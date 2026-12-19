---
'@rtorcato/repo-tooling': patch
---

`setup --preset go-library` no longer writes `package v2` (or `v3`, …) when the project directory is named like a major version; the package is named `pkgv2` instead.
