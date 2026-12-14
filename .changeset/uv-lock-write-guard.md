---
'@rtorcato/repo-tooling': patch
---

`setup` (Python presets) and `fix uv-lock` now refuse to run `uv lock` when `uv.lock` is a symlink that resolves outside the repository, instead of letting `uv` write through it.
