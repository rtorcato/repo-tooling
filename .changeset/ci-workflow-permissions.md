---
"@rtorcato/repo-tooling": patch
---

Generated CI workflows (every language) now set a top-level `permissions: contents: read`, so no job inherits a read/write default `GITHUB_TOKEN`. An existing `ci.yml` picks it up when `fix github-actions` regenerates it; `doctor` does not flag its absence.
