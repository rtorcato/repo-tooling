/**
 * The Rust .gitignore entry, shared by the `rust-gitignore` fixer and the check
 * that reports it.
 */
import path from 'node:path'
import fs from '../../base/safe-fs.js'

const RUST_GITIGNORE_BLOCK = `# Cargo build output
/target/
`

/** A line, not a substring: `targets.json` and `!target/keep` don't count. */
export function ignoresTarget(contents: string): boolean {
	return /^(?:\/|\*\*\/)?target\/?\s*$/m.test(contents)
}

export async function ensureRustGitignore(targetDir: string): Promise<string[]> {
	const filepath = path.join(targetDir, '.gitignore')
	if (!(await fs.pathExists(filepath))) {
		await fs.writeFile(filepath, RUST_GITIGNORE_BLOCK)
		return ['.gitignore']
	}

	const existing = await fs.readFile(filepath, 'utf-8')
	if (ignoresTarget(existing)) return []

	const separator = existing.endsWith('\n') ? '' : '\n'
	await fs.writeFile(filepath, `${existing}${separator}\n${RUST_GITIGNORE_BLOCK}`)
	return ['.gitignore']
}
