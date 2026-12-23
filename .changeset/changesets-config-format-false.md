---
"@rtorcato/repo-tooling": patch
---

The shipped `.changeset/config.json` now sets `"format": false`, so `changeset version` no longer runs Biome on `CHANGELOG.md` and fails (#1207). A config you already have is not rewritten: add `"format": false` to it yourself.
