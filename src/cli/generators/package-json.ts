import chalk from 'chalk'
import {
	type PackageManager,
	packageManagerCommands,
	packageManagerOf,
} from '../../base/package-manager.js'
import fs from '../../base/safe-fs.js'
import path from 'node:path'
import packageJson from '../../../package.json' with { type: 'json' }
import { CHANGESETS_CLI_RANGE, compareVersion, rangeFloor } from '../../languages/js/checks.js'
import type { ProjectConfig } from '../commands/setup.js'
import { SEMANTIC_RELEASE_DEPS } from './build.js'
import { COMMITLINT_DEPS } from './git.js'
import { packageManagerPinVersion } from './misc.js'
import { getToolRange } from '../utils/version.js'
import { VITE_PLUS_NODE } from './vite-plus.js'

/**
 * The floor commitizen 6 declares, the highest of the tools setup pins (jsdom 31
 * and Vite 8 sit below it). An app's `engines.node` mustn't promise less (#1125).
 */
const TOOLING_NODE = '^22.23.5 || ^24.22.3 || >=26.13.1'

export async function generatePackageJson(config: ProjectConfig, targetDir: string) {
	const packageJsonPath = path.join(targetDir, 'package.json')

	let existingPackageJson = {}
	if (await fs.pathExists(packageJsonPath)) {
		existingPackageJson = await fs.readJson(packageJsonPath)
	}

	const pmName = packageManagerOf(config)
	// Only for a check app that is already there: `setup` writes just `.` to a
	// library's `exports`, so it cannot create one, and a filter that matches no
	// package exits 0 having checked nothing (#1214).
	const includeTreeshake =
		Boolean(config.treeshakeCheck && config.projectType === 'library') &&
		(await fs.pathExists(path.join(targetDir, 'apps', 'treeshake-check', 'check.mjs')))

	// A library's `engines` is a promise to its consumers, who install none of
	// these devDependencies, and Yarn 1 refuses to install outside the range.
	const devDependencies = getDependencies(config)
	const needsToolingNode =
		config.projectType !== 'library' &&
		['commitizen', 'jsdom', 'vite', 'vite-plus'].some((name) => name in devDependencies)
	const nodeRange = needsToolingNode ? TOOLING_NODE : config.vitePlus && VITE_PLUS_NODE

	// The project's own Vite range wins over ours, and plugin-react 6 peers on Vite
	// 8 alone, so `npm install` would fail beside an older one. 5 takes 4.2 to 8.
	const ownVite: string | undefined =
		(existingPackageJson as any)?.devDependencies?.vite ??
		(existingPackageJson as any)?.dependencies?.vite
	const ownViteMajor = Number(/^[\s^~>=v]*(\d+)/.exec(ownVite ?? '')?.[1])
	if (devDependencies['@vitejs/plugin-react'] && ownVite && !(ownViteMajor >= 8)) {
		devDependencies['@vitejs/plugin-react'] = '^5.0.0'
	}

	const generatedScripts = getScripts(config, { includeTreeshake })
	const existingScripts: Record<string, string> = (existingPackageJson as any)?.scripts ?? {}

	const packageJson: any = {
		name: config.projectName,
		version: '0.1.0',
		description: '',
		type: 'module',
		// The single source of truth for pnpm/action-setup, which is why the
		// generated workflows carry no `version:` input (#364). `oven-sh/setup-bun`
		// reads the same field for Bun (#1181).
		packageManager: `${pmName}@${packageManagerPinVersion(pmName)}`,
		// An app with no release tool isn't published; without this, doctor reads
		// the missing semantic-release config as drift on a fresh scaffold (#821).
		...(config.projectType !== 'library' &&
			!config.semanticRelease &&
			!config.changesets &&
			!config.releasePlease && { private: true }),
		// Vite+ refuses a Node outside its own range, so the repo declares it (#897).
		// Left unset otherwise, for generateMiscBaseline to fill in.
		...(nodeRange && { engines: { node: nodeRange } }),
		...existingPackageJson,
		scripts: resolveScripts(config, generatedScripts, existingScripts),
		dependencies: {
			...getRuntimeDependencies(config),
			...(existingPackageJson as any)?.dependencies,
		},
		devDependencies: {
			'@rtorcato/repo-tooling': await getToolRange(),
			...devDependencies,
			...(existingPackageJson as any)?.devDependencies,
		},
	}

	// The existing file wins the spread above, but a pnpm pin left in it would put
	// a pnpm command back into a repo that asked for Bun (#1181).
	if (pmName === 'bun' && String(packageJson.packageManager).startsWith('pnpm')) {
		packageJson.packageManager = `bun@${packageManagerPinVersion('bun')}`
	}

	// Add additional package.json fields based on project type.
	// Exports must match tsup's output for a "type": "module" package with
	// format: ['cjs','esm']: ESM → index.js, CJS → index.cjs, types →
	// index.d.ts (ESM) / index.d.cts (CJS).
	if (config.projectType === 'library') {
		warnDroppedSubpaths((existingPackageJson as any)?.exports)
		packageJson.main = './dist/index.cjs'
		packageJson.module = './dist/index.js'
		packageJson.types = './dist/index.d.ts'
		packageJson.exports = {
			'.': {
				types: {
					import: './dist/index.d.ts',
					require: './dist/index.d.cts',
				},
				import: './dist/index.js',
				require: './dist/index.cjs',
			},
		}
		packageJson.files = ['dist']
		packageJson.publishConfig = {
			access: 'public',
		}
	}

	// Commitizen adapter path — makes `pnpm commit` launch the conventional
	// changelog prompt. Merged so an existing `config` block is preserved.
	if (config.commitLint) {
		packageJson.config = {
			...(packageJson.config ?? {}),
			commitizen: { path: './node_modules/cz-conventional-changelog' },
		}
	}

	// Build-script approvals (esbuild etc.) are NOT written here: pnpm 11 ignores
	// package.json's `pnpm` field and reads them from pnpm-workspace.yaml instead
	// (see ensureBuildApprovals in build.ts).

	await fs.writeJson(packageJsonPath, packageJson, { spaces: 2 })
}

