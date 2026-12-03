import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import fs from 'fs-extra'

const execFileAsync = promisify(execFile)

/** The label that waives the check, together with a one-line reason in the body. */
export const NO_DOCS_LABEL = 'no-docs-needed'
/** `No docs needed: <reason>` on its own line in the PR body (#1060). */
const REASON_LINE = /^No docs needed: .{10,}/m
/** Conventional-commit types that release nothing, so need no docs (matches the changeset job). */
const QUIET_TYPES = /^(docs|chore|ci|test|build|style|refactor)(\([^)]*\))?:/
const FEAT_TITLE = /^feat(\([^)]*\))?!?:/
const BREAKING_TITLE = /^[a-z]+(\([^)]*\))?!:/

export type DocsCheckMode = 'warn' | 'enforce'

export interface DocsCheckInput {
	title: string
	body: string
	labels: string[]
	headRef: string
	author: string
	changedFiles: string[]
	/** `package.json` `exports` / `bin` keys that appeared or disappeared. */
	manifestChanges: string[]
	/** Exported names that appeared or disappeared in entry-point sources. */
	exportChanges: string[]
	/** CLI commands / options that appeared or disappeared. */
	cliChanges: string[]
	/** Repo documents its API from source (TypeDoc), so export changes only warn. */
	generatedApi: boolean
}

export interface DocsCheckResult {
	/** skipped: out of scope; pass: docs touched or waived; warn: soft finding only; fail: docs missing. */
	status: 'skipped' | 'pass' | 'warn' | 'fail'
	/** Hard triggers: each fails the check when no docs changed. */
	triggers: string[]
	/** Soft triggers (export changes in a generated-API repo): annotate only. */
	softTriggers: string[]
	message: string
}

/** A docs path: the docs site, README, or a SKILL.md (a skill's SKILL.md is its documentation). */
export function isDocsPath(file: string): boolean {
	return (
		/^(apps\/docs|docs)\//.test(file) ||
		/(^|\/)README\.md$/.test(file) ||
		/(^|\/)SKILL\.md$/.test(file)
	)
}

/** Skill files other than SKILL.md itself: references, scripts, assets. */
function isSkillSupportFile(file: string): boolean {
	return /(^|\/)skills\/[^/]+\//.test(file) && !/(^|\/)SKILL\.md$/.test(file)
}

export function evaluateDocsCheck(input: DocsCheckInput): DocsCheckResult {
	const skip = (message: string): DocsCheckResult => ({
		status: 'skipped',
		triggers: [],
		softTriggers: [],
		message,
	})
	const title = input.title.trim()
	if (input.headRef.startsWith('changeset-release/')) return skip('Version Packages PR')
	if (input.headRef.startsWith('dependabot/') || /^dependabot(\[bot\])?$/.test(input.author)) {
		return skip('Dependabot PR')
	}
	const breaking = BREAKING_TITLE.test(title)
	if (QUIET_TYPES.test(title) && !breaking) {
		return skip("the PR title's type needs no docs")
	}

	const triggers: string[] = []
	const softTriggers: string[] = []
	if (FEAT_TITLE.test(title)) triggers.push('title is `feat:`')
	else if (breaking) triggers.push('breaking change (`!` in the title)')
	for (const c of input.manifestChanges) triggers.push(`package.json ${c}`)
	for (const c of input.cliChanges) triggers.push(`CLI ${c}`)
	const skills = input.changedFiles.filter(isSkillSupportFile)
	if (skills.length > 0) triggers.push(`skill files changed (${skills.slice(0, 3).join(', ')})`)
	for (const c of input.exportChanges) {
		;(input.generatedApi ? softTriggers : triggers).push(`export ${c}`)
	}

	if (triggers.length === 0 && softTriggers.length === 0) {
		return skip('no feature, public API, CLI or skill change')
	}
	const docs = input.changedFiles.filter(isDocsPath)
	if (docs.length > 0) {
		return {
			status: 'pass',
			triggers,
			softTriggers,
			message: `docs updated (${docs.slice(0, 3).join(', ')}${docs.length > 3 ? ', …' : ''})`,
		}
	}
	const waived = input.labels.includes(NO_DOCS_LABEL)
	if (waived && REASON_LINE.test(input.body)) {
		return {
			status: 'pass',
			triggers,
			softTriggers,
			message: `waived by the ${NO_DOCS_LABEL} label`,
		}
	}
	if (triggers.length === 0) {
		return {
			status: 'warn',
			triggers,
			softTriggers,
			message: `export changes (${softTriggers.join('; ')}) with no docs change; this repo's API docs are generated, so this only warns`,
		}
	}
	const hint = waived
		? `The ${NO_DOCS_LABEL} label needs a body line "No docs needed: <reason of 10+ characters>".`
		: `Update the docs (apps/docs/**, docs/**, README.md or SKILL.md), or add the ${NO_DOCS_LABEL} label and a body line "No docs needed: <reason>".`
	return {
		status: 'fail',
		triggers,
		softTriggers,
		message: `This PR needs a docs update: ${triggers.join('; ')}. ${hint}`,
	}
}

