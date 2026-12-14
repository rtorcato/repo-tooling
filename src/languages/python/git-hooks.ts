/**
 * Python git hooks (#290). Same shape as the Swift ones (#309) and for the same
 * reason: Husky is an npm package, and a Python repo has no node on the path to
 * run it. The committed `.githooks/` directory plus `core.hooksPath` is the
 * node-free equivalent; the mechanics live in `src/base/git-hooks.ts`.
 *
 * Deliberately *not* `pre-commit` (the Python framework of that name): it is a
 * second config file, a second pinned-tool source, and a second place the CI
 * commands have to be kept in sync with. The hooks run ruff/mypy/pytest the
 * same way CI does.
 */
import { installGitHooks } from '../../base/git-hooks.js'
import { readPyproject } from './ci.js'

export const PYTHON_HOOKS_DIR = '.githooks'

// `ruff format` before `ruff check --fix` so the lint pass sees final layout.
// Neither rewrites anything the other undoes — one tool owns both jobs.
//
// `run` is `uv run ` in a uv repo: the tools live in `.venv`, which nothing
// activates for a hook, so bare `ruff` is `command not found` (#1112).
const preCommit = (run: string): string => `#!/bin/sh
set -e
${run}ruff format
${run}ruff check --fix
`

// mypy before pytest: a type error is cheaper to surface than a test run.
const prePush = (run: string): string => `#!/bin/sh
set -e
echo "🔍 Running pre-push verify..."
${run}ruff check
${run}mypy .
${run}pytest
echo "✅ Verify passed — pushing."
`

export async function installPythonGitHooks(
	targetDir: string
): Promise<{ filesWritten: string[]; hooksPathSet: boolean }> {
	// The same test CI generation uses, so hooks and CI reach the tools one way.
	const run = (await readPyproject(targetDir)).uv ? 'uv run ' : ''
	return installGitHooks(targetDir, PYTHON_HOOKS_DIR, {
		preCommit: preCommit(run),
		prePush: prePush(run),
	})
}