/**
 * The library contract above has `.` only, so any subpath the package already
 * exported goes with it, and the next publish removes a public entry point
 * (#1221). They are not carried over: the bundler config setup writes builds
 * `src/index.ts` alone, so they could name files nothing emits (#570).
 */
function warnDroppedSubpaths(exports: unknown) {
	const dropped = Object.keys(exports ?? {}).filter((key) => key.startsWith('./'))
	if (dropped.length === 0) return
	console.warn(
		chalk.yellow(
			`⚠️  Removed from "exports": ${dropped.map((key) => `"${key}"`).join(', ')} — setup writes only ".". Publishing now would drop them: add them back, and add their source files to your build's entry points.`
		)
	)
}

/**
 * Merge the generated scripts with what the package.json already had. Existing
 * values win — that merge-don't-clobber policy is what makes re-running `setup`
 * on a live repo safe.
 *
 * `build` on a library is the one exception. The library branch of
 * generatePackageJson overwrites the whole publish contract
 * (main/module/types/exports) unconditionally, and that contract names files
 * only the preset's bundler emits: a preserved `build: tsc` produces
 * dist/index.js + dist/index.d.ts and never the ./dist/index.cjs that `main`
 * and every `require` condition point at, so `pnpm build && npm publish` ships
 * a package whose CJS entry points 404 (#570). Owning the contract means owning
 * its producer; the replacement is announced rather than silent.
 */
function resolveScripts(
	config: ProjectConfig,
	generated: Record<string, string>,
	existing: Record<string, string>
): Record<string, string> {
	const scripts = { ...generated, ...existing }

	if (config.projectType !== 'library' || !generated.build) return scripts

	if (existing.build && existing.build !== generated.build) {
		console.warn(
			chalk.yellow(
				`⚠️  Replaced "build": "${existing.build}" with "${generated.build}" — the library exports map names files only ${config.bundler} emits.`
			)
		)
	}
	scripts.build = generated.build
	return scripts
}

interface GetScriptsOptions {
	includeTreeshake?: boolean
}

/**
 * The framework a react-app / nextjs-app scaffold is built on. Without it the
 * starter source (and the vite react plugin) can't even typecheck (#821).
 */
