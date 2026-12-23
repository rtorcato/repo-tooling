---
"@rtorcato/repo-tooling": patch
---

The generated Bun release workflows set `no-cache: true` on every `setup-bun` step, so a job that holds release credentials never restores the Bun binary from the Actions cache (#1211). pnpm workflows are unchanged.
