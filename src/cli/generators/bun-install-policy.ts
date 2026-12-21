import path from 'node:path'
import fs from '../../base/safe-fs.js'
import { familyGlob } from './pnpm-workspace.js'

/**
 * The Bun counterparts of the pnpm settings repo-tooling manages (#314), for a
 * repo whose `packageManager` is `bun` (#1182):
 *
 * - `bunfig.toml [install]`: the isolated linker, a release-age gate and the
 *   repo's own packages exempted from it.
 * - `package.json#trustedDependencies`, which replaces pnpm's `allowBuilds`.
 *
 * `verifyDepsBeforeRun` has no Bun equivalent and is not written.
 *
 * Every write is a merge, as with `pnpm-workspace.yaml`: an existing value for a
 * key, whichever way it went, is a decision and stays.
 */
export const BUNFIG_FILE = 'bunfig.toml'

/** One day, in seconds. Matches pnpm 11's default `minimumReleaseAge`. */
const RELEASE_AGE_SECONDS = 86400

/**
 * A whole scoped npm package name: `@scope/name`, each part within npm's own
 * charset. `familyGlob` checks only the scope, and the name goes into
 * `bunfig.toml` as `"${name}"` with no escaping, so a `"`, a backslash or a
 * newline in the rest of it (a repo's own `package.json` can say anything)
 * would write a malformed or altered file. A name that does not match is
 * skipped, not escaped (#1191).
 */
const SCOPED_PACKAGE_NAME = /^@[a-z0-9-][a-z0-9._-]*\/[a-z0-9-~][a-z0-9._~-]*$/i

/**
 * Bun's `minimumReleaseAgeExcludes` takes package names (optionally with exact
 * versions), not scope globs (https://bun.com/docs/pm/cli/install), so
 * `@scope/*` as pnpm's `familyGlob` writes is not an option. The repo's own
 * scoped packages are listed by name instead: the same trade-off, for the same
 * packages, minus the ones nobody told us about. An unscoped package gets no
 * setting, as with pnpm: there is no scope to infer.
 */
export async function ownScopedPackages(
	dir: string,
	pkg: Record<string, unknown> | null
): Promise<string[]> {
	const names = new Set<string>()
	const add = (name: unknown) => {
		if (typeof name !== 'string' || name.length > 214) return
		if (familyGlob(name) && SCOPED_PACKAGE_NAME.test(name)) names.add(name)
	}
	add(pkg?.name)

	const field = pkg?.workspaces
	const declared = Array.isArray(field)
		? field
		: Array.isArray((field as { packages?: unknown } | undefined)?.packages)
			? (field as { packages: unknown[] }).packages
			: []
	for (const glob of declared) {
		if (typeof glob !== 'string' || glob.startsWith('!') || path.isAbsolute(glob)) continue
		if (glob.split(/[\\/]/).includes('..')) continue
		// `apps/*` is every child folder; anything else is taken as one folder.
		const dirs = glob.endsWith('/*')
			? await childDirs(path.join(dir, glob.slice(0, -2)))
			: [path.join(dir, glob)]
		for (const d of dirs) {
			const member = (await fs.readJson(path.join(d, 'package.json')).catch(() => null)) as {
				name?: unknown
			} | null
			add(member?.name)
		}
	}
	return [...names].sort()
}

async function childDirs(parent: string): Promise<string[]> {
	if (!(await fs.pathExists(parent))) return []
	const entries = await fs.readdir(parent, { withFileTypes: true })
	return entries.filter((e) => e.isDirectory()).map((e) => path.join(parent, e.name))
}

