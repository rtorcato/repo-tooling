---
'@rtorcato/repo-tooling': patch
---

`fix treeshake-check` no longer overwrites files that already exist in `apps/treeshake-check`; it writes only the missing ones and names the ones it kept.
