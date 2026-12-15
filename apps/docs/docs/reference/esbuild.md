---
title: esbuild
description: esbuild bundler helper functions.
---

:::caution Unsupported
esbuild is outside the [supported stack](../guides/supported-stack.md). It still works through `rules.exceptions`, with no guarantees.
:::

## Usage

```javascript
// build.mjs
import { buildCode, getEntryPoints, getEntrypointFolders } from '@rtorcato/repo-tooling/esbuild'

const folders = await getEntrypointFolders('src')
const entryPoints = (await Promise.all(folders.map(getEntryPoints))).flat()

await buildCode(entryPoints)
```

## API

### `buildCode(entryPoints, options?)`

Runs an esbuild build with opinionated defaults:

| Option | Value |
|---|---|
| `outdir` | `dist` |
| `outbase` | `src`, when every entry point is inside `src/`; otherwise esbuild's own |
| `platform` | `node` |
| `format` | `esm` |
| `target` | `esnext` |
| `bundle` | `true` |
| `splitting` | `true` |
| `sourcemap` | development only |
| `minify` | production only |
| `plugins` | `esbuild-node-externals`, only when `package.json` declares `dependencies`, `peerDependencies` or `optionalDependencies` |

With `outbase` at `src`, `src/foo/index.ts` builds to `dist/foo/index.js`, including when it is the only entry point.

`options` takes any [esbuild build option](https://esbuild.github.io/api/#build), and each one replaces the default of the same name. To drop a leading folder from the output, set `outbase` to it:

```javascript
await buildCode(['src/cli/index.ts'], { outbase: 'src/cli' }) // dist/index.js
```

### `getEntryPoints(dir, fileExtension?, excludeTestFiles?)`

Returns all `.ts` files in `dir`, excluding test files by default.

### `getEntrypointFolders(dir)`

Returns subdirectories of `dir` that contain an `index.ts`.
