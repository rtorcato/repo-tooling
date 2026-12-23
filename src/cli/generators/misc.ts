import { execFileSync } from 'node:child_process'
import path from 'node:path'
import fs from '../../base/safe-fs.js'
import { detectPackageManagerIn, type PackageManager } from '../../base/package-manager.js'
import type { ProjectConfig } from '../commands/setup.js'

/**
 * Only used when pnpm isn't on PATH to ask. corepack requires an exact
 * `pnpm@x.y.z` — a range is rejected — so this has to be a concrete version.
 */
export const PNPM_FALLBACK_VERSION = '11.1.3'

/**
 * Only used when Bun isn't on PATH to ask. `oven-sh/setup-bun` reads
 * `package.json#packageManager` and needs an exact `bun@x.y.z`.
 */
export const BUN_FALLBACK_VERSION = '1.5.0'

const EDITORCONFIG_CONTENT = `root = true

[*]
charset = utf-8
end_of_line = lf
indent_style = tab
indent_size = 2
insert_final_newline = true
trim_trailing_whitespace = true

[*.md]
trim_trailing_whitespace = false

[*.{json,yml,yaml}]
indent_style = space
indent_size = 2

[*.sh]
indent_style = space
indent_size = 2
`

const NVMRC_CONTENT = '22\n'

const SIZE_LIMIT_CONFIG = [
	{
		name: 'package (default entry)',
		path: 'dist/index.js',
		limit: '10 kB',
	},
]

// Exports-driven size-limit config for multi-subpath libraries: one budget per
// exported subpath, computed from package.json at run time so newly added
// modules are covered automatically. The static-array form silently drifts as
// modules ship without a budget (#165). The root '.' barrel is skipped — it
// re-exports everything and grows legitimately. Tighten individual modules via
// OVERRIDES.
const SIZE_LIMIT_CJS = `const { builtinModules } = require('node:module')
const pkg = require('./package.json')

// Node built-ins never reach a consumer's bundle, and size-limit's bundler
// fails on them ("Could not resolve node:fs"), so one Node-only subpath would
// otherwise break the whole run.
const NODE_BUILTINS = builtinModules.flatMap((m) => [m, \`node:\${m}\`])

// Peer dependencies are the consumer's install, not this package's weight, and
// a subpath importing one (e.g. a vite config importing 'vite') fails to bundle.
const IGNORE = [...NODE_BUILTINS, ...Object.keys(pkg.peerDependencies || {})]

// Per-subpath budget overrides, e.g. { './clipboard': '500 B' }.
const OVERRIDES = {}
const DEFAULT_LIMIT = '10 kB'

// Resolve the ESM entry file for an exports condition (string, or an object
// with a string \`import\`, or a nested \`import.default\`).
function importPath(cond) {
  if (typeof cond === 'string') return cond
  if (cond && typeof cond === 'object') {
    if (typeof cond.import === 'string') return cond.import
    if (cond.import && typeof cond.import === 'object') return cond.import.default
  }
  return undefined
}

module.exports = Object.entries(pkg.exports || {})
  .filter(([sub]) => sub !== '.' && sub !== './package.json')
  .map(([sub, cond]) => [sub, importPath(cond)])
  // JSON exports are config presets (tsconfig, biome), not bundled code — and
  // JSONC comments fail to parse.
  .filter(([, file]) => typeof file === 'string' && !file.endsWith('.json'))
  .map(([sub, file]) => ({
    name: \`\${pkg.name}\${sub.slice(1)}\`,
    path: file.replace(/^\\.\\//, ''),
    limit: OVERRIDES[sub] || DEFAULT_LIMIT,
    ignore: IGNORE,
  }))
`

const CODEOWNERS_CONTENT = `# .github/CODEOWNERS
# Each line is a file pattern followed by one or more owners.
# Owners can be GitHub usernames (@user) or team names (@org/team).
# Order matters — the last matching pattern wins.
# See https://docs.github.com/articles/about-code-owners/
#
# Examples:
#   *              @your-username
#   /src/api/      @backend-team
#   /docs/         @docs-team @your-username
#   *.md           @docs-team

* @TODO-owner
`

export async function generateEditorConfig(targetDir: string) {
	await fs.writeFile(path.join(targetDir, '.editorconfig'), EDITORCONFIG_CONTENT)
}

export async function generateNvmrc(targetDir: string) {
	await fs.writeFile(path.join(targetDir, '.nvmrc'), NVMRC_CONTENT)
}