// ---- change collection (git) ----

async function git(cwd: string, args: string[]): Promise<string> {
	const { stdout } = await execFileAsync('git', args, { cwd, maxBuffer: 64 * 1024 * 1024 })
	return stdout
}

/**
 * Verify `ref` resolves to a commit in `dir` (#1062). Throws a clear error
 * otherwise, so a wrong `--base` cannot be mistaken for "nothing changed".
 */
export async function assertRefResolves(dir: string, ref: string, flag: string): Promise<void> {
	try {
		await git(dir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
	} catch {
		throw new Error(
			`${flag} "${ref}" does not resolve to a commit (is it fetched? try fetch-depth: 0)`
		)
	}
}

async function showAt(cwd: string, ref: string, file: string): Promise<string | null> {
	try {
		return await git(cwd, ['show', `${ref}:${file}`])
	} catch {
		return null
	}
}

function diffSets(base: Set<string>, head: Set<string>, label: string): string[] {
	const out: string[] = []
	for (const x of head) if (!base.has(x)) out.push(`${label} added: ${x}`)
	for (const x of base) if (!head.has(x)) out.push(`${label} removed: ${x}`)
	return out
}

/** Subpath keys of `exports` and names of `bin`, as comparable strings. */
export function manifestKeys(raw: string | null): Set<string> {
	const keys = new Set<string>()
	if (!raw) return keys
	let pkg: { exports?: unknown; bin?: unknown }
	try {
		pkg = JSON.parse(raw)
	} catch {
		return keys
	}
	const exp = pkg.exports
	if (exp && typeof exp === 'object' && !Array.isArray(exp)) {
		const entries = Object.keys(exp)
		// A conditions-only map ({ import, types }) is the "." entry.
		if (entries.every((k) => !k.startsWith('.'))) keys.add('exports ".')
		else for (const k of entries) keys.add(`exports "${k}`)
	} else if (typeof exp === 'string') keys.add('exports ".')
	if (typeof pkg.bin === 'string') keys.add('bin (default)')
	else if (pkg.bin && typeof pkg.bin === 'object') {
		for (const k of Object.keys(pkg.bin)) keys.add(`bin "${k}`)
	}
	return keys
}

/**
 * Names exported by a source file: `export const|function|class|type|interface|
 * enum X`, `export { a, b as c }` and `export * from` / `export { x } from`
 * (the specifier is tracked, so a new re-exported module counts). A regex, not
 * the TS compiler API: typescript is only an optional peer of this package.
 * Re-exports are not followed into the target (a documented miss).
 */
export function exportedNames(source: string | null): Set<string> {
	const names = new Set<string>()
	if (!source) return names
	const text = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
	for (const m of text.matchAll(
		/^\s*export\s+(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:const|let|var|function\*?|class|type|interface|enum|namespace)\s+([A-Za-z_$][\w$]*)/gm
	)) {
		names.add(m[1] as string)
	}
	for (const m of text.matchAll(/^\s*export\s+(?:type\s+)?\{([^}]*)\}/gm)) {
		for (const part of (m[1] as string).split(',')) {
			const name = part
				.trim()
				.replace(/^type\s+/, '')
				.split(/\s+as\s+/)
				.pop()
			if (name) names.add(name)
		}
	}
	for (const m of text.matchAll(
		/^\s*export\s+(?:type\s+)?\*(?:\s+as\s+(\w+))?\s+from\s+['"]([^'"]+)['"]/gm
	)) {
		names.add(m[1] ? (m[1] as string) : `* from ${m[2]}`)
	}
	return names
}

