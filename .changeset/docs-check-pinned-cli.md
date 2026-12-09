---
"@rtorcato/repo-tooling": patch
---

The reusable `docs-check.yml` and `js-ci.yml` now default `cli-version` to a pinned release instead of `latest`, so a caller no longer runs whatever was last published under the scope (#1064). Pass `cli-version` to override.
