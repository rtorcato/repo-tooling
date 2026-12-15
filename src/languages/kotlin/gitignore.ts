/**
 * The Kotlin / Gradle .gitignore block, shared by the `kotlin-gitignore` fixer and
 * the check that reports it (#1090).
 */
import path from 'node:path'
import fs from '../../base/safe-fs.js'

/**
 * Each artefact that must stay out of git, with the line that covers it and the
 * spellings that count. Matched per line rather than by substring: `/build` only
 * ignores the root's output, and every Gradle module has its own `build/`.
 */
const REQUIRED: ReadonlyArray<{ entry: string; covers: RegExp }> = [
	{ entry: '.gradle/', covers: /^(\*\*\/)?\/?\.gradle\/?$/ },
	{ entry: 'build/', covers: /^(\*\*\/)?build\/?$/ },
	// Machine-specific SDK paths.
	{ entry: 'local.properties', covers: /^(\*\*\/|\/)?local\.properties$/ },
	// Signing material: a committed keystore can't be taken back.
	{ entry: '*.jks', covers: /^(\*\*\/)?\*\.jks$/ },
	{ entry: '*.keystore', covers: /^(\*\*\/)?\*\.keystore$/ },
]

/** The required entries `contents` doesn't cover. */
export function missingKotlinIgnores(contents: string): string[] {
	const lines = contents.split('\n').map((line) => line.trim())
	return REQUIRED.filter(({ covers }) => !lines.some((line) => covers.test(line))).map(
		(r) => r.entry
	)
}

export async function ensureKotlinGitignore(targetDir: string): Promise<string[]> {
	const filepath = path.join(targetDir, '.gitignore')
	const existing = (await fs.pathExists(filepath)) ? await fs.readFile(filepath, 'utf-8') : ''
	const missing = missingKotlinIgnores(existing)
	if (missing.length === 0) return []

	// Append only what's absent; a project's own entries stay.
	const block = `# Kotlin / Gradle\n${missing.join('\n')}\n`
	const separator = existing === '' ? '' : existing.endsWith('\n') ? '\n' : '\n\n'
	await fs.writeFile(filepath, `${existing}${separator}${block}`)
	return ['.gitignore']
}