/**
 * The VS Code extension IDs recommended for the tools this config enables.
 * EditorConfig is always included — the baseline always writes .editorconfig.
 */
export function recommendedExtensions(config: ProjectConfig): string[] {
	const ids = new Set<string>(['EditorConfig.EditorConfig'])
	const lint = config.linting.tool
	if (lint === 'biome' || lint === 'both' || config.formatting.tool === 'biome') {
		ids.add('biomejs.biome')
	}
	if (lint === 'eslint' || lint === 'both') ids.add('dbaeumer.vscode-eslint')
	if (config.formatting.tool === 'prettier') ids.add('esbenp.prettier-vscode')
	// Vite+ runs Oxlint and Oxfmt under `vp check`, so the Oxc extension is the editor side (#897).
	if (config.oxlint || config.vitePlus) ids.add('oxc.oxc-vscode')
	if (config.testing.framework === 'vitest') ids.add('vitest.explorer')
	if (config.testing.framework === 'playwright') ids.add('ms-playwright.playwright')
	return [...ids]
}

/**
 * Emit .vscode/extensions.json recommending the editor extensions that match the
 * enabled tools. Merge-friendly: preserves any recommendations already present
 * and never clobbers a hand-authored file it can't parse as JSON (e.g. JSONC
 * with comments) — returns null in that case. Returns the written path otherwise.
 */
export async function generateVscodeExtensions(
	config: ProjectConfig,
	targetDir: string
): Promise<string | null> {
	const filepath = path.join(targetDir, '.vscode', 'extensions.json')
	let existing: string[] = []
	if (await fs.pathExists(filepath)) {
		try {
			const current = (await fs.readJson(filepath)) as { recommendations?: unknown }
			if (Array.isArray(current.recommendations)) {
				existing = current.recommendations.filter((r): r is string => typeof r === 'string')
			}
		} catch {
			return null
		}
	}
	const merged = [...new Set([...existing, ...recommendedExtensions(config)])]
	await fs.ensureDir(path.dirname(filepath))
	await fs.writeJson(filepath, { recommendations: merged }, { spaces: 2 })
	return '.vscode/extensions.json'
}

const DEFAULT_NODE_MAJOR = 22

/**
 * Resolve the authoritative Node major: an existing .nvmrc/.node-version wins,
 * else the `engines.node` floor, else the default. Used to seed .nvmrc when a
 * repo has no pin yet before pointing workflows at it.
 */
async function resolveNodeMajor(targetDir: string): Promise<number> {
	for (const candidate of ['.nvmrc', '.node-version']) {
		const p = path.join(targetDir, candidate)
		if (await fs.pathExists(p)) {
			const m = (await fs.readFile(p, 'utf-8')).trim().match(/\d+/)
			if (m) return Number.parseInt(m[0], 10)
		}
	}
	const pkgPath = path.join(targetDir, 'package.json')
	if (await fs.pathExists(pkgPath)) {
		const pkg = (await fs.readJson(pkgPath)) as Record<string, unknown>
		const node = (pkg.engines as Record<string, string> | undefined)?.node
		const m = node?.match(/\d+/)
		if (m) return Number.parseInt(m[0], 10)
	}
	return DEFAULT_NODE_MAJOR
}