function getRuntimeDependencies(config: ProjectConfig): Record<string, string> {
	if (config.projectType === 'nextjs-app')
		return { next: '^16.0.0', react: '^19.0.0', 'react-dom': '^19.0.0' }
	if (config.projectType === 'react-app') return { react: '^19.0.0', 'react-dom': '^19.0.0' }
	return {}
}

function getScripts(config: ProjectConfig, opts: GetScriptsOptions = {}): Record<string, string> {
	const scripts: Record<string, string> = {}

	if (config.vitePlus) return getVitePlusScripts(config, opts)

	// TypeScript scripts
	if (config.typescript.enabled) {
		scripts['typecheck'] = 'tsc --noEmit'
	}

	// Linting scripts
	if (config.linting.tool === 'biome' || config.linting.tool === 'both') {
		scripts['lint'] = 'biome lint .'
		scripts['format'] = 'biome format .'
		scripts['check'] = 'biome check .'
		scripts['check:fix'] = 'biome check --fix .'
	} else if (config.linting.tool === 'eslint') {
		scripts['lint'] = 'eslint .'
		scripts['lint:fix'] = 'eslint . --fix'
		scripts['format'] = 'prettier --write .'
	}

	// Testing scripts
	if (config.testing.framework === 'vitest') {
		scripts['test'] = 'vitest'
		scripts['test:watch'] = 'vitest --watch'
		scripts['test:ui'] = 'vitest --ui'
		scripts['coverage'] = 'vitest run --coverage'
	} else if (config.testing.framework === 'jest') {
		scripts['test'] = 'jest'
		scripts['test:watch'] = 'jest --watch'
		scripts['coverage'] = 'jest --coverage'
	} else if (config.testing.framework === 'playwright') {
		scripts['test:e2e'] = 'playwright test'
		scripts['test:e2e:ui'] = 'playwright test --ui'
	} else if (config.testing.framework === 'cypress') {
		scripts['test:e2e'] = 'cypress run'
		scripts['test:e2e:ui'] = 'cypress open'
	}

	// Build scripts
	if (config.bundler === 'tsup') {
		scripts['build'] = 'tsup'
		scripts['build:watch'] = 'tsup --watch'
	} else if (config.bundler === 'esbuild') {
		scripts['build'] = 'node build.mjs'
	} else if (config.bundler === 'rollup') {
		scripts['build'] = 'rollup -c'
		scripts['build:watch'] = 'rollup -c --watch'
	} else if (config.bundler === 'rolldown') {
		scripts['build'] = 'rolldown -c'
		scripts['build:watch'] = 'rolldown -c --watch'
	} else if (config.bundler === 'vite') {
		scripts['build'] = 'vite build'
		scripts['dev'] = 'vite'
		scripts['preview'] = 'vite preview'
	}

	// Commitizen assistant — `pnpm commit` guides a conventional commit that
	// then passes the commitlint enforcement layer.
	if (config.commitLint) {
		scripts['commit'] = 'cz'
	}

	// knip is part of the universal baseline (knip.json is always generated).
	scripts['knip'] = 'knip'

	// publint validates the published package (exports, types, main) against dist.
	if (config.publint) {
		scripts['publint'] = 'publint --strict'
	}

	// are-the-types-wrong validates that a consumer's `import` actually resolves
	// the shipped `.d.ts`. Only meaningful for publishable libraries. The default
	// profile fits the dual (cjs+esm) exports the library scaffold emits.
	if (config.projectType === 'library') {
		scripts['attw'] = 'attw --pack'
		// The budget scaffolded alongside it (generateConfigs) is inert without a
		// way to run it — a size budget nothing runs implies an enforcement that
		// isn't there (#382).
		Object.assign(scripts, SIZE_LIMIT_SCRIPTS)
	}

	// Git hooks
	if (config.gitHooks) {
		scripts['prepare'] = 'husky'
	}

	// Semantic release
	if (config.semanticRelease) {
		scripts['release'] = 'semantic-release'
	}

	if (opts.includeTreeshake) {
		const pm = packageManagerCommands(packageManagerOf(config))
		scripts['pretreeshake'] = scripts['build'] ? pm.script('build') : 'echo "no build step"'
		scripts['treeshake'] = pm.filter('*treeshake-check', 'check')
	}

	const verify = composeVerifyScript(config, opts)
	if (verify) {
		scripts['verify'] = verify
	}

	return scripts
}

