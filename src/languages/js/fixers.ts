import path from 'node:path'
import chalk from 'chalk'
import fs from '../../base/safe-fs.js'
import { buildBadgeBlock, parseRepository, upsertBadges } from '../../cli/generators/badges.js'
import {
	generateReleasePleaseConfig,
	generateRolldownConfig,
	generateRollupConfig,
	generateSemanticReleaseConfig,
} from '../../cli/generators/build.js'
import {
	generateHuskyConfig,
	generatePrePushHook,
	generateViteHooks,
} from '../../cli/generators/git.js'
import {
	CI_WORKFLOW,
	generateGitHubActions,
	RELEASE_WORKFLOW,
	releaseEnvironmentOf,
} from '../../cli/generators/github-actions.js'
import { generateGitLabCI } from '../../cli/generators/gitlab-ci.js'
import { GH_WORKFLOWS, generateGhWorkflow } from '../../cli/generators/github-workflows.js'
import {
	BIOME_CONFIG,
	generateBiomeConfig,
	generateESLintConfig,
	generatePrettierConfig,
} from '../../cli/generators/linting.js'
import {
	alignNodeVersion,
	ensureEnginesNode,
	ensurePackageManager,
	generateKnipConfig,
	generateNvmrc,
	generateSizeLimitConfig,
	generateVscodeExtensions,
	pnpmSetupNeedsVersion,
} from '../../cli/generators/misc.js'
import { hasBin, hasCommitlint, nodeFloorOf, renderReleaseWorkflow, scriptsOf } from './ci.js'
import { CHANGESETS_MIGRATE_FIXER } from './changesets-migrate.js'
import { NPM_OIDC_CHECK, NPM_TRUST_FIXER } from './npm-trust.js'
import { detectPackageManager, packageManagerCommands } from '../../base/package-manager.js'
import { allDeps, presetExtendedBy } from './checks.js'
import {
	SIZE_LIMIT_PRESET,
	SIZE_LIMIT_SCRIPTS,
	SIZE_LIMIT_VERSION,
	composeVerifyScriptFromPkg,
	ensureScripts,
} from '../../cli/generators/package-json.js'

/** Kept in step with the biome branch of getScripts() in package-json.ts. */
const BIOME_SCRIPTS: Record<string, string> = {
	lint: 'biome lint .',
	format: 'biome format .',
	check: 'biome check .',
	'check:fix': 'biome check --fix .',
}

/** Kept in step with the eslint branch of getScripts() in package-json.ts. */
const ESLINT_SCRIPTS: Record<string, string> = {
	lint: 'eslint .',
	'lint:fix': 'eslint . --fix',
}

/** Kept in step with the eslint branch of getScripts() in package-json.ts. */
const PRETTIER_SCRIPTS: Record<string, string> = {
	format: 'prettier --write .',
}

/** Kept in step with the knip line of getScripts() in package-json.ts. */
const KNIP_SCRIPTS: Record<string, string> = {
	knip: 'knip',
}

/**
 * Add `size-limit` and a preset to devDependencies unless the repo already has
 * them (either dependency list; any `@size-limit/preset-*` counts as a preset).
 * Returns true when package.json was written.
 */
async function ensureSizeLimitDependency(targetDir: string): Promise<boolean> {
	const pkgPath = path.join(targetDir, 'package.json')
	if (!(await fs.pathExists(pkgPath))) return false

	const pkg = (await fs.readJson(pkgPath)) as Record<string, unknown>
	const deps = (pkg.dependencies as Record<string, string> | undefined) ?? {}
	const devDeps = { ...((pkg.devDependencies as Record<string, string> | undefined) ?? {}) }
	const names = [...Object.keys(deps), ...Object.keys(devDeps)]
	const missing = [
		...(names.includes('size-limit') ? [] : ['size-limit']),
		...(names.some((n) => n.startsWith('@size-limit/preset-')) ? [] : [SIZE_LIMIT_PRESET]),
	]
	if (missing.length === 0) return false

	for (const name of missing) devDeps[name] = SIZE_LIMIT_VERSION
	pkg.devDependencies = devDeps
	await fs.writeJson(pkgPath, pkg, { spaces: 2 })
	return true
}

/** Kept in step with the typescript branch of getScripts() in package-json.ts. */
const TSCONFIG_SCRIPTS: Record<string, string> = {
	typecheck: 'tsc --noEmit',
}

// getScripts() also emits `test:ui`, but only the browser/both environments
// install @vitest/ui, so a fixed-up repo would get a script it can't run.
/** Kept in step with the vitest branch of getScripts() in package-json.ts. */
const VITEST_SCRIPTS: Record<string, string> = {
	test: 'vitest',
	'test:watch': 'vitest --watch',
	coverage: 'vitest run --coverage',
}
import {
	ensureBunInstallPolicy,
	ensureTrustedDependencies,
} from '../../cli/generators/bun-install-policy.js'
import {
	WORKSPACE_FILE,
	dependsOnEsbuild,
	ensurePnpmSettings,
	familyGlob,
} from '../../cli/generators/pnpm-workspace.js'
import { generatePostcss } from '../../cli/generators/postcss.js'
import { generateCypressConfig, generateVitestConfig } from '../../cli/generators/testing.js'
import { generateTreeshakeCheck, inferSubpathsFromExports } from '../../cli/generators/treeshake.js'
import { generateTSConfig } from '../../cli/generators/tsconfig.js'
import { generateTailwind } from '../../cli/generators/tailwind.js'
import { generateTurborepo } from '../../cli/generators/turborepo.js'
import { getToolRange } from '../../cli/utils/version.js'
import { generateNx } from '../../cli/generators/nx.js'
import { generateBun } from '../../cli/generators/bun.js'
import { generateTypedocConfig, generateTypedocWorkflow } from '../../cli/generators/typedoc.js'
import { copyPreset } from '../../cli/utils/copy-preset.js'
import { identifiablePresetHashes } from '../../cli/utils/copied-assets.js'
import { LOCKFILE_NAME, writeLockfile } from '../../cli/utils/lockfile.js'
import type { ProjectConfig } from '../../cli/commands/setup.js'

// The fixer contract moved to src/base/fixers.ts when Swift became the second
// module (#286) — import it from there.
import { fixDenyListGate } from '../../base/ci-gate-fix.js'
import { FixerAbort, type Fixer, type Pkg } from '../../base/fixers.js'
import { onlyChangesetsReleaseDrift, onlyReleaseConcurrencyDrift } from '../../base/checks.js'
import { gateReleaseWorkflow } from '../../base/github-settings.js'

