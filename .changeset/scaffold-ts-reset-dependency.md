---
'@rtorcato/repo-tooling': patch
---

`setup` now lists `@total-typescript/ts-reset` in the devDependencies of a TypeScript project. The `reset.d.ts` it copies imports that package, so a fresh scaffold failed `knip` with an unlisted dependency. An existing repo can add it by hand: `pnpm add -D @total-typescript/ts-reset`.
