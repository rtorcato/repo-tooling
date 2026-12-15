---
'@rtorcato/repo-tooling': patch
---

`setup --preset python-library` / `python-cli` now refuses a package name that scaffolds a broken project: a Python keyword (`class`), a standard-library module (`logging`) or a tool the scaffold installs (`pytest`). The wizard rejects it at the prompt too. `setup --dry-run` no longer creates the target directory (#1115).