/**
 * The scripts of a Vite+ repo (#897). `vp check` already type-checks (the
 * `lint.options.typeCheck` key of vite.config.ts), so there is no `typecheck`
 * script, and `vp test` takes the place of the vitest scripts. A library builds
 * with `vp pack` (tsdown); `vp build` is the app builder and fails on a library
 * for want of an index.html.
 */
function getVitePlusScripts(
	config: ProjectConfig,
	opts: GetScriptsOptions
): Record<string, string> {
	const scripts: Record<string, string> = {
		check: 'vp check',
		'check:fix': 'vp check --fix',
		test: 'vp test',
	}
	if (config.projectType === 'library') {
		scripts['build'] = 'vp pack'
		scripts['build:watch'] = 'vp pack --watch'
	} else {
		scripts['build'] = 'vp build'
		scripts['dev'] = 'vp dev'
		scripts['preview'] = 'vp preview'
	}
	if (config.commitLint) scripts['commit'] = 'cz'
	scripts['knip'] = 'knip'
	if (config.publint) scripts['publint'] = 'publint --strict'
	if (config.projectType === 'library') {
		scripts['attw'] = 'attw --pack'
		Object.assign(scripts, SIZE_LIMIT_SCRIPTS)
	}
	// `vp config` installs the hooks (.vite-hooks/), as `husky` does for .husky/.
	if (config.gitHooks) scripts['prepare'] = 'vp config'
	if (config.semanticRelease) scripts['release'] = 'semantic-release'
	const verify = composeVerifyScript(config, opts)
	if (verify) scripts['verify'] = verify
	return scripts
}

/**
 * Add any of `scripts` the package.json doesn't already define, leaving every
 * existing value alone. Returns true when something was written.
 *
 * A `fix` target that scaffolds a tool's config but no way to run it leaves the
 * repo half-wired: the generated CI called `pnpm check`, and `fix verify`
 * refused to compose a chain, both because no target ever created that script
 * (#364).
 */
/**
 * The one definition of the `size-limit` script, shared by `getScripts()` (setup)
 * and the `size-limit` fixer, so the two paths can't drift (#382 — the divergence
 * behind #371 and #377).
 */
export const SIZE_LIMIT_SCRIPTS: Record<string, string> = { size: 'size-limit' }

/** Shared by the same two paths, for the same reason. */
export const SIZE_LIMIT_VERSION = '^14.1.0'

/**
 * size-limit ships no measurer of its own; with only the CLI installed the first
 * run stops at "Install Size Limit preset depends on type of the project" (#874).
 * The library scaffold is what every sibling repo pairs it with.
 */
export const SIZE_LIMIT_PRESET = '@size-limit/preset-small-lib'

export async function ensureScripts(
	targetDir: string,
	scripts: Record<string, string>
): Promise<boolean> {
	const pkgPath = path.join(targetDir, 'package.json')
	if (!(await fs.pathExists(pkgPath))) return false

	const pkg = (await fs.readJson(pkgPath)) as Record<string, unknown>
	const existing = { ...((pkg.scripts as Record<string, string> | undefined) ?? {}) }
	let added = false
	for (const [name, command] of Object.entries(scripts)) {
		if (!existing[name]) {
			existing[name] = command
			added = true
		}
	}
	if (!added) return false

	pkg.scripts = existing
	await fs.writeJson(pkgPath, pkg, { spaces: 2 })
	return true
}

