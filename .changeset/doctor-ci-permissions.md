---
"@rtorcato/repo-tooling": patch
---

`doctor` now flags a generated `ci.yml` that has no top-level `permissions:` (`CI token permissions`, reported as drift). `fix ci-permissions` adds `permissions: contents: read` in place without regenerating the workflow. A custom job that writes with the inherited token needs its own `permissions:`.
