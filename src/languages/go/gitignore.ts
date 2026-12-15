/**
 * The Go .gitignore block, shared by the `go-gitignore` fixer and the check
 * that reports it. Its own module for the same reason Swift's, Python's and
 * Perl's are: nothing else in the module has to import from `fixers.ts`.
 */
import path from 'node:path'
import fs from '../../base/safe-fs.js'

/**
 * What a Go module must keep out of git. Appended to an existing .gitignore
 * rather than replacing it; a repo's ignore file usually carries entries of
 * its own worth keeping.
 */
const GO_GITIGNORE_BLOCK = `# Go binaries and test output
*.exe
*.dll
*.so
*.dylib
*.test
*.out
coverage.*
/bin/
/dist/

# Go workspace files (local multi-module setups, not part of the module)
go.work
go.work.sum
`

/**
 * Entries whose presence means the block (or an equivalent) is already there.
 * `go test -c` writes `*.test` and `-coverprofile` conventionally writes
 * `*.out`, so those are the files a repo commits by accident. `go.work` is
 * the Go team's own advice: a workspace file is per-developer state.
 */
export const GO_GITIGNORE_SENTINELS = ['*.test', '*.out', 'go.work']

export async function ensureGoGitignore(targetDir: string): Promise<string[]> {
	const filepath = path.join(targetDir, '.gitignore')
	if (!(await fs.pathExists(filepath))) {
		await fs.writeFile(filepath, GO_GITIGNORE_BLOCK)
		return ['.gitignore']
	}

	const existing = await fs.readFile(filepath, 'utf-8')
	const missing = GO_GITIGNORE_SENTINELS.filter((entry) => !existing.includes(entry))
	if (missing.length === 0) return []

	// Append only what's absent, so a repo that already ignores *.test doesn't
	// get a duplicate entry for it.
	const additions = GO_GITIGNORE_BLOCK.split('\n').filter(
		(line) => line.length > 0 && !existing.includes(line)
	)
	const separator = existing.endsWith('\n') ? '' : '\n'
	await fs.writeFile(filepath, `${existing}${separator}\n${additions.join('\n')}\n`)
	return ['.gitignore']
}
