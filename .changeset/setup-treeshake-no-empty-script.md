---
'@rtorcato/repo-tooling': patch
---

`setup` with `treeshakeCheck: true` no longer adds a `treeshake` script when there is no `apps/treeshake-check` to run. It wrote the script and ran it in `verify`, where it matched no package and passed without checking anything. `setup` now says the check was not added, and how to add it with `fix treeshake-check`. The dry-run file list no longer promises the three check files.
