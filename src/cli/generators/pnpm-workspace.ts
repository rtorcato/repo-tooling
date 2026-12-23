import path from 'node:path'
import fs from '../../base/safe-fs.js'

/**
 * Since pnpm 10, repo-wide settings live in `pnpm-workspace.yaml` rather than
 * `.npmrc` — for single-package repos too, not just workspaces. These are the
 * family-wide settings that otherwise get hand-copied and drift (#314).
 *
 * Every write here is a merge: `pnpm-workspace.yaml` also carries the repo's own
 * `packages:` globs and hand-vetted `allowBuilds` entries, so nothing is
 * rewritten and no existing value is overridden.
 */
export const WORKSPACE_FILE = 'pnpm-workspace.yaml'

/** The file's contents for editing: a byte-order mark would hide the first key. */
export async function readWorkspaceYaml(file: string): Promise<string> {
	return (await fs.readFile(file, 'utf-8')).replace(/^\uFEFF/, '')
}

/**
 * pnpm's `minimumReleaseAge` cutoff holds back freshly published versions —
 * good against a typosquat or a hijacked account, but it also stalls every
 * consumer of a same-day fix in a sibling package for 24h. Exempting the
 * repo's *own* scope trades that off only for packages it already publishes.
 *
 * Derived from the consuming package's name rather than hardcoded: this is a
 * public CLI, and writing one organisation's scope into a stranger's config
 * would loosen a supply-chain guard for packages they neither use nor chose.
 * An unscoped package gets no such setting at all — there is no "family" to
 * infer, and guessing one would be worse than leaving it alone.
 *
 * One glob covers a whole scope: pnpm matches these entries with
 * `@pnpm/config.matcher`, so there's no package list to keep in sync.
 *
 * The scope is matched against npm's own name charset, not just "anything up
 * to the slash": the name comes verbatim from a pre-existing `package.json`
 * and is never validated as an npm name on the way here, so a scope of a lone
 * wildcard would otherwise be taken as a glob and exempt every scoped package
 * from the release-age delay. An unparseable scope gets no setting at all.
 */
export function familyGlob(packageName: unknown): string | null {
	const name = typeof packageName === 'string' ? packageName : ''
	const scope = /^(@[a-z0-9-][a-z0-9._-]*)\//i.exec(name)?.[1]
	return scope ? `${scope}/*` : null
}

/** Bundlers that pull in esbuild, whose install script pnpm 11 refuses to run unapproved. */
const ESBUILD_BUNDLERS = ['esbuild', 'tsup', 'vite']

/** True when the repo depends on a bundler that drags esbuild in. */
export function dependsOnEsbuild(deps: Record<string, string>): boolean {
	return ESBUILD_BUNDLERS.some((name) => name in deps)
}

/**
 * The lines of a top-level YAML block, e.g. everything indented under
 * `allowBuilds:`. Returns null when the key isn't present at all. Hand-rolled
 * because adding a YAML parser to a 5-dependency CLI to read three keys isn't
 * worth it — and the same shape is already parsed this way in `misc.ts`.
 */
function section(yaml: string, key: string): string[] | null {
	const lines = yaml.split('\n')
	const start = lines.findIndex((line) => line.startsWith(`${key}:`))
	if (start === -1) return null
	const body: string[] = []
	for (const line of lines.slice(start + 1)) {
		if (/^\S/.test(line)) break // a new top-level key ends the block
		body.push(line)
	}
	return body
}

interface Setting {
	/** How doctor names this setting when it's missing. */
	label: string
	satisfied: (yaml: string) => boolean
	/** Merged in when absent: appended as a new block, or inserted under an existing key. */
	key: string
	block: string
	item: string
}

/**
 * The managed settings for one repo. A function rather than a constant because
 * the release-age exemption is scope-derived, and a repo with no scope to
 * derive doesn't get that setting at all.
 */
function settingsFor(glob: string | null, yaml: string, needsEsbuild: boolean): Setting[] {
	const builds = allowBuildsSetting(yaml, needsEsbuild)
	return [...BASE_SETTINGS, ...(builds ? [builds] : []), ...(glob ? [releaseAgeSetting(glob)] : [])]
}