// The bundlers ProjectConfig can record, in the order a repo carrying more than
// one is attributed to (a vite app that also pulls in esbuild is a vite app).
const BUNDLERS = ['tsup', 'vite', 'rolldown', 'rollup', 'esbuild'] as const
const BUNDLER_CONFIGS: Record<(typeof BUNDLERS)[number], string[]> = {
	tsup: [
		'tsup.config.ts',
		'tsup.config.mts',
		'tsup.config.js',
		'tsup.config.mjs',
		'tsup.config.json',
	],
	vite: ['vite.config.ts', 'vite.config.mts', 'vite.config.js', 'vite.config.mjs'],
	rolldown: ['rolldown.config.ts', 'rolldown.config.mjs', 'rolldown.config.js'],
	rollup: ['rollup.config.ts', 'rollup.config.mjs', 'rollup.config.js'],
	esbuild: ['build.mjs'],
}

/**
 * The bundler the repo actually uses, from its deps or (given `dir`) its config
 * file — `none` when there is neither. Never a preset default: a plain-`tsc`
 * repo used to be recorded as tsup (#661).
 */
function detectBundler(deps: Record<string, string>, dir?: string): ProjectConfig['bundler'] {
	return (
		BUNDLERS.find(
			(b) =>
				b in deps ||
				(dir !== undefined && BUNDLER_CONFIGS[b].some((f) => fs.existsSync(path.join(dir, f))))
		) ?? 'none'
	)
}

/** The command table of the repo's package manager; pnpm when nothing says otherwise (#1181). */
async function repoCommands(targetDir: string, pkg: Pkg | null) {
	return packageManagerCommands((await detectPackageManager(targetDir, pkg)) ?? 'pnpm')
}

/** Exported so doctor can render the preset ci.yml it compares against (#349). */
export function inferProjectConfig(pkg: Pkg, dir?: string): ProjectConfig {
	const deps = {
		...((pkg?.dependencies as Record<string, string> | undefined) ?? {}),
		...((pkg?.devDependencies as Record<string, string> | undefined) ?? {}),
	}
	let projectType: ProjectConfig['projectType'] = 'library'
	if (deps.next) projectType = 'nextjs-app'
	else if (deps['react-dom']) projectType = 'react-app'

	// Vite+ replaces Biome, so the preset workflow it is compared against names
	// `pnpm check` and no typecheck job (#897).
	const vitePlus = 'vite-plus' in deps

	return {
		projectName: (pkg?.name as string) ?? 'project',
		language: 'js',
		...(vitePlus && { vitePlus }),
		projectType,
		typescript: {
			enabled: true,
			// Same mapping the react-app/nextjs-app setup presets use — a react-app on
			// the base preset has no DOM libs, so `document`/`window` don't typecheck.
			config:
				projectType === 'nextjs-app' ? 'next' : projectType === 'react-app' ? 'react' : 'base',
		},
		linting: {
			tool: vitePlus ? 'none' : 'biome',
			eslintConfig: projectType === 'nextjs-app' ? 'nextjs' : 'base',
		},
		formatting: { tool: vitePlus ? 'none' : 'biome' },
		testing: { framework: 'vitest', environment: 'node' },
		gitHooks: true,
		commitLint: true,
		semanticRelease: pkg?.private !== true,
		securityAutomation: true,
		bundler: detectBundler(deps, dir),
		// Declared, not installed: a `--skip-install` repo has no node_modules (#988).
		...('publint' in deps && { publint: true }),
	}
}

/**
 * {@link inferProjectConfig} plus Changesets when `.changeset/config.json` is on
 * disk, so release.yml is rendered (and compared) as the two-job Changesets
 * workflow rather than semantic-release's (#938).
 */
export function inferReleaseConfig(pkg: Pkg, dir: string): ProjectConfig {
	const config = inferProjectConfig(pkg)
	return fs.existsSync(path.join(dir, '.changeset', 'config.json'))
		? { ...config, changesets: true, semanticRelease: false }
		: config
}

/**
 * {@link inferReleaseConfig} plus `packageManager: 'bun'` for a Bun repo, so
 * `fix github-actions` writes, and doctor compares against, the Bun ci.yml (#1183).
 */
export async function inferCiConfig(pkg: Pkg, dir: string): Promise<ProjectConfig> {
	const config = inferReleaseConfig(pkg, dir)
	return (await detectPackageManager(dir, pkg)) === 'bun'
		? { ...config, packageManager: 'bun' }
		: config
}

// Where semantic-release can be configured besides a `release` key in package.json.
const SEMANTIC_RELEASE_CONFIGS = [
	'release.config.mjs',
	'release.config.js',
	'release.config.cjs',
	'release.config.ts',
	'.releaserc',
	'.releaserc.json',
	'.releaserc.yaml',
	'.releaserc.yml',
	'.releaserc.js',
	'.releaserc.cjs',
	'.releaserc.mjs',
]

/**
 * The recorded release tool and bundler where the repo on disk says otherwise
 * (#818), as the corrections to apply; `{}` when they agree. A v1 lockfile
 * migrates with its config untouched, so a stale `semanticRelease: true` or
 * `bundler: 'tsup'` used to survive into v4 and steer every later `setup`.
 * The release tool is only corrected when disk is unambiguous: one of
 * `.changeset/` or a semantic-release config, not both or neither. The bundler
 * only when the recorded one is neither a dependency nor configured.
 */
export function staleRecordFields(
	config: ProjectConfig,
	pkg: Pkg,
	dir: string
): Partial<ProjectConfig> {
	const deps = {
		...((pkg?.dependencies as Record<string, string> | undefined) ?? {}),
		...((pkg?.devDependencies as Record<string, string> | undefined) ?? {}),
	}
	const stale: Partial<ProjectConfig> = {}
	const changesets = fs.existsSync(path.join(dir, '.changeset'))
	const semanticRelease =
		'semantic-release' in deps ||
		pkg?.release !== undefined ||
		SEMANTIC_RELEASE_CONFIGS.some((f) => fs.existsSync(path.join(dir, f)))
	if (changesets && !semanticRelease && (config.semanticRelease || !config.changesets)) {
		Object.assign(stale, { semanticRelease: false, changesets: true })
	} else if (semanticRelease && !changesets && (!config.semanticRelease || config.changesets)) {
		Object.assign(stale, { semanticRelease: true, changesets: false })
	}
	// Only a recorded bundler that's gone: a `none` record stays, since a repo can
	// carry a bundler dep it doesn't build with (this one ships tsup's preset).
	// A hand-written record may lack `bundler`, so only a known one is checked.
	const recorded = config.bundler
	const configs = recorded === 'none' ? undefined : BUNDLER_CONFIGS[recorded]
	if (configs && !(recorded in deps) && !configs.some((f) => fs.existsSync(path.join(dir, f)))) {
		stale.bundler = detectBundler(deps, dir)
	}
	return stale
}

