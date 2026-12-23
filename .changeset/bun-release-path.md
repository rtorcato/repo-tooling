---
"@rtorcato/repo-tooling": minor
---

Bun repos get their own release workflows (#1184).

- Changesets and semantic-release workflows for a Bun repo install with Bun and publish with the npm CLI, so OIDC trusted publishing and provenance keep working. `bun publish` is never used.
- The Changesets version step refreshes `bun.lock` after the bump.
- Publishing fails if a public package has a `workspace:` or `catalog:` spec in `dependencies`, `peerDependencies` or `optionalDependencies`. `doctor` reports the same thing as `bun publish specs`.
- `fix github-actions`, `doctor` and `fix changesets-migrate` now render the Bun release workflow for a Bun repo.

pnpm repos get the same output as before.