// A hardcoded scalar `node-version: <major>` line (leading digit after an
// optional quote). Deliberately does NOT match matrix arrays (`[22, 24]`),
// `${{ }}` expressions, or bare `node-version:` input keys — those are left as-is.
// The lookahead leaves a CRLF line's `\r` in place, since lines come from `split('\n')`.
const NODE_VERSION_LINE = /^([ \t]*)node-version:[ \t]*['"]?\d[\w.-]*['"]?[ \t]*(?=\r?$)/

/**
 * Indexes of the workflow lines holding a hardcoded `node-version:` that is extra
 * coverage, not drift: the same job also runs `setup-node` from `node-version-file`,
 * so the pinned version is tested and this step adds another major (#892).
 *
 * ponytail: jobs found by indentation under `jobs:`, not a YAML parser.
 */
export function extraNodeVersionLines(yaml: string): Set<number> {
	const lines = yaml.split('\n')
	const extras = new Set<number>()
	const jobsAt = lines.findIndex((l) => /^jobs:\s*(#.*)?$/.test(l))
	if (jobsAt === -1) return extras
	let jobIndent: number | null = null
	let hardcoded: number[] = []
	let fromFile = false
	const endJob = () => {
		if (fromFile) for (const i of hardcoded) extras.add(i)
		hardcoded = []
		fromFile = false
	}
	for (let i = jobsAt + 1; i < lines.length; i++) {
		const line = lines[i] ?? ''
		const text = line.trimStart()
		if (text === '' || text.startsWith('#')) continue
		const indent = line.length - text.length
		if (indent === 0) break // the next top-level key ends `jobs:`
		jobIndent ??= indent
		if (indent <= jobIndent) endJob()
		if (text.startsWith('node-version-file:')) fromFile = true
		else if (/^node-version:\s*['"]?\d/.test(text)) hardcoded.push(i)
	}
	endJob()
	return extras
}

/**
 * Make .nvmrc the single Node source of truth: ensure it exists (pinned to the
 * resolved major) and rewrite hardcoded scalar `node-version:` lines in CI
 * workflows to `node-version-file: .nvmrc`. An extra version in a job that
 * already reads `node-version-file` is test coverage and is left alone.
 * Returns the files changed.
 */
export async function alignNodeVersion(targetDir: string): Promise<string[]> {
	const written: string[] = []
	const nvmrcPath = path.join(targetDir, '.nvmrc')
	if (!(await fs.pathExists(nvmrcPath))) {
		const major = await resolveNodeMajor(targetDir)
		await fs.writeFile(nvmrcPath, `${major}\n`)
		written.push('.nvmrc')
	}

	const workflowsDir = path.join(targetDir, '.github', 'workflows')
	if (await fs.pathExists(workflowsDir)) {
		const files = (await fs.readdir(workflowsDir)).filter(
			(f) => f.endsWith('.yml') || f.endsWith('.yaml')
		)
		for (const file of files) {
			const p = path.join(workflowsDir, file)
			const contents = await fs.readFile(p, 'utf-8')
			const extras = extraNodeVersionLines(contents)
			const next = contents
				.split('\n')
				.map((l, i) =>
					extras.has(i) ? l : l.replace(NODE_VERSION_LINE, '$1node-version-file: .nvmrc')
				)
				.join('\n')
			if (next !== contents) {
				await fs.writeFile(p, next)
				written.push(`.github/workflows/${file}`)
			}
		}
	}
	return written
}

export type EnsureEnginesResult = 'added' | 'already-set' | 'no-package-json'

export async function ensureEnginesNode(
	targetDir: string,
	version = '>=22'
): Promise<EnsureEnginesResult> {
	const pkgPath = path.join(targetDir, 'package.json')
	if (!(await fs.pathExists(pkgPath))) return 'no-package-json'

	const pkg = (await fs.readJson(pkgPath)) as Record<string, unknown>
	const engines = (pkg.engines as Record<string, string> | undefined) ?? {}

	if (engines.node) return 'already-set'

	pkg.engines = { ...engines, node: version }
	await fs.writeJson(pkgPath, pkg, { spaces: 2 })
	return 'added'
}

/** The pnpm this machine runs, or null when pnpm isn't on PATH. */
export function detectPnpmVersion(): string | null {
	try {
		const out = execFileSync('pnpm', ['--version'], {
			encoding: 'utf-8',
			stdio: ['ignore', 'pipe', 'ignore'],
		})
		return /^\s*(\d+\.\d+\.\d+)/.exec(out)?.[1] ?? null
	} catch {
		return null
	}
}

/** The Bun this machine runs, or null when Bun isn't on PATH. */
export function detectBunVersion(): string | null {
	try {
		const out = execFileSync('bun', ['--version'], {
			encoding: 'utf-8',
			stdio: ['ignore', 'pipe', 'ignore'],
		})
		return /^\s*(\d+\.\d+\.\d+)/.exec(out)?.[1] ?? null
	} catch {
		return null
	}
}

/** The version of `pm` this machine runs, or null when it isn't on PATH. */
export function detectPackageManagerVersion(pm: PackageManager): string | null {
	return pm === 'bun' ? detectBunVersion() : detectPnpmVersion()
}

/** What goes after `<pm>@` in `package.json#packageManager`: the detected version, else a fallback. */
export function packageManagerPinVersion(pm: PackageManager): string {
	return (
		detectPackageManagerVersion(pm) ?? (pm === 'bun' ? BUN_FALLBACK_VERSION : PNPM_FALLBACK_VERSION)
	)
}

/**
 * True when some workflow runs `pnpm/action-setup` with no `version:` input —
 * the only case where the action needs `packageManager` to resolve pnpm (#779).
 * A step runs from its `- ` line to the next line indented no deeper.
 */
export async function pnpmSetupNeedsVersion(targetDir: string): Promise<boolean> {
	const dir = path.join(targetDir, '.github', 'workflows')
	if (!(await fs.pathExists(dir))) return false
	for (const f of await fs.readdir(dir)) {
		if (!/\.ya?ml$/.test(f)) continue
		const lines = (await fs.readFile(path.join(dir, f), 'utf-8')).split('\n')
		const at = (i: number) => lines[i] ?? ''
		for (let i = 0; i < lines.length; i++) {
			if (!/^\s*(-\s+)?uses:\s*['"]?pnpm\/action-setup@/.test(at(i))) continue
			let start = i
			while (start > 0 && !/^\s*-\s/.test(at(start))) start--
			const indent = at(start).search(/\S/)
			let hasVersion = false
			for (let j = start + 1; j < lines.length; j++) {
				if (at(j).trim() === '') continue
				if (at(j).search(/\S/) <= indent) break
				if (/^\s*version:/.test(at(j))) hasVersion = true
			}
			if (!hasVersion) return true
		}
	}
	return false
}

/**
 * Pin `packageManager` so `pnpm/action-setup` has a version to resolve (#364).
 *
 * The generated workflow uses `pnpm/action-setup` with no `version:` input,
 * which is correct *provided* something declares the version. Nothing in the
 * `fix` path did, so every scaffolded pipeline died at setup with "No pnpm
 * version is specified" — before a single check ran.
 *
 * The value is detected from the pnpm actually running, not hardcoded: this is
 * a public CLI and a baked-in version would pin strangers' repos to whatever
 * was current when this file was last touched. `PNPM_FALLBACK_VERSION` is only
 * for a machine with no pnpm on PATH, and corepack will fetch it either way.
 *
 * With `pm` 'bun' it pins `bun@x.y.z` instead, which `oven-sh/setup-bun` reads (#1181).
 *
 * @returns 'added' | 'already-set' | 'no-package-json'
 */
export async function ensurePackageManager(
	targetDir: string,
	version?: string,
	pm: PackageManager = 'pnpm'
): Promise<EnsureEnginesResult> {
	const pkgPath = path.join(targetDir, 'package.json')
	if (!(await fs.pathExists(pkgPath))) return 'no-package-json'

	const pkg = (await fs.readJson(pkgPath)) as Record<string, unknown>
	if (typeof pkg.packageManager === 'string' && pkg.packageManager.trim() !== '') {
		return 'already-set'
	}

	pkg.packageManager = `${pm}@${version ?? packageManagerPinVersion(pm)}`
	await fs.writeJson(pkgPath, pkg, { spaces: 2 })
	return 'added'
}

/**
 * Build a knip config whose `entry` matches the project's build model, read
 * from package.json `exports`:
 *   - >1 public subpath export  → per-file/multi-entry lib (e.g. react-common,
 *     whose build makes every src module its own entry). Every file is a public
 *     entry, so `entry` covers all of src — flagging none as "unused files"
 *     while still catching unused exports and dependencies.
 *   - single root barrel / no exports → narrow `src/index` entry so knip can
 *     trace and flag genuinely unreachable modules.
 * `.tsx` is included so React libraries aren't silently skipped.
 */
/**
 * Extract package globs from a pnpm-workspace.yaml `packages:` list without a
 * YAML dependency. Matches `- 'apps/*'` / `- "apps/*"` / `- apps/*` entries
 * under the `packages:` key, stopping at the next top-level key.
 */
export function parseWorkspacePackages(yaml: string): string[] {
	const globs: string[] = []
	let inPackages = false
	for (const line of yaml.split('\n')) {
		if (/^packages:\s*$/.test(line)) {
			inPackages = true
			continue
		}
		if (!inPackages) continue
		const item = line.match(/^\s*-\s*['"]?([^'"#]+?)['"]?\s*$/)
		if (item?.[1]) {
			globs.push(item[1].trim())
			continue
		}
		if (/^\S/.test(line)) break // a new top-level key ends the list
	}
	return globs
}

async function buildKnipConfig(targetDir: string, pm: PackageManager | null) {
	const pkgPath = path.join(targetDir, 'package.json')
	let multiEntry = false
	if (await fs.pathExists(pkgPath)) {
		const pkg = (await fs.readJson(pkgPath)) as { exports?: unknown }
		if (pkg.exports && typeof pkg.exports === 'object') {
			const subpaths = Object.keys(pkg.exports).filter(
				(k) => k.startsWith('.') && k !== './package.json'
			)
			multiEntry = subpaths.length > 1
		}
	}

	const $schema = 'https://unpkg.com/knip@6/schema.json'
	const entry = multiEntry ? ['src/**/*.{ts,tsx}'] : ['src/index.{ts,tsx}']
	const project = ['src/**/*.{ts,tsx}']

	// In a pnpm workspace, the flat entry/project form makes `knip` mis-analyze
	// the sub-packages (it treats the whole repo as one package). Emit the
	// `workspaces` form instead: the root keeps the build-model globs, and each
	// declared package glob gets `{}` so knip auto-detects its entries.
	const wsPath = path.join(targetDir, 'pnpm-workspace.yaml')
	if (await fs.pathExists(wsPath)) {
		const workspaces: Record<string, unknown> = { '.': { entry, project } }
		for (const glob of parseWorkspacePackages(await fs.readFile(wsPath, 'utf-8'))) {
			// `.` is the root entry above, listed for Changesets.
			if (glob !== '.') workspaces[glob] = {}
		}
		return { $schema, workspaces }
	}

	// Bun keeps its workspaces in package.json rather than a workspace file (#1181).
	if (pm === 'bun' && (await fs.pathExists(pkgPath))) {
		const { workspaces: declared } = (await fs.readJson(pkgPath)) as { workspaces?: unknown }
		const globs = (Array.isArray(declared) ? declared : []).filter(
			(g): g is string => typeof g === 'string'
		)
		if (globs.length > 0) {
			const workspaces: Record<string, unknown> = { '.': { entry, project } }
			// `.` is the root entry above, listed for Changesets.
			for (const glob of globs) if (glob !== '.') workspaces[glob] = {}
			return { $schema, workspaces }
		}
	}

	return { $schema, entry, project }
}

/** `pm` is what the caller already knows (setup); without it the directory says. */
export async function generateKnipConfig(targetDir: string, pm?: PackageManager | null) {
	const resolved = pm === undefined ? await detectPackageManagerIn(targetDir) : pm
	const config = await buildKnipConfig(targetDir, resolved)
	await fs.writeJson(path.join(targetDir, 'knip.json'), config, { spaces: 2 })
}

/**
 * Scaffold a size-limit budget. Multi-subpath libraries (≥1 subpath export
 * beyond the root barrel) get an exports-driven `.size-limit.cjs` that emits one
 * budget per subpath from package.json at run time — so new modules are covered
 * automatically. Everything else gets a static `.size-limit.json` for the root
 * bundle. Returns the written filename.
 */
export async function generateSizeLimitConfig(targetDir: string): Promise<string> {
	const pkgPath = path.join(targetDir, 'package.json')
	let subpathCount = 0
	if (await fs.pathExists(pkgPath)) {
		const pkg = (await fs.readJson(pkgPath)) as { exports?: unknown }
		if (pkg.exports && typeof pkg.exports === 'object') {
			subpathCount = Object.keys(pkg.exports).filter(
				(k) => k.startsWith('./') && k !== './package.json'
			).length
		}
	}

	if (subpathCount >= 1) {
		await fs.writeFile(path.join(targetDir, '.size-limit.cjs'), SIZE_LIMIT_CJS)
		return '.size-limit.cjs'
	}
	await fs.writeJson(path.join(targetDir, '.size-limit.json'), SIZE_LIMIT_CONFIG, { spaces: 2 })
	return '.size-limit.json'
}

export async function generateCodeowners(targetDir: string): Promise<string> {
	const filepath = path.join(targetDir, '.github', 'CODEOWNERS')
	await fs.ensureDir(path.dirname(filepath))
	await fs.writeFile(filepath, CODEOWNERS_CONTENT)
	return '.github/CODEOWNERS'
}

export async function generateMiscBaseline(targetDir: string, pm?: PackageManager | null) {
	await generateEditorConfig(targetDir)
	await generateNvmrc(targetDir)
	await ensureEnginesNode(targetDir)
	await generateKnipConfig(targetDir, pm)
}
