import path from 'node:path'
import fs from 'fs-extra'

export type DetectedLanguage =
	| 'js'
	| 'swift'
	| 'perl'
	| 'python'
	| 'go'
	| 'kotlin'
	| 'rust'
	| 'unknown'

/**
 * Marker files that identify a repo's language, checked in order — first match
 * wins. One language per repo root; multi-language monorepos stay out of scope
 * (#139, reaffirmed in #317 — the audit is root-only, but says so via
 * `detectNestedLanguages`). A dir with no marker → 'unknown' (base checks only).
 *
 * One exception to the order: `Package.swift`, `go.mod`, `Cargo.toml` or a Gradle
 * Kotlin script beats a `package.json` that ships no JS (no
 * `main`/`exports`/`bin`) — a Swift package, Go module, Rust crate or Gradle
 * build whose root `package.json` only drives its docs site or tooling keeps its
 * own language (#633, #1090, #1093, #1095).
 * With no `package.json` at all, a Gradle script gets no priority: a Python or
 * Perl repo with one keeps its language.
 *
 * Beside a `go.mod` or `Cargo.toml`, a `package.json` that depends on an app
 * framework is a JS app with a native backend and stays JS (#1102, #1095). Where
 * the guess is wrong, the lockfile's `language: "js"`, `"go"` or `"rust"`
 * settles it.
 */
const GRADLE_MARKERS = ['settings.gradle.kts', 'build.gradle.kts'] as const

const MARKERS: ReadonlyArray<[DetectedLanguage, readonly string[]]> = [
	['js', ['package.json']],
	['swift', ['Package.swift']],
	['perl', ['cpanfile', 'Makefile.PL', 'dist.ini']],
	['python', ['pyproject.toml', 'setup.py']],
	['go', ['go.mod']],
	['kotlin', GRADLE_MARKERS],
	['rust', ['Cargo.toml']],
]

/** A private app has no `main`/`exports`/`bin`; its framework is what says it ships JS. */
const APP_FRAMEWORKS = [
	'next',
	'vite',
	'nuxt',
	'astro',
	'@sveltejs/kit',
	'@angular/core',
	'@remix-run/dev',
	'@react-router/dev',
	'react-scripts',
]

async function isJsAppBesideNative(dir: string): Promise<boolean> {
	const native = await Promise.all(
		['go.mod', 'Cargo.toml'].map((marker) => fs.pathExists(path.join(dir, marker)))
	)
	if (!native.includes(true)) return false
	const pkg = await fs.readJson(path.join(dir, 'package.json')).catch(() => null)
	const dependencies = { ...pkg?.dependencies, ...pkg?.devDependencies }
	return APP_FRAMEWORKS.some((name) => name in dependencies)
}

/** True when `package.json` declares a JS entry point — the repo ships JS, not just tooling. */
async function shipsJs(dir: string): Promise<boolean> {
	const pkg = await fs.readJson(path.join(dir, 'package.json')).catch(() => null)
	return Boolean(pkg && (pkg.main || pkg.exports || pkg.bin))
}

/**
 * The language the repo's lockfile declares, or undefined. Read raw rather than
 * through `readLockfile`, which imports this module's callers.
 */
async function declaredLanguage(dir: string): Promise<string | undefined> {
	const raw = await fs.readJson(path.join(dir, '.repo-tooling.json')).catch(() => null)
	return (raw?.record?.config ?? raw?.config)?.language
}

/**
 * True for `language: "none"` (#1010): a shell or Docker repo saying it has no
 * language stack. That declaration beats any marker, so a stray `package.json`
 * for a docs site doesn't pull in the JS suite.
 */
async function declaresNoLanguage(dir: string): Promise<boolean> {
	return (await declaredLanguage(dir)) === 'none'
}