export async function readPackageJson(dir: string): Promise<Pkg> {
	const filepath = path.join(dir, 'package.json')
	if (!(await fs.pathExists(filepath))) return null
	try {
		return (await fs.readJson(filepath)) as Pkg
	} catch {
		return null
	}
}

/** True when any (possibly nested) exports condition declares a `require`/CJS entry. */
function hasRequireCondition(exports: unknown): boolean {
	if (!exports || typeof exports !== 'object') return false
	for (const value of Object.values(exports as Record<string, unknown>)) {
		if (value && typeof value === 'object') {
			if ('require' in value) return true
			if (hasRequireCondition(value)) return true
		}
	}
	return false
}

/** ESM-only = `"type": "module"` and no CJS/`require` resolution in exports. */
function isEsmOnly(pkg: Record<string, unknown>): boolean {
	return pkg.type === 'module' && !hasRequireCondition(pkg.exports)
}

// Optional deploy workflows (issue #66). One flat fix target each, no doctor
// check and no setup prompt — they're opt-in and too deploy-specific to nag.
const GH_WORKFLOW_META: Record<(typeof GH_WORKFLOWS)[number], { check: string; desc: string }> = {
	'docker-publish': {
		check: 'Docker publish workflow',
		desc: 'Scaffold .github/workflows/docker-publish.yml (build + push image to GHCR on tag)',
	},
	'vercel-deploy': {
		check: 'Vercel deploy workflow',
		desc: 'Scaffold .github/workflows/vercel-deploy.yml (preview deploy on main, production behind the `production` environment)',
	},
	'cloudflare-pages': {
		check: 'Cloudflare Pages workflow',
		desc: 'Scaffold .github/workflows/cloudflare-pages.yml (static-site preview on main, production behind the `production` environment)',
	},
	'preview-deployments': {
		check: 'Preview deployments workflow',
		desc: 'Scaffold .github/workflows/preview-deployments.yml (per-PR preview deploy)',
	},
}

const GH_WORKFLOW_FIXERS: Fixer[] = GH_WORKFLOWS.map((name) => ({
	target: name,
	description: GH_WORKFLOW_META[name].desc,
	appliesTo: [GH_WORKFLOW_META[name].check],
	outputs: [`.github/workflows/${name}.yml`],
	// safe-add: never clobber an existing workflow of the same name.
	riskLevel: 'safe-add',
	async run({ targetDir }) {
		const written = await generateGhWorkflow(name, targetDir)
		return { filesWritten: [written] }
	},
}))

/**
 * Refusal for a fixer that edits package.json when there is none. These used to
 * print "skipping" and exit 0, so `fix package-json` on an empty dir looked like
 * it worked (#827). Only a fresh dir gets here: anything else without a
 * package.json isn't audited as JS.
 */
function noPackageJson(): FixerAbort {
	return new FixerAbort(
		'no-package-json',
		'no package.json found',
		'run `npx @rtorcato/repo-tooling setup --preset <name>` to scaffold the project, or add a package.json'
	)
}