/** `.command('x')` / `.option('-f, --flag')` / `.argument('<x>')` declarations. */
export function cliDeclarations(source: string | null): Set<string> {
	const out = new Set<string>()
	if (!source) return out
	for (const m of source.matchAll(
		/\.(command|option|requiredOption|alias)\(\s*(['"`])([^'"`]+)\2/g
	)) {
		out.add(
			`${m[1] === 'command' ? 'command' : m[1] === 'alias' ? 'alias' : 'option'} ${(m[3] as string).split(/\s+/).slice(0, 2).join(' ')}`
		)
	}
	return out
}

/** Source file behind a `dist/…js` path in `exports` / `bin`, e.g. dist/cli/index.js → src/cli/index.ts. */
function sourceFor(target: string): string | null {
	const m = /^\.?\/?(?:dist|lib|build)\/(.+)\.(?:m?js|d\.ts)$/.exec(target)
	return m ? `src/${m[1]}.ts` : null
}

function collectTargets(value: unknown, out: Set<string>): void {
	if (typeof value === 'string') out.add(value)
	else if (value && typeof value === 'object') {
		for (const v of Object.values(value)) collectTargets(v, out)
	}
}

/** package.json files in the repo root and `packages/*`, at a ref or the working tree. */
function manifestPaths(files: string[]): string[] {
	return files.filter((f) => f === 'package.json' || /^packages\/[^/]+\/package\.json$/.test(f))
}

export interface DocsCheckChanges {
	changedFiles: string[]
	manifestChanges: string[]
	exportChanges: string[]
	cliChanges: string[]
}

/** Diff `base..head` in `dir` into the signals {@link evaluateDocsCheck} needs. */
export async function collectChanges(
	dir: string,
	base: string,
	head: string
): Promise<DocsCheckChanges> {
	const changed = (await git(dir, ['diff', '--name-only', `${base}...${head}`]))
		.split('\n')
		.filter(Boolean)
	const manifestChanges: string[] = []
	const exportChanges: string[] = []
	const cliChanges: string[] = []

	for (const manifest of manifestPaths(changed)) {
		const [b, h] = await Promise.all([showAt(dir, base, manifest), showAt(dir, head, manifest)])
		const prefix = manifest === 'package.json' ? '' : `${path.dirname(manifest)}: `
		manifestChanges.push(
			...diffSets(manifestKeys(b), manifestKeys(h), 'entry').map((c) => `${prefix}${c}`)
		)
	}

	// Entry-point sources and CLI sources, from the head manifests (root + packages/*).
	const heads = (await git(dir, ['ls-tree', '-r', '--name-only', head])).split('\n')
	const entries = new Set<string>()
	const clis = new Set<string>()
	for (const manifest of manifestPaths(heads)) {
		const raw = await showAt(dir, head, manifest)
		if (!raw) continue
		let pkg: { exports?: unknown; bin?: unknown }
		try {
			pkg = JSON.parse(raw)
		} catch {
			continue
		}
		const root = path.dirname(manifest)
		const rel = (f: string) => (root === '.' ? f : `${root}/${f}`)
		const targets = new Set<string>()
		collectTargets(pkg.exports, targets)
		for (const t of targets) {
			const src = sourceFor(t)
			if (src) entries.add(rel(src))
		}
		const bins = new Set<string>()
		collectTargets(pkg.bin, bins)
		for (const t of bins) {
			const src = sourceFor(t)
			if (src) clis.add(rel(src))
		}
		for (const fallback of ['src/index.ts']) {
			if (heads.includes(rel(fallback))) entries.add(rel(fallback))
		}
	}
	for (const entry of entries) {
		if (!changed.includes(entry)) continue
		const [b, h] = await Promise.all([showAt(dir, base, entry), showAt(dir, head, entry)])
		exportChanges.push(...diffSets(exportedNames(b), exportedNames(h), entry))
	}
	// The CLI tree: every changed .ts under the directory of a bin source.
	const cliDirs = [...clis].map((f) => path.dirname(f))
	const cliFiles = changed.filter(
		(f) => /\.tsx?$/.test(f) && cliDirs.some((d) => f === d || f.startsWith(`${d}/`))
	)
	if (cliFiles.length > 0) {
		const [bs, hs] = [new Set<string>(), new Set<string>()]
		for (const f of cliFiles) {
			for (const x of cliDeclarations(await showAt(dir, base, f))) bs.add(x)
			for (const x of cliDeclarations(await showAt(dir, head, f))) hs.add(x)
		}
		cliChanges.push(...diffSets(bs, hs, 'declaration'))
	}
	return { changedFiles: changed, manifestChanges, exportChanges, cliChanges }
}

/** `docsCheck.generatedApi` from `.repo-tooling.json`; false when absent or unreadable. */
export async function readGeneratedApi(dir: string): Promise<boolean> {
	try {
		const lock = await fs.readJson(path.join(dir, '.repo-tooling.json'))
		return lock?.docsCheck?.generatedApi === true
	} catch {
		return false
	}
}