function releaseAgeSetting(glob: string): Setting {
	return {
		label: `minimumReleaseAgeExclude: ${glob}`,
		satisfied: (yaml) =>
			(section(yaml, 'minimumReleaseAgeExclude') ?? []).some((l) => l.includes(glob)),
		key: 'minimumReleaseAgeExclude',
		block: `# Exempt this package's own scope from pnpm's minimumReleaseAge cutoff, so a
# same-day fix in a sibling package is installable today rather than tomorrow.
minimumReleaseAgeExclude:
  - '${glob}'
`,
		item: `  - '${glob}'`,
	}
}

const BASE_SETTINGS: Setting[] = [
	{
		label: 'verifyDepsBeforeRun: false',
		// Any explicit value counts — a repo that deliberately opted into
		// verification shouldn't be nagged back to the family default.
		satisfied: (yaml) => /^verifyDepsBeforeRun:/m.test(yaml),
		key: 'verifyDepsBeforeRun',
		block: `# Don't re-verify node_modules on every script run — the check costs a
# second per invocation and CI installs with --frozen-lockfile anyway.
verifyDepsBeforeRun: false
`,
		item: '',
	},
]

/** A YAML scalar used as a map key: quoted unless it is plainly safe bare. */
function asKey(name: string): string {
	return /^[a-z0-9][a-z0-9._-]*$/i.test(name) ? name : `'${name}'`
}

