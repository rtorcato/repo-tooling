---
"@rtorcato/repo-tooling": patch
---

`doctor` now flags a Go `ci.yml` that pins only Go releases older than the `go.mod` floor (`Go CI` drift), and `fix go-ci` regenerates it. Workflows using `go-version-file` or an expression are left alone (#1146).