export async function detectLanguage(dir: string): Promise<DetectedLanguage> {
	const declared = await declaredLanguage(dir)
	if (declared === 'none') return 'unknown'
	// The ones that share a root often enough to need a say (#1102), and only while
	// their manifest is there to back it.
	if (declared === 'js' || declared === 'go' || declared === 'rust') {
		const manifest = { js: 'package.json', go: 'go.mod', rust: 'Cargo.toml' }[declared]
		if (await fs.pathExists(path.join(dir, manifest))) return declared
	}
	if (!(await shipsJs(dir)) && !(await isJsAppBesideNative(dir))) {
		for (const [language, marker] of [
			['swift', 'Package.swift'],
			['go', 'go.mod'],
			['rust', 'Cargo.toml'],
		] as const) {
			if (await fs.pathExists(path.join(dir, marker))) return language
		}
		if (await fs.pathExists(path.join(dir, 'package.json'))) {
			for (const marker of GRADLE_MARKERS) {
				if (await fs.pathExists(path.join(dir, marker))) return 'kotlin'
			}
		}
	}
	for (const [language, candidates] of MARKERS) {
		for (const candidate of candidates) {
			if (await fs.pathExists(path.join(dir, candidate))) return language
		}
	}
	return 'unknown'
}

/**
 * The language doctor/fix audit a repo as. Like `detectLanguage`, except a fresh
 * dir — nothing but dotfiles (`.git`, the lockfile) — is audited as JS, the
 * default `setup` scaffolds, so its full suite shows what is still to come. A
 * dir with real content and no marker (C++, Ruby, a README) stays 'unknown' and
 * gets the base checks only (#632).
 */
export async function detectAuditLanguage(dir: string): Promise<DetectedLanguage> {
	const language = await detectLanguage(dir)
	if (language !== 'unknown') return language
	// Declared `none`: audit the base suite, never the fresh-dir JS default.
	if (await declaresNoLanguage(dir)) return 'unknown'
	return (await onlyDotfiles(dir)) ? 'js' : 'unknown'
}

async function onlyDotfiles(dir: string): Promise<boolean> {
	const entries = await fs.readdir(dir).catch(() => [])
	return entries.every((entry) => entry.startsWith('.'))
}

/**
 * True for a dir with nothing in it but dotfiles (`.git`, the lockfile) — a
 * project `setup` hasn't scaffolded yet. `fix` refuses there, and doctor points
 * at `setup`, because piecemeal fixers can't create a project (#827).
 */
export async function isFreshDir(dir: string): Promise<boolean> {
	return (
		(await detectLanguage(dir)) === 'unknown' &&
		!(await declaresNoLanguage(dir)) &&
		(await onlyDotfiles(dir))
	)
}

/** Never worth descending into, and expensive when we do. */
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'target', 'vendor', '.build'])

/**
 * Sub-project dirs whose language marker disagrees with the root's, as
 * `{ dir, language }` sorted by dir. Depth-2 scan — enough for the shapes that
 * exist (`apps/docs`, `packages/*`, a top-level `docs/`) and cheap enough to run
 * on every doctor.
 *
 * Deliberately *not* driven by the workspace manifest: the case #317 is about is
 * a Swift or Perl root with a JS docs app, and such a repo has no
 * `pnpm-workspace.yaml` to read. Walking the tree finds it either way, and needs
 * no glob dependency.
 */
export async function detectNestedLanguages(
	dir: string,
	rootLanguage: DetectedLanguage
): Promise<Array<{ dir: string; language: DetectedLanguage }>> {
	const found: Array<{ dir: string; language: DetectedLanguage }> = []

	const scan = async (relative: string, depth: number): Promise<void> => {
		let entries: string[]
		try {
			entries = await fs.readdir(path.join(dir, relative))
		} catch {
			return // unreadable dir is the caller's problem, not the audit's
		}
		for (const entry of entries) {
			if (entry.startsWith('.') || SKIP_DIRS.has(entry)) continue
			const child = relative ? `${relative}/${entry}` : entry
			if (!(await fs.stat(path.join(dir, child)).catch(() => null))?.isDirectory()) continue
			const language = await detectLanguage(path.join(dir, child))
			if (language !== 'unknown' && language !== rootLanguage) {
				found.push({ dir: child, language })
				continue // a package's own subdirs belong to it, not to the root
			}
			if (depth > 1) await scan(child, depth - 1)
		}
	}

	await scan('', 2)
	return found.sort((a, b) => a.dir.localeCompare(b.dir))
}
