import path from 'node:path'
import fs from 'fs-extra'
import { readLockfile } from '../cli/utils/lockfile.js'

/**
 * The package managers a JS repo can be scaffolded for (#1180). `pnpm` is the
 * default and what every existing repo is; `bun` is opt-in, one step at a time
 * (see the Bun plan in #1179). A missing setting means pnpm.
 */
export const PACKAGE_MANAGERS = ['pnpm', 'bun'] as const
export type PackageManager = (typeof PACKAGE_MANAGERS)[number]

export const DEFAULT_PACKAGE_MANAGER: PackageManager = 'pnpm'

export function isPackageManager(value: unknown): value is PackageManager {
	return (PACKAGE_MANAGERS as readonly unknown[]).includes(value)
}

/** The dependency groups a published package.json hands to whoever installs it. */
export const PUBLISHED_DEPENDENCY_GROUPS = [
	'dependencies',
	'peerDependencies',
	'optionalDependencies',
] as const

/**
 * The commands a generator writes, per package manager, so none of them has to
 * hardcode `pnpm …` (#1180). The later steps of the Bun plan wire the generators
 * to the `bun` column one at a time. The `pnpm` column spells the strings
 * the generators emit today, so moving a generator onto the table leaves its
 * output byte-identical.
 */
export interface PackageManagerCommands {
	/** The binary name, as it appears in `packageManager` and on PATH. */
	readonly name: PackageManager
	/** Install from the lockfile, allowed to rewrite it. */
	readonly install: string
	/** CI install: fails when the lockfile is out of date. */
	readonly frozenInstall: string
	/** Run a package.json script. */
	run(script: string): string
	/**
	 * A package.json script as the generators word it for a person or a script chain:
	 * `pnpm check`, `bun run check`. Not `run`, which spells pnpm's explicit form.
	 * Bun needs `run` here because `bun test` is its own test runner, not the script.
	 */
	script(name: string): string
	/** Run a binary from node_modules/.bin (`pnpm exec`, `bunx --no-install`). */
	exec(bin: string): string
	/** Run `script` in every workspace package whose name matches `pattern`. */
	filter(pattern: string, script: string): string
	/** Add a dev dependency. */
	addDev(pkg: string): string
	/** The lockfile this manager writes. */
	readonly lockfile: string
	/** The quoted `hashFiles()` arguments that key the CI dependency cache. */
	readonly lockfileHash: string
	/** What `actions/cache` stores for the dependency download cache. */
	readonly cacheDir: string
	/** The GitHub Actions step that puts the manager on PATH, as `uses:` plus its name. */
	readonly setupStep: { readonly name: string; readonly uses: string }
}

const PNPM: PackageManagerCommands = {
	name: 'pnpm',
	install: 'pnpm install',
	frozenInstall: 'pnpm install --frozen-lockfile',
	run: (script) => `pnpm run ${script}`,
	script: (name) => `pnpm ${name}`,
	exec: (bin) => `pnpm exec ${bin}`,
	filter: (pattern, script) => `pnpm --filter=${pattern} run ${script}`,
	addDev: (pkg) => `pnpm add -D ${pkg}`,
	lockfile: 'pnpm-lock.yaml',
	lockfileHash: "'**/pnpm-lock.yaml'",
	cacheDir: '~/.pnpm-store',
	setupStep: { name: 'Setup pnpm', uses: 'pnpm/action-setup@v6' },
}

const BUN: PackageManagerCommands = {
	name: 'bun',
	install: 'bun install',
	frozenInstall: 'bun install --frozen-lockfile',
	run: (script) => `bun run ${script}`,
	script: (name) => `bun run ${name}`,
	// Without --no-install, bunx downloads a package that isn't installed (#1196).
	exec: (bin) => `bunx --no-install ${bin}`,
	filter: (pattern, script) => `bun run --filter '${pattern}' ${script}`,
	addDev: (pkg) => `bun add -d ${pkg}`,
	lockfile: 'bun.lock',
	// Bun < 1.2 writes only `bun.lockb`; hashing no file never refreshes the cache (#1195).
	lockfileHash: "'**/bun.lock', '**/bun.lockb'",
	cacheDir: '~/.bun/install/cache',
	// Pinned in action-pins.ts.
	setupStep: { name: 'Setup Bun', uses: 'oven-sh/setup-bun@v2' },
}

const COMMANDS: Record<PackageManager, PackageManagerCommands> = { pnpm: PNPM, bun: BUN }

/** The command table for one package manager. */
export function packageManagerCommands(pm: PackageManager): PackageManagerCommands {
	return COMMANDS[pm]
}

/**
 * Rewrite pnpm commands in a block of prose (README, CONTRIBUTING, a hook, a hint)
 * to the ones `pm` runs. For pnpm the text comes back untouched, so every pnpm
 * scaffold stays byte-identical (#1181). For Bun:
 *
 * - `pnpm --filter=<pattern> run <script>` becomes `bun run --filter '<pattern>' <script>`
 * - `pnpm exec <bin>` becomes `bunx --no-install <bin>`
 * - `pnpm install` becomes `bun install`
 * - `pnpm <script>` becomes `bun run <script>`
 */
