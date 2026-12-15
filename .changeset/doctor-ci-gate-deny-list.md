---
'@rtorcato/repo-tooling': patch
---

`doctor` now reports drift for a generated `ci.yml` whose `ci` gate still uses the old deny-list (it fails only on `failure` and `cancelled`, so a job that never ran, reported as `abandoned`, reads as green). `fix github-actions`, and the `swift-ci`, `python-ci`, `perl-ci`, `go-ci`, `kotlin-ci` and `rust-ci` targets, replace just that gate line with the allow-list (only `success` and `skipped` pass) when it is the only finding, so the repo's own jobs and steps stay (#1129).
