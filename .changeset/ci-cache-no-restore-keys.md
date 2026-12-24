---
"@rtorcato/repo-tooling": patch
---

The generated JS `ci.yml` and the reusable `js-ci.yml` no longer restore `node_modules` through `restore-keys`, and use a new cache key. Installing over another lockfile's `node_modules` could skip a new pnpm patch (#1235). A lockfile change now installs from an empty cache.
