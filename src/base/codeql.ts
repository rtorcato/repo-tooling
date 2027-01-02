import path from 'node:path'
import { FixerAbort } from './fixer-abort.js'
import { isReadableFile, scanWorkflows } from './workflows.js'
import fs from 'fs-extra'
import { besideManifests, dependabotEcosystemFor } from '../cli/generators/security.js'

/** CodeQL language for each Dependabot ecosystem that can sit beside the repo's own. */
const ECOSYSTEM_CODEQL: Record<string, string> = {
	npm: 'javascript-typescript',
	bun: 'javascript-typescript',
	gomod: 'go',
	cargo: 'rust',
}

/**
 * The repo's CodeQL languages: its module's, plus the language of a second
 * manifest at the root (#1142). The audit picks one language for a
 * `package.json` + `go.mod` or `Cargo.toml` repo, so a matrix built from that
 * module alone never scans the other half. Uses the same detection Dependabot
 * does (`besideManifests`), so the two cover the same code.
 *
 * An empty list stays empty: CodeQL has no analyzer for the repo's language
 * (Perl) or there is none, and a matrix of only the side language would be
 * guesswork.
 */
export async function codeqlLanguagesFor(
	dir: string,
	languages: readonly string[]
): Promise<string[]> {
	if (languages.length === 0) return []
	const beside = await besideManifests(dir, await dependabotEcosystemFor(dir))
	const extra = beside.flatMap((ecosystem) => ECOSYSTEM_CODEQL[ecosystem] ?? [])
	return [...new Set([...languages, ...extra])]
}

/** Spellings CodeQL accepts for one analyzer, so `javascript` counts as `javascript-typescript`. */
const ALIASES: Record<string, readonly string[]> = {
	'javascript-typescript': ['javascript-typescript', 'javascript', 'typescript'],
	'java-kotlin': ['java-kotlin', 'java', 'kotlin'],
}

const aliasesOf = (language: string) => ALIASES[language] ?? [language]

/** The workflow that runs CodeQL: `codeql.yml` / `.yaml`, else any workflow using the action. */
export async function findCodeQLWorkflow(
	dir: string
): Promise<{ file: string; content: string } | null> {
	const workflowsDir = path.join(dir, '.github', 'workflows')
	for (const candidate of ['codeql.yml', 'codeql.yaml']) {
		const file = path.join(workflowsDir, candidate)
		if (await isReadableFile(file)) return { file, content: await fs.readFile(file, 'utf-8') }
	}
	const { files, hidden } = await scanWorkflows(workflowsDir).catch(() => ({
		files: [] as string[],
		hidden: false,
	}))
	for (const name of files) {
		const file = path.join(workflowsDir, name)
		const content = await fs.readFile(file, 'utf-8')
		if (/github\/codeql-action/.test(content)) return { file, content }
	}
	// Not "none": `fix codeql` would add a second workflow beside an unread one.
	if (hidden)
		throw new FixerAbort(
			'workflow-unreadable',
			"a file in .github/workflows can't be read, so cannot tell whether one already runs CodeQL",
			'Make every workflow readable, then re-run'
		)
	return null
}

/** `language: [a, b]` on the matrix, as written by `renderCodeQLWorkflow`. */
const INLINE_MATRIX = /^(\s*language:\s*\[)([^\]\n]*)(\])/m
/** `language:` over a `- a` / `- b` block list. */
const BLOCK_MATRIX = /^\s*language:[ \t]*\n((?:[ \t]*-[ \t]*\S+[ \t]*\n?)+)/m
/** `languages: a, b` on the init step. A `${{ matrix.language }}` reference never matches. */
const STEP_LANGUAGES =
	/^\s*languages:[ \t]*([A-Za-z][\w-]*(?:[ \t]*,[ \t]*[A-Za-z][\w-]*)*)[ \t]*$/m

const split = (list: string) =>
	list
		.split(',')
		.map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
		.filter(Boolean)

/**
 * Languages a workflow declares to scan, or null when it declares none
 * (default setup, an autodetecting `languages:` omitted, or a shape this does
 * not read). Null is "can't tell", never "missing": a workflow we can't parse
 * must not be reported as lacking a language.
 */
export function declaredCodeQLLanguages(content: string): string[] | null {
	const inline = INLINE_MATRIX.exec(content)
	if (inline) return split(inline[2] ?? '')
	const block = BLOCK_MATRIX.exec(content)
	if (block) {
		return (block[1] ?? '')
			.split('\n')
			.map((l) =>
				l
					.replace(/^\s*-\s*/, '')
					.trim()
					.replace(/^['"]|['"]$/g, '')
			)
			.filter(Boolean)
	}
	const step = STEP_LANGUAGES.exec(content)
	return step ? split(step[1] ?? '') : null
}

/** Wanted languages a workflow that declares a list does not scan. */
export function missingCodeQLLanguages(content: string, wanted: readonly string[]): string[] {
	const declared = declaredCodeQLLanguages(content)
	if (!declared) return []
	const have = new Set(declared)
	return wanted.filter((language) => !aliasesOf(language).some((alias) => have.has(alias)))
}

/**
 * The workflow with `languages` added to its inline matrix, every language it
 * already scans kept (#1142). Null when the matrix isn't the inline form, so
 * the caller leaves the file alone rather than guess at its structure.
 */
export function addCodeQLLanguages(content: string, languages: readonly string[]): string | null {
	const match = INLINE_MATRIX.exec(content)
	if (!match) return null
	const merged = [...split(match[2] ?? ''), ...languages]
	return content.replace(
		INLINE_MATRIX,
		(_all, open, _list, close) => `${open}${merged.join(', ')}${close}`
	)
}
