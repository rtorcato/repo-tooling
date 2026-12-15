---
'@rtorcato/repo-tooling': minor
---

`buildCode` from `@rtorcato/repo-tooling/esbuild` sets `outbase` to `src` when every entry point is inside it, so a package with one subpath entry builds `src/foo/index.ts` to `dist/foo/index.js`, not `dist/index.js` (#1094). Output paths change only for builds whose entry points all sit in the same folder below `src/`; pass `{ outbase: 'src/foo' }` to keep the old layout. The `options` argument, already in the types, now takes effect.