export function composeVerifyScript(
	config: ProjectConfig,
	opts: { includeTreeshake?: boolean } = {}
): string | null {
	const pm = packageManagerCommands(packageManagerOf(config))
	const cmds: string[] = []
	if (config.vitePlus) {
		// `vp test run` is a single pass; bare `vp test` watches in a terminal.
		cmds.push(pm.script('check'), pm.exec('vp test run'))
		if (config.projectType === 'library' || config.publint) cmds.push(pm.script('build'))
		if (config.publint) cmds.push(pm.script('publint'))
		if (config.projectType === 'library') cmds.push(pm.script('attw'))
		return cmds.join(' && ')
	}
	if (config.typescript.enabled) cmds.push(pm.script('typecheck'))
	if (config.linting.tool === 'biome' || config.linting.tool === 'both') {
		cmds.push(pm.script('check'))
	} else if (config.linting.tool === 'eslint') {
		cmds.push(pm.script('lint'))
	}
	if (config.testing.framework === 'vitest') {
		cmds.push(pm.exec('vitest run'))
	} else if (config.testing.framework === 'jest') {
		cmds.push(pm.script('test --ci'))
	} else if (config.testing.framework === 'playwright' || config.testing.framework === 'cypress') {
		cmds.push(pm.script('test:e2e'))
	}
	if (opts.includeTreeshake) cmds.push(pm.script('treeshake'))
	// publint and attw lint the packed tarball, which has no dist/ until a build
	// runs, so a fresh clone's `pnpm verify` failed on every advertised path (#821).
	const packs = config.publint || config.projectType === 'library'
	if (packs && config.bundler !== 'none') cmds.push(pm.script('build'))
	if (config.publint) cmds.push(pm.script('publint'))
	// attw is a publish-safety rider, not a core check — it never justifies a
	// verify chain on its own, so append it only once we've decided to emit one.
	if (cmds.length < 2) return null
	if (config.projectType === 'library') cmds.push(pm.script('attw'))
	return cmds.join(' && ')
}

/**
 * Derive the verify chain from a real package.json's scripts + deps.
 * Used by `fix verify`, where we shouldn't assume tools beyond what the
 * project actually has.
 */
export function composeVerifyScriptFromPkg(
	pkg: Record<string, unknown>,
	opts: { includeTreeshake?: boolean; packageManager?: PackageManager } = {}
): string | null {
	const pm = packageManagerCommands(opts.packageManager ?? 'pnpm')
	const scripts = (pkg.scripts as Record<string, string> | undefined) ?? {}
	const deps = {
		...((pkg.dependencies as Record<string, string> | undefined) ?? {}),
		...((pkg.devDependencies as Record<string, string> | undefined) ?? {}),
	}
	const cmds: string[] = []
	// Vite+ type-checks inside `vp check`, and `vp test run` is its single-pass test (#897).
	if (deps['vite-plus']) {
		if (scripts.check) cmds.push(pm.script('check'))
		cmds.push(pm.exec('vp test run'))
		const publint = deps.publint || scripts.publint
		if (scripts.build && (publint || scripts.attw)) cmds.push(pm.script('build'))
		if (scripts.build && publint) cmds.push(pm.script('publint'))
		if (cmds.length < 2) return null
		if (scripts.attw) cmds.push(pm.script('attw'))
		return cmds.join(' && ')
	}
	if (scripts.typecheck || deps.typescript) cmds.push(pm.script('typecheck'))
	if (scripts.check) cmds.push(pm.script('check'))
	else if (scripts.lint && !scripts.check) cmds.push(pm.script('lint'))
	if (deps.vitest) cmds.push(pm.exec('vitest run'))
	else if (deps.jest) cmds.push(pm.script('test --ci'))
	else if (deps['@playwright/test'] || deps.cypress) cmds.push(pm.script('test:e2e'))
	// A repo can run tests without any runner we recognise — `node --test`, for
	// one. Its `test` script is still the thing verify should call (#364).
	else if (scripts.test) cmds.push(pm.script('test'))
	if (opts.includeTreeshake) cmds.push(pm.script('treeshake'))
	const publint = deps.publint || scripts.publint
	// publint and attw both lint the packed tarball, which needs dist/ (#821)
	if (scripts.build && (publint || scripts.attw)) cmds.push(pm.script('build'))
	if (publint) cmds.push(pm.script('publint'))
	// As in composeVerifyScript: attw never justifies a chain on its own (#1220).
	if (cmds.length < 2) return null
	if (scripts.attw) cmds.push(pm.script('attw'))
	return cmds.join(' && ')
}

/**
 * What the `reset.d.ts` a TypeScript scaffold copies imports. It's only an
 * optional peer of repo-tooling, so left out, `knip` fails on an unlisted
 * dependency and the import resolves to nothing (#1198).
 */