/** Package names listed under `onlyBuiltDependencies:`, quotes stripped. */
function onlyBuiltDependencies(yaml: string): string[] {
	return (section(yaml, 'onlyBuiltDependencies') ?? [])
		.map((line) => /^\s+-\s*['"]?([^'"\s#]+)/.exec(line)?.[1])
		.filter((name): name is string => Boolean(name))
}

/** True when `name` already carries a decision under `allowBuilds:`. */
function approved(yaml: string, name: string): boolean {
	const key = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
	return (section(yaml, 'allowBuilds') ?? []).some((l) =>
		new RegExp(`^\\s*['"]?${key}['"]?\\s*:`).test(l)
	)
}

/**
 * pnpm 11 reads build approvals from `allowBuilds` and ignores the older
 * `onlyBuiltDependencies` list, so that list is *mirrored* into the map rather
 * than replaced by a fixed baseline: writing only `esbuild: true` over a file
 * that already approved more packages would narrow the allowlist and break the
 * install on the very pnpm version the map exists for (#588). Null when there
 * is nothing to approve.
 */
function allowBuildsSetting(yaml: string, needsEsbuild: boolean): Setting | null {
	const packages = [
		...new Set([...(needsEsbuild ? ['esbuild'] : []), ...onlyBuiltDependencies(yaml)]),
	]
	if (packages.length === 0) return null
	const entry = (name: string) => `  ${asKey(name)}: true`
	return {
		label: `allowBuilds: ${packages.join(', ')}`,
		satisfied: (y) => packages.every((name) => approved(y, name)),
		key: 'allowBuilds',
		block: `# pnpm 11 reads build-script approvals from this map, not the older
# onlyBuiltDependencies list, and fails the install outright without them.
allowBuilds:
${packages.map(entry).join('\n')}
`,
		// Only the undecided ones — a hand-vetted `false` is a decision and stays.
		item: packages
			.filter((name) => !approved(yaml, name))
			.map(entry)
			.join('\n'),
	}
}

/** Managed settings absent from `yaml`, named as doctor reports them. */
export function missingPnpmSettings(
	yaml: string,
	needsEsbuild: boolean,
	glob: string | null
): string[] {
	return settingsFor(glob, yaml, needsEsbuild)
		.filter((s) => !s.satisfied(yaml))
		.map((s) => s.label)
}

/** What follows `key:` on its own line, comment aside: non-empty for `key: {}`. */
function inlineValue(yaml: string, key: string): string {
	const line = yaml.split('\n').find((l) => l.startsWith(`${key}:`)) ?? ''
	return line
		.slice(key.length + 1)
		.replace(/(^|\s)#.*/, '')
		.trim()
}

/**
 * Insert `item` directly under an existing `key:` line, keeping the rest
 * untouched: the block's own indent and line endings are copied, since mixing
 * two indents is invalid YAML. An inline `key: {…}` is returned unchanged, as
 * an indented line under it would be invalid too.
 */
function insertUnder(yaml: string, key: string, item: string): string {
	if (inlineValue(yaml, key)) return yaml
	const eol = yaml.includes('\r\n') ? '\r\n' : '\n'
	const lines = yaml.split(/\r?\n/)
	const at = lines.findIndex((line) => line.startsWith(`${key}:`))
	const first = lines.slice(at + 1).find((l) => !/^\s*(#|$)/.test(l))
	// Indented, or a flush-left list; anything else means the block is empty.
	const indent = /^(\s+|(?=- ))/.exec(first ?? '')?.[1]
	const items = item.split('\n')
	lines.splice(at + 1, 0, ...(indent === undefined ? items : items.map((l) => indent + l.trim())))
	return lines.join(eol)
}

/**
 * The build-script decisions a Docusaurus site needs under pnpm 11 (#663): it
 * pulls in all four, and an undecided one fails the install. core-js's
 * postinstall is only a banner, so it is declined; esbuild and sharp compile.
 */
export const DOCS_SITE_BUILDS: Record<string, boolean> = {
	'core-js': false,
	'core-js-pure': false,
	esbuild: true,
	sharp: true,
}

/**
 * Merge `builds` into the `allowBuilds:` map, adding only the packages that
 * carry no decision yet — an existing value, whichever way it went, stays.
 */
export function mergeAllowBuilds(yaml: string, builds: Record<string, boolean>): string {
	const entries = Object.entries(builds)
		.filter(([name]) => !approved(yaml, name))
		.map(([name, allow]) => `  ${asKey(name)}: ${allow}`)
		.join('\n')
	if (!entries) return yaml
	if (section(yaml, 'allowBuilds')) return insertUnder(yaml, 'allowBuilds', entries)
	return appendBlock(yaml, `allowBuilds:\n${entries}\n`)
}

/** Merge every missing managed setting into `yaml` and return the new contents. */
export function upsertPnpmSettings(
	yaml: string,
	needsEsbuild: boolean,
	glob: string | null
): string {
	return settingsFor(glob, yaml, needsEsbuild).reduce(mergeSetting, yaml)
}

function mergeSetting(yaml: string, setting: Setting): string {
	if (setting.satisfied(yaml)) return yaml
	if (setting.item && section(yaml, setting.key))
		return insertUnder(yaml, setting.key, setting.item)
	return appendBlock(yaml, setting.block)
}

/** `block` as a new top-level key at the end, in the file's own line endings. */
function appendBlock(yaml: string, block: string): string {
	const eol = yaml.includes('\r\n') ? '\r\n' : '\n'
	return `${yaml.replace(/(\r?\n)*$/, eol)}${eol}${block.replace(/\n/g, eol)}`
}

/**
 * The esbuild build approval, for a fixer that adds esbuild and owns no other
 * setting. Any `onlyBuiltDependencies` entries are copied into `allowBuilds`
 * with it, since writing `esbuild` alone would narrow the allowlist (#588).
 * Returns null when `allowBuilds` is written inline without a
 * decision on esbuild, which this doesn't edit.
 */
export function approveEsbuild(yaml: string): string | null {
	const inline = inlineValue(yaml, 'allowBuilds')
	if (inline) return /\besbuild\b/.test(inline) ? yaml : null
	const setting = allowBuildsSetting(yaml, true)
	return setting ? mergeSetting(yaml, setting) : yaml
}

/**
 * Merge the managed pnpm settings into `pnpm-workspace.yaml`, creating it when
 * absent. Returns the relative path if anything changed, else null.
 */
export async function ensurePnpmSettings(
	targetDir: string,
	needsEsbuild: boolean,
	glob: string | null
): Promise<string | null> {
	const file = path.join(targetDir, WORKSPACE_FILE)
	const current = (await fs.pathExists(file)) ? await readWorkspaceYaml(file) : ''
	const next = upsertPnpmSettings(current, needsEsbuild, glob)
	if (next === current) return null
	await fs.writeFile(file, next.replace(/^\n+/, ''))
	return WORKSPACE_FILE
}
