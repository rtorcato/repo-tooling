// Builds the project in the cwd with the shared Rollup preset, then loads both
// outputs in plain Node and prints what they return. Run by tooling/rollup.test.ts.
//
// `@rollup/plugin-typescript` does not support TypeScript 7, which this repo
// builds with, so `typescript` resolves to the 5.9 that consumer scaffolds get.
import { createRequire, registerHooks } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const typescript = pathToFileURL(require.resolve('typescript5')).href
registerHooks({
	resolve: (specifier, context, nextResolve) =>
		specifier === 'typescript'
			? { url: typescript, shortCircuit: true }
			: nextResolve(specifier, context),
})

const { rollup } = await import('rollup')
const { getConfig } = await import('../../tooling/rollup/rollup.config.mjs')

for (const { output, ...input } of getConfig()) {
	const bundle = await rollup(input)
	await bundle.write(output)
	await bundle.close()
}

const esm = await import(pathToFileURL(resolve('dist/index.mjs')).href)
const cjs = require(resolve('dist/index.cjs'))
console.log(JSON.stringify({ esm: esm.double(2), cjs: cjs.double(2) }))