export const FIXERS: Fixer[] = [
	{
		target: 'biome',
		description: `Point ${BIOME_CONFIG} at the @rtorcato/repo-tooling preset (merged into any existing config), plus the scripts that run it`,
		appliesTo: ['Biome'],
		outputs: [BIOME_CONFIG, 'package.json (scripts)'],
		// safe-merge: only $schema/extends are rewritten, other keys are kept.
		riskLevel: 'safe-merge',
		canFixDrift: true,
		async run({ targetDir }) {
			// Shares generateBiomeConfig with the setup/resync path — the two used to
			// scaffold different filenames with different contents (#365).
			const written = await generateBiomeConfig(targetDir)
			// null means an existing config that won't parse. Refuse rather than
			// replace it: its settings are unreadable, so they're unrecoverable (#587).
			if (!written) {
				throw new FixerAbort(
					'biome-unparseable',
					'refusing to overwrite the Biome config — it does not parse as JSON/JSONC, so its settings cannot be merged',
					'fix the syntax error in biome.json/biome.jsonc (or delete it) and re-run `fix biome`'
				)
			}
			const filesWritten = [written]
			// A config with no way to run it left `pnpm check` undefined, which the
			// generated CI called and `fix verify` needed to compose a chain (#364).
			if (await ensureScripts(targetDir, BIOME_SCRIPTS)) filesWritten.push('package.json')
			return { filesWritten }
		},
	},
	{
		target: 'tsconfig',
		description:
			'Scaffold tsconfig.json extending the @rtorcato/repo-tooling preset, plus the `typecheck` script',
		appliesTo: ['TypeScript'],
		outputs: ['tsconfig.json', 'package.json (scripts)'],
		canFixDrift: true,
		async run({ targetDir, pkg }) {
			// Shares generateTSConfig with the setup path — copyPreset used to inline
			// the whole base preset, which carries no `extends` for doctor's matcher
			// and threw away the project-type settings setup emits (#381).
			const config = inferProjectConfig(pkg)
			// Bun leaves no package.json trace, so inferProjectConfig can't see it; a
			// bunfig.toml is the signal, and without it this would strip `types: ['bun']`
			// off a Bun repo by dropping it back onto the base preset.
			if (await fs.pathExists(path.join(targetDir, 'bunfig.toml'))) config.bun = true
			// A repo that builds from a preset-based tsconfig.build.json already has the
			// overrides its code needs (module, types, relaxed index access). A bare
			// preset tsconfig.json dropped all of them, so the editor and `tsc --noEmit`
			// reported 119 errors on code that builds (#872). Layer on it instead;
			// naming the preset too keeps doctor's matcher, which reads this file alone.
			const tsconfigPath = path.join(targetDir, 'tsconfig.json')
			const buildPath = path.join(targetDir, 'tsconfig.build.json')
			const preset =
				!(await fs.pathExists(tsconfigPath)) && (await fs.pathExists(buildPath))
					? presetExtendedBy(await fs.readFile(buildPath, 'utf-8'))
					: null
			if (preset) {
				await fs.writeJson(
					tsconfigPath,
					{ extends: [preset, './tsconfig.build.json'] },
					{ spaces: 2 }
				)
			} else {
				await generateTSConfig(config, targetDir)
			}
			const filesWritten = ['tsconfig.json']
			// Without `typecheck` the generated CI drops its typecheck job entirely
			// (#377). Shared with non-JS paths, so this is a no-op when there's no
			// package.json to add it to.
			if (await ensureScripts(targetDir, TSCONFIG_SCRIPTS)) filesWritten.push('package.json')
			return { filesWritten }
		},
	},
	{
		target: 'eslint',
		description:
			'Scaffold eslint.config.mjs importing the @rtorcato/repo-tooling preset, plus the scripts that run it',
		appliesTo: ['ESLint'],
		outputs: ['eslint.config.mjs', 'package.json (scripts)'],
		canFixDrift: true,
		async run({ targetDir, pkg }) {
			await generateESLintConfig(inferProjectConfig(pkg), targetDir)
			const filesWritten = ['eslint.config.mjs']
			// Without `lint` the generated CI drops its lint step and `fix verify`
			// composes a chain with no linting in it at all (#371).
			if (await ensureScripts(targetDir, ESLINT_SCRIPTS)) filesWritten.push('package.json')
			return { filesWritten }
		},
	},
	{
		target: 'prettier',
		description: 'Scaffold prettier.config.mjs re-exporting the preset, plus the `format` script',
		appliesTo: ['Prettier'],
		outputs: ['prettier.config.mjs', 'package.json (scripts)'],
		canFixDrift: true,
		async run({ targetDir }) {
			await generatePrettierConfig(targetDir)
			const filesWritten = ['prettier.config.mjs']
			if (await ensureScripts(targetDir, PRETTIER_SCRIPTS)) filesWritten.push('package.json')
			return { filesWritten }
		},
	},
	{
		target: 'vitest',
		description:
			'Scaffold vitest.config.ts (preserves vitest.setup.ts if present), plus the scripts that run it',
		appliesTo: ['Vitest'],
		outputs: ['vitest.config.ts', 'package.json (scripts)'],
		canFixDrift: true,
		async run({ targetDir, pkg }) {
			const setupPath = path.join(targetDir, 'vitest.setup.ts')
			const hadSetup = await fs.pathExists(setupPath)
			const savedSetup = hadSetup ? await fs.readFile(setupPath, 'utf-8') : null
			await generateVitestConfig(inferProjectConfig(pkg), targetDir)
			if (hadSetup && savedSetup !== null) {
				await fs.writeFile(setupPath, savedSetup)
			}
			const filesWritten = ['vitest.config.ts']
			// Without `coverage`/`test` the generated CI drops the whole test job (#377).
			if (await ensureScripts(targetDir, VITEST_SCRIPTS)) filesWritten.push('package.json')
			return { filesWritten }
		},
	},
	{
		target: 'cypress',
		description:
			'Scaffold cypress.config.ts (re-exports the preset) + tests/e2e and cypress/support boilerplate',
		// No doctor check — E2E is opt-in, so this runs only when explicitly targeted.
		appliesTo: [],
		outputs: [
			'cypress.config.ts',
			'cypress/support/e2e.ts',
			'cypress/support/commands.ts',
			'tests/e2e/example.cy.ts',
		],
		// safe-add: regenerates the config re-export but never clobbers existing specs/support.
		riskLevel: 'safe-add',
		async run({ targetDir }) {
			const filesWritten = await generateCypressConfig(targetDir)
			return { filesWritten }
		},
	},
	{
		target: 'husky',
		description:
			'Set up Husky + lint-staged (and a `pnpm verify` pre-push hook). Commit-message linting is `fix commitlint`.',
		appliesTo: ['Git hooks', 'lint-staged', 'Pre-push hook'],
		outputs: ['.husky/pre-commit', '.husky/pre-push', 'package.json (lint-staged field)'],
		riskLevel: 'safe-merge',
		canFixDrift: true,
		async run({ targetDir, pkg }) {
			const pkgPath = path.join(targetDir, 'package.json')
			// Refuse before writing any hook: lint-staged lives in package.json, so a
			// repo without a readable one cannot be wired (#636).
			if (!pkg) {
				throw new FixerAbort(
					'no-package-json',
					'no readable package.json — husky needs one for lint-staged',
					'add a package.json, then re-run'
				)
			}
			// A Vite+ repo's hooks are `vp config`'s, not husky's (#897).
			if ('vite-plus' in allDeps(pkg)) {
				await generateViteHooks(targetDir)
				const verify = (pkg.scripts as Record<string, string> | undefined)?.verify
				return {
					filesWritten: ['.vite-hooks/pre-commit', ...(verify ? ['.vite-hooks/pre-push'] : [])],
				}
			}
			const existingLintStaged = (pkg?.['lint-staged'] as Record<string, unknown> | undefined) ?? {}
			await generateHuskyConfig(inferProjectConfig(pkg), targetDir)
			const updated = (await fs.readJson(pkgPath)) as Record<string, unknown>
			const generated = (updated['lint-staged'] as Record<string, unknown> | undefined) ?? {}
			updated['lint-staged'] = { ...generated, ...existingLintStaged }
			await fs.writeJson(pkgPath, updated, { spaces: 2 })
			const filesWritten = ['.husky/pre-commit', 'package.json']
			const scripts = (updated.scripts as Record<string, string> | undefined) ?? {}
			if (scripts.verify) {
				await generatePrePushHook(targetDir)
				filesWritten.push('.husky/pre-push')
			}
			return { filesWritten }
		},
	},
	{
		target: 'verify',
		description: 'Add a unified `verify` script (typecheck && lint && tests) to package.json',
		appliesTo: ['verify script'],
		outputs: ['package.json (scripts.verify)'],
		riskLevel: 'safe-merge',
		canFixDrift: true,
		async run({ targetDir, pkg }) {
			const pkgPath = path.join(targetDir, 'package.json')
			if (!pkg) {
				throw noPackageJson()
			}
			const includeTreeshake = await fs.pathExists(
				path.join(targetDir, 'apps', 'treeshake-check', 'check.mjs')
			)
			const pm = await repoCommands(targetDir, pkg)
			const verify = composeVerifyScriptFromPkg(pkg, {
				includeTreeshake,
				packageManager: pm.name,
			})
			if (!verify) {
				console.error(
					chalk.gray(
						'   not enough tools enabled to compose a verify chain — skipping (need 2+ of typecheck/lint/tests)'
					)
				)
				return { filesWritten: [] }
			}
			const updated = { ...pkg }
			const scripts = { ...((updated.scripts as Record<string, string> | undefined) ?? {}) }
			scripts.verify = verify
			if (includeTreeshake && !scripts.treeshake) {
				scripts.treeshake = pm.filter('*treeshake-check', 'check')
				if (!scripts.pretreeshake) {
					scripts.pretreeshake = scripts.build ? pm.script('build') : 'echo "no build step"'
				}
			}
			updated.scripts = scripts
			await fs.writeJson(pkgPath, updated, { spaces: 2 })
			return { filesWritten: ['package.json'] }
		},
	},
	{
		target: 'semantic-release',
		description:
			"Scaffold release.config.mjs (replacing any config that would shadow it) + install the preset's dependencies (skipped on private packages)",
		appliesTo: ['semantic-release'],
		outputs: ['release.config.mjs', 'package.json'],
		canFixDrift: true,
		async run({ targetDir, pkg }) {
			if (pkg?.private === true) {
				console.error(chalk.gray('   skipping — package is private'))
				return { filesWritten: [] }
			}
			const { written, replaced } = await generateSemanticReleaseConfig(targetDir, {
				replaceShadowing: true,
			})
			if (replaced.length > 0) {
				// The preset is not a neutral swap: refactor/revert become patch
				// releases and it adds prerelease branches (#875). Say so.
				console.error(
					chalk.yellow(
						`   replaced ${replaced.join(', ')} with release.config.mjs — the preset's release rules apply now (refactor/revert cut patches; next/beta/alpha/dev branches release); review before merging`
					)
				)
			}
			if (written.includes('package.json')) {
				console.error(
					chalk.dim(
						`   reminder: run \`${(await repoCommands(targetDir, pkg)).install}\` to install the release dependencies`
					)
				)
			}
			return { filesWritten: written }
		},
	},
	{
		target: 'changesets',
		description: 'Scaffold .changeset/config.json (alternative to semantic-release)',
		appliesTo: ['Changesets'],
		outputs: ['.changeset/config.json'],
		canFixDrift: true,
		async run({ targetDir }) {
			const result = await copyPreset('changesets', targetDir)
			return { filesWritten: [result.target] }
		},
	},
	{
		target: 'release-please',
		description:
			'Scaffold release-please-config.json + manifest + release-please.yml workflow (alternative to semantic-release)',
		appliesTo: ['Release Please'],
		outputs: [
			'release-please-config.json',
			'.release-please-manifest.json',
			'.github/workflows/release-please.yml',
		],
		canFixDrift: true,
		async run({ targetDir }) {
			const filesWritten = await generateReleasePleaseConfig(targetDir)
			return { filesWritten }
		},
	},
	{
		target: 'oxlint',
		description: 'Scaffold .oxlintrc.json (additive to Biome/ESLint)',
		appliesTo: ['Oxlint'],
		outputs: ['.oxlintrc.json'],
		canFixDrift: true,
		async run({ targetDir }) {
			const result = await copyPreset('oxlint', targetDir)
			return { filesWritten: [result.target] }
		},
	},
	{
		target: 'github-actions',
		description:
			'Scaffold .github/workflows/ci.yml (+ release.yml for a semantic-release library or a Changesets repo); migrates a release job out of ci.yml',
		appliesTo: ['GitHub Actions', NPM_OIDC_CHECK],
		outputs: [CI_WORKFLOW, RELEASE_WORKFLOW, 'package.json (packageManager field)'],
		canFixDrift: true,
		async run({ targetDir, pkg, result, root = targetDir }) {
			// The workflows live at the repo root, but this would render them from one
			// package's scripts and overwrite the root's ci.yml with it — or, before
			// #862, write a `.github/` into the package that GitHub never runs.
			if (path.resolve(root) !== path.resolve(targetDir)) {
				// Relative to where the user typed `-d`, so the hint can be pasted as-is.
				const rel = path.relative(process.cwd(), root) || '.'
				throw new FixerAbort(
					'github-actions-package-dir',
					`refusing to write workflows for a package — GitHub runs them from the repo root (${rel}), and rendering them from this package's scripts would replace the root ci.yml`,
					`run \`fix github-actions -d ${rel}\` from the repo root instead`
				)
			}
			// Only the deny-list gate drifts: swap that one line, keep the repo's jobs (#1129).
			const patched = await fixDenyListGate({ targetDir, result, root })
			if (patched) return patched
			// Nothing but release.yml's concurrency drifts: add the gate in place and
			// leave ci.yml alone (#871). Regenerating dropped both files' own jobs.
			if (result.check === 'GitHub Actions' && onlyReleaseConcurrencyDrift(result.detail)) {
				const releasePath = path.join(targetDir, RELEASE_WORKFLOW)
				const gated = gateReleaseWorkflow(await fs.readFile(releasePath, 'utf-8'))
				if (!gated) {
					throw new FixerAbort(
						'release-gate',
						`refusing to regenerate ${RELEASE_WORKFLOW} and ${CI_WORKFLOW} for a release.yml-only finding — its publishing job can't take the gate in place (it already has \`needs:\`, or an \`in-flight\` job exists)`,
						'add the preset `in-flight` job, and `needs: in-flight` plus the `concurrency:` gate on the publishing job, to release.yml by hand'
					)
				}
				await fs.writeFile(releasePath, gated)
				return { filesWritten: [RELEASE_WORKFLOW] }
			}
			// The single-job Changesets release: rewrite release.yml from the two-job
			// template and leave ci.yml alone (#938), as the gate above does.
			if (result.check === 'GitHub Actions' && onlyChangesetsReleaseDrift(result.detail)) {
				const releasePath = path.join(targetDir, RELEASE_WORKFLOW)
				const releaseConfig = await inferCiConfig(pkg, targetDir)
				const release = renderReleaseWorkflow(releaseConfig, {
					scripts: scriptsOf(pkg),
					releaseEnvironment: releaseEnvironmentOf(await fs.readFile(releasePath, 'utf-8')),
				})
				if (release) {
					await fs.writeFile(releasePath, release)
					const filesWritten = [RELEASE_WORKFLOW]
					const added =
						releaseConfig.packageManager === 'bun'
							? await ensurePackageManager(targetDir, undefined, 'bun')
							: (await pnpmSetupNeedsVersion(targetDir)) && (await ensurePackageManager(targetDir))
					if (added === 'added') {
						filesWritten.push('package.json')
					}
					return { filesWritten }
				}
			}
			// Only a `GitHub Actions` finding means the user was shown that the
			// workflow itself is wrong (and got the destructive-overwrite prompt).
			// A sibling finding — npm OIDC publish — must not take a
			// customized ci.yml down with it (#349).
			const config = await inferCiConfig(pkg, targetDir)
			const filesWritten = await generateGitHubActions(config, targetDir, {
				overwrite: result.check === 'GitHub Actions',
				// Only reference scripts this repo actually has (#364).
				scripts: scriptsOf(pkg),
				bin: hasBin(pkg),
				commitlint: hasCommitlint(pkg),
				nodeFloor: nodeFloorOf(pkg),
			})
			// `pnpm/action-setup` without a `version:` input dies at setup with "No
			// pnpm version is specified" unless packageManager is set — so pin it
			// then, and only then; otherwise leave package.json alone (#779). Never in
			// a Bun repo: a `pnpm@` pin would turn it into a pnpm repo (#1183).
			if (
				config.packageManager !== 'bun' &&
				(await pnpmSetupNeedsVersion(targetDir)) &&
				(await ensurePackageManager(targetDir)) === 'added'
			) {
				filesWritten.push('package.json')
			}
			// `setup-bun` reads the same field, and without it installs whatever
			// release is current (#1196).
			if (
				config.packageManager === 'bun' &&
				(filesWritten.includes(CI_WORKFLOW) || filesWritten.includes(RELEASE_WORKFLOW)) &&
				(await ensurePackageManager(targetDir, undefined, 'bun')) === 'added'
			) {
				filesWritten.push('package.json')
			}
			if (!filesWritten.includes(CI_WORKFLOW)) {
				console.error(
					chalk.yellow(
						`   ${CI_WORKFLOW} differs from the preset — left as-is; run \`fix github-actions --diff\` to see the delta`
					)
				)
			}
			return { filesWritten }
		},
	},
	NPM_TRUST_FIXER,
	CHANGESETS_MIGRATE_FIXER,
	{
		target: 'gitlab-ci',
		description: 'Scaffold .gitlab-ci.yml (lint/typecheck/test/build mirrored from GitHub Actions)',
		appliesTo: ['GitLab CI'],
		outputs: ['.gitlab-ci.yml'],
		canFixDrift: true,
		async run({ targetDir, pkg }) {
			// Only reference scripts this repo actually has (#386).
			const written = await generateGitLabCI(inferProjectConfig(pkg), targetDir, {
				scripts: scriptsOf(pkg),
			})
			return { filesWritten: [written] }
		},
	},
	...GH_WORKFLOW_FIXERS,
	{
		target: 'turborepo',
		description: 'Scaffold turbo.json task pipeline (pnpm-workspace monorepos)',
		appliesTo: ['Turborepo'],
		outputs: ['turbo.json'],
		// safe-add: never clobber a hand-tuned turbo.json.
		riskLevel: 'safe-add',
		async run({ targetDir }) {
			const written = await generateTurborepo(targetDir)
			return { filesWritten: [written] }
		},
	},
	{
		target: 'pnpm-workspace',
		description: 'Merge the managed pnpm settings into pnpm-workspace.yaml',
		appliesTo: ['pnpm settings'],
		outputs: [WORKSPACE_FILE],
		// safe-merge: the file also carries the repo's own packages: globs and
		// hand-vetted allowBuilds entries, so only missing keys are added.
		riskLevel: 'safe-merge',
		canFixDrift: true,
		async run({ targetDir, pkg }) {
			const deps = {
				...((pkg?.dependencies as Record<string, string> | undefined) ?? {}),
				...((pkg?.devDependencies as Record<string, string> | undefined) ?? {}),
			}
			const written = await ensurePnpmSettings(
				targetDir,
				dependsOnEsbuild(deps),
				familyGlob(pkg?.name)
			)
			return { filesWritten: written ? [written] : [] }
		},
	},
	{
		target: 'bun-install',
		description:
			'Merge the managed Bun install policy into bunfig.toml ([install]) and package.json (trustedDependencies)',
		appliesTo: ['bun settings', 'bun build approvals'],
		outputs: ['bunfig.toml', 'package.json (trustedDependencies)'],
		// safe-merge: an existing value for any managed key is a decision and stays;
		// only missing keys and names are added.
		riskLevel: 'safe-merge',
		canFixDrift: true,
		async run({ targetDir, pkg }) {
			const filesWritten: string[] = []
			if (await ensureTrustedDependencies(targetDir, dependsOnEsbuild(allDeps(pkg)))) {
				filesWritten.push('package.json')
			}
			const bunfig = await ensureBunInstallPolicy(targetDir, pkg)
			if (bunfig) filesWritten.push(bunfig)
			return { filesWritten }
		},
	},
	{
		target: 'nx',
		description: 'Scaffold nx.json task orchestrator (alternative to Turborepo)',
		// No doctor check — orchestrator is opt-in and Turborepo is the default;
		// runs only when explicitly targeted. generateNx never clobbers nx.json.
		appliesTo: [],
		outputs: ['nx.json'],
		riskLevel: 'safe-add',
		async run({ targetDir }) {
			const filesWritten = await generateNx(targetDir)
			return { filesWritten }
		},
	},
	{
		target: 'tailwind',
		description: 'Scaffold Tailwind CSS v4 (postcss.config.mjs + src/styles/globals.css)',
		appliesTo: ['Tailwind'],
		outputs: ['postcss.config.mjs', 'src/styles/globals.css'],
		// safe-add: never clobber an existing PostCSS config or CSS entry.
		riskLevel: 'safe-add',
		async run({ targetDir }) {
			const written = await generateTailwind(targetDir)
			return { filesWritten: written }
		},
	},
	{
		target: 'postcss',
		description: 'Scaffold postcss.config.mjs with autoprefixer (non-Tailwind CSS pipelines)',
		appliesTo: ['PostCSS'],
		outputs: ['postcss.config.mjs'],
		// safe-add: never clobber an existing config (incl. one written by `fix tailwind`).
		riskLevel: 'safe-add',
		async run({ targetDir }) {
			const written = await generatePostcss(targetDir)
			return { filesWritten: written }
		},
	},
	{
		target: 'vscode-extensions',
		selfSafe: true,
		description:
			'Recommend the VS Code extensions matching the enabled tools (.vscode/extensions.json)',
		appliesTo: ['VS Code extensions'],
		outputs: ['.vscode/extensions.json'],
		// Preserves any recommendations already present; only appends ours.
		riskLevel: 'safe-merge',
		canFixDrift: true,
		async run({ targetDir, pkg }) {
			const written = await generateVscodeExtensions(inferProjectConfig(pkg), targetDir)
			return { filesWritten: written ? [written] : [] }
		},
	},
	{
		target: 'nvmrc',
		selfSafe: true,
		description: 'Scaffold .nvmrc pinned to Node 22',
		appliesTo: ['Node version pin'],
		outputs: ['.nvmrc'],
		canFixDrift: true,
		async run({ targetDir }) {
			await generateNvmrc(targetDir)
			return { filesWritten: ['.nvmrc'] }
		},
	},
	{
		target: 'node-version',
		description: 'Point CI workflows at `node-version-file: .nvmrc` (one Node source of truth)',
		appliesTo: ['Node version consistency'],
		outputs: ['.nvmrc', '.github/workflows/*.yml (node-version-file)'],
		riskLevel: 'safe-merge',
		canFixDrift: true,
		async run({ targetDir }) {
			const filesWritten = await alignNodeVersion(targetDir)
			return { filesWritten }
		},
	},
	{
		target: 'engines',
		description: 'Add engines.node and packageManager to package.json',
		appliesTo: ['engines.node', 'packageManager'],
		outputs: ['package.json (engines.node + packageManager fields)'],
		riskLevel: 'safe-merge',
		canFixDrift: true,
		async run({ targetDir, pkg }) {
			// Same concern as engines.node — declaring the toolchain the repo
			// expects. `fix github-actions` also pins it, but only reaches repos
			// whose ci.yml is already drifted (#372). Guarded on pnpm or Bun because
			// the value we write is one of theirs; an npm or yarn repo must not get one.
			const engines = await ensureEnginesNode(targetDir)
			const detected = await detectPackageManager(targetDir, pkg)
			const manager =
				detected === 'pnpm' || detected === 'bun'
					? await ensurePackageManager(targetDir, undefined, detected)
					: 'already-set'
			const changed = engines === 'added' || manager === 'added'
			return { filesWritten: changed ? ['package.json'] : [] }
		},
	},
	{
		target: 'knip',
		description:
			'Scaffold knip.json (entry globs matched to the package.json build model), plus the `knip` script',
		appliesTo: ['knip'],
		outputs: ['knip.json', 'package.json (scripts)'],
		canFixDrift: true,
		async run({ targetDir }) {
			await generateKnipConfig(targetDir)
			const filesWritten = ['knip.json']
			// Without `knip` the generated CI drops its unused-code step, and with no
			// check/lint script either the whole lint job disappears (#377).
			if (await ensureScripts(targetDir, KNIP_SCRIPTS)) filesWritten.push('package.json')
			return { filesWritten }
		},
	},
	{
		target: 'size-limit',
		description:
			'Scaffold a size-limit budget — exports-driven .size-limit.cjs for multi-subpath libraries, else a static .size-limit.json — plus the `size` script and the size-limit + preset devDependencies',
		appliesTo: ['size-limit'],
		outputs: ['.size-limit.cjs', '.size-limit.json', 'package.json (devDependencies + scripts)'],
		// safe-merge: installs the CLI and only fills in a missing script.
		riskLevel: 'safe-merge',
		canFixDrift: true,
		async run({ targetDir, pkg }) {
			const written = await generateSizeLimitConfig(targetDir)
			const filesWritten = [written]
			// A budget with nothing to run it is worse than no budget — the file's
			// presence implies an enforcement that isn't there (#382). The script
			// needs the CLI installed too, or it dies with "command not found".
			const installed = await ensureSizeLimitDependency(targetDir)
			// A repo that already runs size-limit under another script name (the old
			// `size-limit` key this used to add) doesn't need a second one.
			const scripts = Object.values(scriptsOf(pkg) ?? {})
			const scripted =
				!scripts.some((cmd) => /^size-limit\b/.test(cmd)) &&
				(await ensureScripts(targetDir, SIZE_LIMIT_SCRIPTS))
			if (installed || scripted) filesWritten.push('package.json')
			return { filesWritten }
		},
	},
	{
		target: 'rollup',
		description: 'Scaffold rollup.config.mjs re-exporting the shared library preset',
		appliesTo: [],
		outputs: ['rollup.config.mjs'],
		riskLevel: 'safe-add',
		async run({ targetDir }) {
			await generateRollupConfig(targetDir)
			return { filesWritten: ['rollup.config.mjs'] }
		},
	},
	{
		target: 'rolldown',
		description: 'Scaffold rolldown.config.mjs re-exporting the shared library preset',
		appliesTo: [],
		outputs: ['rolldown.config.mjs'],
		riskLevel: 'safe-add',
		async run({ targetDir }) {
			await generateRolldownConfig(targetDir)
			return { filesWritten: ['rolldown.config.mjs'] }
		},
	},
	{
		target: 'bun',
		description:
			'Scaffold bunfig.toml + a Bun-typed tsconfig.json (extends the bun preset) for Bun runtime/test users',
		// Opt-in toolchain — no doctor check; runs only when explicitly targeted.
		appliesTo: [],
		outputs: ['bunfig.toml', 'tsconfig.json'],
		// safe-add: never clobbers an existing bunfig.toml or tsconfig.json.
		riskLevel: 'safe-add',
		async run({ targetDir }) {
			const filesWritten = await generateBun(targetDir)
			return { filesWritten }
		},
	},
	{
		target: 'treeshake-check',
		description:
			'Scaffold apps/treeshake-check — esbuild + metafile assertion that one subpath bundles cleanly',
		appliesTo: ['Tree-shake check'],
		outputs: [
			'apps/treeshake-check/package.json',
			'apps/treeshake-check/check.mjs',
			'apps/treeshake-check/src/entry.ts',
			'pnpm-workspace.yaml',
			'package.json',
		],
		probeOutputs: [
			'apps/treeshake-check/package.json',
			'apps/treeshake-check/check.mjs',
			'apps/treeshake-check/src/entry.ts',
		],
		riskLevel: 'safe-add',
		canFixDrift: false,
		async run({ targetDir, pkg }) {
			if (!pkg) {
				throw noPackageJson()
			}
			const workspaceName = (pkg.name as string | undefined) ?? null
			if (!workspaceName) {
				console.error(chalk.yellow('   package.json has no `name` — skipping'))
				return { filesWritten: [] }
			}
			const { allCandidates, defaultAllowed } = inferSubpathsFromExports(pkg)
			if (allCandidates.length < 2 || !defaultAllowed) {
				console.error(
					chalk.yellow(
						'   package.json does not expose ≥2 subpath exports — tree-shake check needs multiple subpaths to be meaningful. Skipping.'
					)
				)
				return { filesWritten: [] }
			}
			const allowedSubpath = defaultAllowed
			const forbiddenSubpaths = allCandidates.filter((s) => s !== allowedSubpath)
			const written = await generateTreeshakeCheck(targetDir, {
				workspaceName,
				allowedSubpath,
				forbiddenSubpaths,
				packageManager: (await detectPackageManager(targetDir, pkg)) ?? undefined,
			})
			// A kept check.mjs has its own forbidden list, so only report one we wrote.
			if (written.includes(path.join('apps', 'treeshake-check', 'check.mjs'))) {
				console.error(
					chalk.dim(
						`   Wired '${allowedSubpath}' as allowed; forbidden = [${forbiddenSubpaths.join(', ')}]. Edit apps/treeshake-check/check.mjs to tune.`
					)
				)
			}
			return { filesWritten: written }
		},
	},
	{
		target: 'typedoc',
		description:
			'Scaffold typedoc.json extending the preset + .github/workflows/docs.yml (GitHub Pages)',
		appliesTo: ['TypeDoc'],
		outputs: ['typedoc.json', '.github/workflows/docs.yml'],
		riskLevel: 'safe-add',
		canFixDrift: true,
		async run({ targetDir, pkg }) {
			await generateTypedocConfig(pkg, targetDir)
			const workflow = await generateTypedocWorkflow(targetDir)
			const pkgPath = path.join(targetDir, 'package.json')
			const filesWritten = workflow ? ['typedoc.json', workflow] : ['typedoc.json']
			// A Bun docs.yml runs `setup-bun`, which floats without a pin (#1196).
			const pinned =
				workflow && (await detectPackageManager(targetDir, pkg)) === 'bun'
					? await ensurePackageManager(targetDir, undefined, 'bun')
					: 'already-set'
			if (await fs.pathExists(pkgPath)) {
				const pkgData = (await fs.readJson(pkgPath)) as Record<string, unknown>
				const scripts = (pkgData.scripts as Record<string, string> | undefined) ?? {}
				if (!scripts.docs) {
					pkgData.scripts = { ...scripts, docs: 'typedoc' }
					await fs.writeJson(pkgPath, pkgData, { spaces: 2 })
				}
				if (!scripts.docs || pinned === 'added') filesWritten.push('package.json')
			}
			return { filesWritten }
		},
	},
	{
		target: 'attw',
		description:
			'Install @arethetypeswrong/cli + add an `attw` script (esm-only profile when applicable) and wire it into verify',
		appliesTo: ['are-the-types-wrong'],
		outputs: ['package.json (devDependencies + scripts.attw)'],
		riskLevel: 'safe-merge',
		canFixDrift: true,
		async run({ targetDir, pkg }) {
			const pkgPath = path.join(targetDir, 'package.json')
			if (!pkg) {
				throw noPackageJson()
			}
			const updated = { ...pkg }
			const devDeps = {
				...((updated.devDependencies as Record<string, string> | undefined) ?? {}),
			}
			if (!devDeps['@arethetypeswrong/cli']) devDeps['@arethetypeswrong/cli'] = '^0.18.2'
			updated.devDependencies = devDeps

			const scripts = { ...((updated.scripts as Record<string, string> | undefined) ?? {}) }
			scripts.attw = isEsmOnly(pkg) ? 'attw --pack --profile esm-only' : 'attw --pack'
			if (scripts.verify && !/\battw\b/.test(scripts.verify)) {
				scripts.verify = `${scripts.verify} && ${(await repoCommands(targetDir, pkg)).script('attw')}`
			}
			updated.scripts = scripts

			await fs.writeJson(pkgPath, updated, { spaces: 2 })
			return { filesWritten: ['package.json'] }
		},
	},
	{
		target: 'publint',
		description: 'Install publint + add a `publint --strict` script and wire it into verify',
		appliesTo: ['publint'],
		outputs: ['package.json (devDependencies + scripts.publint)'],
		riskLevel: 'safe-merge',
		canFixDrift: true,
		async run({ targetDir, pkg }) {
			const pkgPath = path.join(targetDir, 'package.json')
			if (!pkg) {
				throw noPackageJson()
			}
			const updated = { ...pkg }
			const devDeps = {
				...((updated.devDependencies as Record<string, string> | undefined) ?? {}),
			}
			if (!devDeps['publint']) devDeps['publint'] = '^0.3.0'
			updated.devDependencies = devDeps

			const scripts = { ...((updated.scripts as Record<string, string> | undefined) ?? {}) }
			scripts.publint = 'publint --strict'
			if (scripts.verify && !/\bpublint\b/.test(scripts.verify)) {
				scripts.verify = `${scripts.verify} && ${(await repoCommands(targetDir, pkg)).script('publint')}`
			}
			updated.scripts = scripts

			await fs.writeJson(pkgPath, updated, { spaces: 2 })
			return { filesWritten: ['package.json'] }
		},
	},
	{
		target: 'badges',
		description: 'Add or refresh the status-badge block in README.md (derived from package.json)',
		appliesTo: ['README badges'],
		outputs: ['README.md'],
		riskLevel: 'safe-merge',
		canFixDrift: true,
		async run({ targetDir, pkg }) {
			if (!pkg) {
				throw noPackageJson()
			}
			const p = pkg as Record<string, unknown>
			const name = typeof p.name === 'string' ? p.name : undefined
			const parsed = parseRepository(p.repository)
			const block = buildBadgeBlock({
				name,
				owner: parsed?.owner,
				repo: parsed?.repo,
				isPrivate: p.private === true,
			})
			if (!block) {
				console.error(
					chalk.yellow('   package.json has no name/repository to build badges from — skipping')
				)
				return { filesWritten: [] }
			}
			const readmePath = path.join(targetDir, 'README.md')
			const existing = (await fs.pathExists(readmePath))
				? await fs.readFile(readmePath, 'utf8')
				: `# ${name ?? 'project'}\n`
			await fs.writeFile(readmePath, upsertBadges(existing, block))
			return { filesWritten: ['README.md'] }
		},
	},
	{
		target: 'package-json',
		description: 'Add @rtorcato/repo-tooling to devDependencies',
		appliesTo: ['package.json'],
		outputs: ['package.json (devDependencies)'],
		riskLevel: 'safe-merge',
		canFixDrift: true,
		async run({ targetDir, pkg }) {
			const pkgPath = path.join(targetDir, 'package.json')
			if (!pkg) {
				throw noPackageJson()
			}
			const updated = { ...pkg }
			const devDeps = {
				...((updated.devDependencies as Record<string, string> | undefined) ?? {}),
			}
			devDeps['@rtorcato/repo-tooling'] = await getToolRange()
			updated.devDependencies = devDeps
			await fs.writeJson(pkgPath, updated, { spaces: 2 })
			console.error(
				chalk.dim(
					`   reminder: run \`${(await repoCommands(targetDir, pkg)).install}\` to install the new dep`
				)
			)
			return { filesWritten: ['package.json'] }
		},
	},
	{
		target: 'lockfile',
		selfSafe: true,
		description: `Scaffold ${LOCKFILE_NAME} recording current tool choices`,
		appliesTo: ['lockfile'],
		outputs: [LOCKFILE_NAME],
		riskLevel: 'safe-add',
		canFixDrift: true,
		async run({ targetDir, pkg, lock }) {
			// An existing lockfile keeps its recorded config — this path migrates the
			// file to the current version on disk (#531), it never re-infers over
			// choices the repo already made. The exception is a release tool or
			// bundler the repo plainly no longer uses (#818): those follow the disk.
			if (!lock && !pkg) {
				throw noPackageJson()
			}
			const config = lock
				? { ...lock.record.config, ...staleRecordFields(lock.record.config, pkg, targetDir) }
				: inferProjectConfig(pkg as Record<string, unknown>, targetDir)
			// Recorded hashes win: they capture the pristine content at copy time,
			// which a byte-match against today's shipped asset can only approximate.
			const assets = { ...(await identifiablePresetHashes(targetDir)), ...lock?.record.assets }
			await writeLockfile(targetDir, config, assets)
			return { filesWritten: [LOCKFILE_NAME] }
		},
	},
]