const TS_RESET_DEPS = { '@total-typescript/ts-reset': '^0.6.0' }

function getDependencies(config: ProjectConfig): Record<string, string> {
	// knip is part of the universal baseline (knip.json + `knip` script).
	const deps: Record<string, string> = { knip: '^6.0.0' }

	// Vite+ brings Oxlint, Oxfmt, Vitest, tsdown and Vite with it, and its
	// version lives in the pnpm-workspace.yaml catalog (#897). TypeScript stays
	// ours so the tsconfig preset and the Vite+ type check agree on a version.
	if (config.vitePlus) return getVitePlusDependencies(config)

	// TypeScript
	if (config.typescript.enabled) {
		deps['typescript'] = '^5.9.3'
		deps['@types/node'] = '^26.0.1'
		Object.assign(deps, TS_RESET_DEPS)
	}

	// Linting tools
	if (config.linting.tool === 'biome' || config.linting.tool === 'both') {
		deps['@biomejs/biome'] = '^2.5.1'
	}
	if (config.linting.tool === 'eslint' || config.linting.tool === 'both') {
		deps['eslint'] = '^9.0.0'
		deps['prettier'] = '^3.0.0'
		// Everything tooling/eslint/base.mjs imports. All optional peers of
		// repo-tooling, so pnpm skips them and `eslint .` dies on the config
		// import — the scaffold shipped a lint script that could never run.
		deps['@eslint/js'] = '^9.0.0'
		deps['@typescript-eslint/eslint-plugin'] = '^8.0.0'
		deps['typescript-eslint'] = '^8.0.0'
		deps['eslint-plugin-import'] = '^2.0.0'
		deps['eslint-plugin-jest'] = '^29.0.0'
	}
	// The shipped prettier preset lists this in `plugins`, and the nextjs eslint
	// preset imports the Next plugin. Both are only *optional* peers of
	// repo-tooling, so pnpm skips them and the scaffold's first format/lint dies
	// with ERR_MODULE_NOT_FOUND.
	if (config.formatting.tool === 'prettier') {
		deps['@ianvs/prettier-plugin-sort-imports'] = '^4.7.0'
	}
	if (config.linting.eslintConfig === 'nextjs') {
		deps['@next/eslint-plugin-next'] = '^16.2.11'
	}

	// Testing frameworks
	if (config.testing.framework === 'vitest') {
		deps['vitest'] = '^4.1.9'
		// Coverage provider so `pnpm coverage` (which CI runs) works.
		deps['@vitest/coverage-v8'] = '^4.1.9'
		if (config.testing.environment === 'browser' || config.testing.environment === 'both') {
			deps['@vitest/ui'] = '^4.1.9'
			deps['jsdom'] = '^31.0.0'
		}
	} else if (config.testing.framework === 'jest') {
		deps['jest'] = '^29.0.0'
		if (config.typescript.enabled) {
			deps['ts-jest'] = '^29.0.0'
		}
	} else if (config.testing.framework === 'playwright') {
		deps['@playwright/test'] = '^1.60.0'
	} else if (config.testing.framework === 'cypress') {
		deps['cypress'] = '^13.0.0'
	}

	// Build tools
	if (config.bundler === 'tsup') {
		deps['tsup'] = '^8.0.0'
	} else if (config.bundler === 'esbuild') {
		deps['esbuild'] = '^0.25.0'
		// The generated build.mjs imports this directly. It's only an *optional*
		// peer of repo-tooling, so pnpm won't pull it in — without it here every
		// esbuild scaffold fails its first `pnpm build` with ERR_MODULE_NOT_FOUND.
		deps['esbuild-node-externals'] = '^1.18.0'
	} else if (config.bundler === 'rollup') {
		deps['rollup'] = '^4.0.0'
		deps['@rollup/plugin-typescript'] = '^12.0.0'
		deps['tslib'] = '^2.0.0'
	} else if (config.bundler === 'rolldown') {
		// Rolldown transpiles TypeScript natively — no plugin-typescript/tslib.
		deps['rolldown'] = '^1.0.0'
	} else if (config.bundler === 'vite') {
		deps['vite'] = '^8.0.0'
		// generateViteConfig emits `import react from '@vitejs/plugin-react'` for
		// react-app, so the plugin has to be installed or `vite build` can't even
		// load the config. Keep this condition in step with that one.
		if (config.projectType === 'react-app') deps['@vitejs/plugin-react'] = '^6.0.0'
	}

	// Types for the React runtime getRuntimeDependencies adds.
	if (config.projectType === 'react-app' || config.projectType === 'nextjs-app') {
		deps['@types/react'] = '^19.0.0'
		deps['@types/react-dom'] = '^19.0.0'
	}

	// Tailwind CSS v4 — CSS-first, wired via the PostCSS plugin.
	if (config.tailwind) {
		deps['tailwindcss'] = '^4.0.0'
		deps['@tailwindcss/postcss'] = '^4.0.0'
	}

	// Publishing hygiene
	if (config.publint) {
		deps['publint'] = '^0.3.0'
	}

	// Git hooks
	if (config.gitHooks) {
		deps['husky'] = '^9.0.0'
		deps['lint-staged'] = '^16.0.0'
	}

	// are-the-types-wrong — validate published type resolution for libraries.
	// size-limit enforces the bundle-size budget scaffolded next to it; without
	// the dependency the script dies with "command not found" (#382).
	if (config.projectType === 'library') {
		deps['@arethetypeswrong/cli'] = '^0.18.2'
		deps['size-limit'] = SIZE_LIMIT_VERSION
		deps[SIZE_LIMIT_PRESET] = SIZE_LIMIT_VERSION
	}

	// Commit linting (enforcement) + commitizen (assistance)
	if (config.commitLint) {
		Object.assign(deps, COMMITLINT_DEPS)
		deps['commitizen'] = '^6.0.0'
		deps['cz-conventional-changelog'] = '^6.0.0'
	}

	// Semantic release: shared with `fix semantic-release` (#875).
	if (config.semanticRelease) {
		Object.assign(deps, SEMANTIC_RELEASE_DEPS)
	}
	// The release workflow runs `pnpm changeset version` / `publish` (#952).
	if (config.changesets) deps['@changesets/cli'] = CHANGESETS_CLI_RANGE

	return raiseToPeerFloors(deps)
}