export function forPackageManager(text: string, pm: PackageManager): string {
	if (pm !== 'bun') return text
	return text
		.replace(/pnpm --filter=(\S+) run (\S+)/g, (_m, pattern: string, script: string) =>
			BUN.filter(pattern, script)
		)
		.replace(/pnpm exec /g, BUN.exec(''))
		.replace(/pnpm install\b/g, 'bun install')
		.replace(/pnpm (?=[a-z])/g, 'bun run ')
}

/** The package manager a `ProjectConfig` asks for: pnpm unless it says otherwise. */
export function packageManagerOf(config: { packageManager?: PackageManager }): PackageManager {
	return config.packageManager ?? DEFAULT_PACKAGE_MANAGER
}

/**
 * Which package manager a repo on disk uses. First signal wins:
 *
 * 1. `packageManager` in `.repo-tooling.json` (`record.config`), the explicit choice.
 * 2. `package.json#packageManager` (`pnpm@…` or `bun@…`).
 * 3. The files: `pnpm-workspace.yaml` or `pnpm-lock.yaml`, then `bun.lock`
 *    (`bun.lockb`, the binary lockfile of Bun < 1.2, counts too).
 *
 * Returns `null` when none of them says, so an npm or Yarn repo is not mistaken
 * for a pnpm one. For a repo that has no `packageManager` setting and no Bun
 * signal this answers exactly what `usesPnpm` always did, so pnpm behaviour is
 * unchanged. pnpm is checked before Bun in step 3: a repo mid-migration keeps
 * being treated as pnpm until its `packageManager` says otherwise.
 */
export async function detectPackageManager(
	dir: string,
	pkg: Record<string, unknown> | null = null
): Promise<PackageManager | null> {
	const configured = (await readLockfile(dir))?.record.config.packageManager
	if (isPackageManager(configured)) return configured

	const declared = typeof pkg?.packageManager === 'string' ? pkg.packageManager : ''
	if (declared.startsWith('pnpm')) return 'pnpm'
	if (declared.startsWith('bun')) return 'bun'

	if (
		(await fs.pathExists(path.join(dir, 'pnpm-workspace.yaml'))) ||
		(await fs.pathExists(path.join(dir, PNPM.lockfile)))
	) {
		return 'pnpm'
	}
	if (
		(await fs.pathExists(path.join(dir, BUN.lockfile))) ||
		(await fs.pathExists(path.join(dir, 'bun.lockb')))
	) {
		return 'bun'
	}
	return null
}

/**
 * `detectPackageManager` for a caller that has not read package.json: it reads
 * it here (a missing or broken one counts as no `packageManager` pin).
 */
export async function detectPackageManagerIn(dir: string): Promise<PackageManager | null> {
	const pkg = (await fs.readJson(path.join(dir, 'package.json')).catch(() => null)) as Record<
		string,
		unknown
	> | null
	return detectPackageManager(dir, pkg)
}

/** The slice of a config the refusals below read. */
interface PackageManagerConfig {
	packageManager?: PackageManager
	vitePlus?: boolean
	turborepo?: boolean
	nx?: boolean
}

/**
 * Why a Bun config can't be scaffolded yet: the combinations that stay pnpm-only
 * in v1 of the Bun plan (#1179). Empty for pnpm and for a config with no
 * `packageManager`. Refusing beats emitting something half-pnpm. GitLab CI is
 * not a config field, so `bunGitlabConflict` checks the directory instead.
 */
export function packageManagerConflicts(config: PackageManagerConfig): string[] {
	if (config.packageManager !== 'bun') return []
	const errors: string[] = []
	if (config.vitePlus === true) {
		errors.push("packageManager 'bun' is not supported with vitePlus yet: Vite+ is pnpm-only")
	}
	if (config.turborepo === true) {
		errors.push("packageManager 'bun' is not supported with turborepo yet: Turborepo is pnpm-only")
	}
	if (config.nx === true) {
		errors.push("packageManager 'bun' is not supported with nx yet: Nx is pnpm-only")
	}
	return errors
}

/**
 * The refusal for Bun in a repo that already has a `.gitlab-ci.yml`: the GitLab
 * template installs with pnpm, and `setup` would leave the repo half-pnpm.
 * `null` when there is nothing to refuse.
 */
export async function bunGitlabConflict(
	dir: string,
	config: PackageManagerConfig
): Promise<string | null> {
	if (config.packageManager !== 'bun') return null
	for (const file of ['.gitlab-ci.yml', '.gitlab-ci.yaml']) {
		if (await fs.pathExists(path.join(dir, file))) {
			return `packageManager 'bun' is not supported with GitLab CI yet (${file} exists): the GitLab template is pnpm-only`
		}
	}
	return null
}
