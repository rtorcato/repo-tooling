---
'@rtorcato/repo-tooling': patch
---

`copy <preset>` no longer replaces an existing file whose content differs from the preset: it stops, names the file and exits 1, and `--force` overwrites it. `setup --preset rust-library` keeps an existing `deny.toml` and says so. `fix` still re-copies a drifted file (#1153).