function getVitePlusDependencies(config: ProjectConfig): Record<string, string> {
	const deps: Record<string, string> = {
		knip: '^6.0.0',
		'vite-plus': 'catalog:',
		typescript: '^5.9.3',
		'@types/node': '^26.0.1',
	}
	if (config.typescript.enabled) Object.assign(deps, TS_RESET_DEPS)
	if (config.publint) deps['publint'] = '^0.3.0'
	// Hooks come from `vp config` and `vp staged`, so no husky or lint-staged.
	if (config.projectType === 'library') {
		deps['@arethetypeswrong/cli'] = '^0.18.2'
		deps['size-limit'] = SIZE_LIMIT_VERSION
		deps[SIZE_LIMIT_PRESET] = SIZE_LIMIT_VERSION
	}
	if (config.commitLint) {
		Object.assign(deps, COMMITLINT_DEPS)
		deps['commitizen'] = '^6.0.0'
		deps['cz-conventional-changelog'] = '^6.0.0'
	}
	if (config.semanticRelease) Object.assign(deps, SEMANTIC_RELEASE_DEPS)
	if (config.changesets) deps['@changesets/cli'] = CHANGESETS_CLI_RANGE
	return raiseToPeerFloors(deps)
}

/**
 * Lift every scaffolded peer of this package to the floor it declares (#822).
 * Dependabot raises those floors in our package.json while the literals above
 * stay put, and doctor's "Peer versions" check then flags the project that
 * setup has only just written.
 */
function raiseToPeerFloors(deps: Record<string, string>): Record<string, string> {
	const peers: Record<string, string> = packageJson.peerDependencies
	for (const [name, range] of Object.entries(deps)) {
		const floor = peers[name] ? rangeFloor(peers[name]) : null
		const ours = rangeFloor(range)
		if (floor && ours && compareVersion(ours, floor) < 0) deps[name] = `^${floor.join('.')}`
	}
	return deps
}
