---
'@rtorcato/repo-tooling': patch
---

The Bun install policy now writes a workspace package into `bunfig.toml`'s `minimumReleaseAgeExcludes` only when its whole name is a valid scoped npm name (#1191). Before, only the `@scope/` prefix was checked, so a name with a `"`, a backslash or a newline in it produced a malformed or altered `bunfig.toml`. Such a name is now skipped.