/** A `[table]` or `[[array]]` header line (not an array value such as `["a"]`). */
const TABLE_HEADER = /^\s*\[\[?[A-Za-z0-9_.-]+\]\]?\s*(#.*)?$/

/** The `[install]` table as line indexes: its header and the first line after its body. */
function installTable(lines: string[]): { header: number; end: number } | null {
	const header = lines.findIndex((l) => /^\s*\[install\]\s*(#.*)?$/.test(l))
	if (header === -1) return null
	let end = lines.length
	for (let i = header + 1; i < lines.length; i++) {
		if (TABLE_HEADER.test(lines[i] ?? '')) {
			end = i
			break
		}
	}
	return { header, end }
}

/** Index of the line in the `[install]` body that sets `key`, or -1. */
function keyLine(lines: string[], table: { header: number; end: number } | null, key: string) {
	if (!table) return -1
	for (let i = table.header + 1; i < table.end; i++) {
		if (new RegExp(`^\\s*${key}\\s*=`).test(lines[i] ?? '')) return i
	}
	return -1
}

/** Where a `[...]` value that starts on line `from` ends: the line holding its closing bracket. */
function arrayEnd(lines: string[], from: number, limit: number): number {
	const open = (lines[from] ?? '').indexOf('[', (lines[from] ?? '').indexOf('='))
	if (open === -1) return from
	for (let i = from; i < limit; i++) {
		const text = i === from ? (lines[i] ?? '').slice(open + 1) : (lines[i] ?? '')
		if (text.includes(']')) return i
	}
	return from
}

/** The quoted names in the array that starts on line `from`. */
function arrayNames(lines: string[], from: number, end: number): string[] {
	const text = lines
		.slice(from, end + 1)
		.map((l) => l.replace(/#.*$/, ''))
		.join('\n')
	return [...text.matchAll(/"([^"]+)"|'([^']+)'/g)].map((m) => (m[1] ?? m[2]) as string)
}

interface BunfigSetting {
	/** How doctor names the setting when it is missing. */
	label: (missingNames: string[]) => string
	key: string
	/** The names still to add for a list setting, else [] when the key is present. */
	missingNames?: (lines: string[], table: ReturnType<typeof installTable>) => string[]
	lines: string[]
}

function settingsFor(own: string[]): BunfigSetting[] {
	const settings: BunfigSetting[] = [
		{
			label: () => 'linker = "isolated"',
			key: 'linker',
			lines: [
				'# Isolated installs: a package sees only the dependencies it declares, which is',
				'# the strictest layout Bun offers.',
				'linker = "isolated"',
			],
		},
		{
			label: () => `minimumReleaseAge = ${RELEASE_AGE_SECONDS}`,
			key: 'minimumReleaseAge',
			lines: [
				'# Hold back versions published in the last day, in seconds: a typosquat or a hijacked',
				'# release is usually caught within hours.',
				`minimumReleaseAge = ${RELEASE_AGE_SECONDS}`,
			],
		},
	]
	if (own.length > 0) {
		settings.push({
			label: (missing) => `minimumReleaseAgeExcludes: ${missing.join(', ')}`,
			key: 'minimumReleaseAgeExcludes',
			missingNames: (lines, table) => {
				const at = keyLine(lines, table, 'minimumReleaseAgeExcludes')
				if (at === -1) return own
				const have = new Set(arrayNames(lines, at, arrayEnd(lines, at, table?.end ?? lines.length)))
				return own.filter((name) => !have.has(name))
			},
			lines: [
				"# Exempt this repo's own packages from the age gate, so a same-day fix in a sibling",
				'# package is installable today. Bun takes names here, not scope globs.',
				`minimumReleaseAgeExcludes = [${own.map((n) => `"${n}"`).join(', ')}]`,
			],
		})
	}
	return settings
}

/** Managed `[install]` settings absent from `toml`, named as doctor reports them. */
export function missingBunSettings(toml: string, own: string[]): string[] {
	const lines = toml.split('\n')
	const table = installTable(lines)
	const missing: string[] = []
	for (const setting of settingsFor(own)) {
		if (setting.missingNames) {
			const names = setting.missingNames(lines, table)
			if (names.length > 0) missing.push(setting.label(names))
		} else if (keyLine(lines, table, setting.key) === -1) {
			missing.push(setting.label([]))
		}
	}
	return missing
}

/** Merge every missing managed setting into `toml`, leaving existing values alone. */
export function upsertBunSettings(toml: string, own: string[]): string {
	let lines = toml.replace(/\n+$/, '').split('\n')
	if (toml.trim() === '') lines = []

	// Names missing from an array that is already there go into it.
	for (const setting of settingsFor(own)) {
		if (!setting.missingNames) continue
		const table = installTable(lines)
		const at = keyLine(lines, table, setting.key)
		if (at === -1 || !table) continue
		const names = setting.missingNames(lines, table)
		if (names.length === 0) continue
		const end = arrayEnd(lines, at, table.end)
		const quoted = names.map((n) => `"${n}"`)
		const closing = lines[end] ?? ''
		if (end > at && /^\s*\]/.test(closing)) {
			// Multi-line array: one entry per line, before the closing bracket.
			const indent = /^(\s*)\S/.exec(lines[end - 1] ?? '')?.[1] ?? '  '
			lines.splice(end, 0, ...quoted.map((q) => `${indent}${q},`))
		} else {
			const close = closing.lastIndexOf(']')
			const before = closing.slice(0, close).replace(/[\s,]+$/, '')
			const empty = before.endsWith('[')
			lines[end] = `${before}${empty ? '' : ', '}${quoted.join(', ')}${closing.slice(close)}`
		}
	}

	// Keys that are not there at all are appended to the end of the `[install]` body.
	const table = installTable(lines)
	const fresh = settingsFor(own).filter((s) => keyLine(lines, table, s.key) === -1)
	if (fresh.length === 0) return `${lines.join('\n')}\n`

	const block = fresh.flatMap((s, i) => [...(i > 0 ? [''] : []), ...s.lines])
	if (!table) {
		return `${[...lines, ...(lines.length > 0 ? [''] : []), '[install]', ...block].join('\n')}\n`
	}
	let at = table.end
	while (at > table.header + 1 && (lines[at - 1] ?? '').trim() === '') at--
	lines.splice(at, 0, ...(at > table.header + 1 ? [''] : []), ...block)
	return `${lines.join('\n')}\n`
}

/**
 * Merge the managed settings into `bunfig.toml`. Starts from the runtime
 * preset when the file does not exist, so there is one `bunfig.toml`, never two.
 * Returns the relative path if anything changed, else null.
 */
export async function ensureBunInstallPolicy(
	targetDir: string,
	pkg: Record<string, unknown> | null
): Promise<string | null> {
	const file = path.join(targetDir, BUNFIG_FILE)
	const existed = await fs.pathExists(file)
	if (!existed) {
		const { copyPreset } = await import('../utils/copy-preset.js')
		await copyPreset('bun', targetDir)
	}
	const current = await fs.readFile(file, 'utf-8')
	const next = upsertBunSettings(current, await ownScopedPackages(targetDir, pkg))
	if (next === current) return existed ? null : BUNFIG_FILE
	await fs.writeFile(file, next)
	return BUNFIG_FILE
}

/** `trustedDependencies` entries the repo needs: esbuild when a bundler pulls it in. */
function wantedTrusted(needsEsbuild: boolean): string[] {
	return needsEsbuild ? ['esbuild'] : []
}

/** The wanted `trustedDependencies` entries `pkg` does not list. */
export function missingTrustedDependencies(
	pkg: Record<string, unknown> | null,
	needsEsbuild: boolean
): string[] {
	const listed = Array.isArray(pkg?.trustedDependencies)
		? (pkg.trustedDependencies as unknown[])
		: []
	return wantedTrusted(needsEsbuild).filter((name) => !listed.includes(name))
}

/**
 * Add the wanted names to `package.json#trustedDependencies`. Bun runs a
 * dependency's install scripts only for names on this list, and a list in
 * package.json *replaces* Bun's built-in one, so existing entries are kept and
 * names are only ever added. Returns true when package.json changed.
 */
export async function ensureTrustedDependencies(
	targetDir: string,
	needsEsbuild: boolean
): Promise<boolean> {
	const pkgPath = path.join(targetDir, 'package.json')
	if (!(await fs.pathExists(pkgPath))) return false
	const pkg = (await fs.readJson(pkgPath)) as Record<string, unknown>
	const missing = missingTrustedDependencies(pkg, needsEsbuild)
	if (missing.length === 0) return false
	const listed = Array.isArray(pkg.trustedDependencies) ? (pkg.trustedDependencies as string[]) : []
	pkg.trustedDependencies = [...listed, ...missing]
	await fs.writeJson(pkgPath, pkg, { spaces: 2 })
	return true
}
