---
"@rtorcato/repo-tooling": patch
---

`docs-check` no longer fails open on an unresolvable `--base`/`--head` ref (#1062): it prints a clear error and exits 1 under `--mode enforce` (a warning under `warn`), instead of exiting 0.
