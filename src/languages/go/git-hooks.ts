/**
 * Go git hooks (#1093). Same shape as the Swift, Python and Perl ones, and for
 * the same reason: Husky is an npm package, and a Go module has no node on the
 * path to run it. The committed `.githooks/` directory plus `core.hooksPath`
 * is the node-free equivalent; the mechanics live in `src/base/git-hooks.ts`.
 *
 * The hooks call the Go toolchain directly rather than a Makefile target: only
 * some modules have a Makefile, and a hook that assumes one fails every commit.
 */
import { installGitHooks } from '../../base/git-hooks.js'

export const GO_HOOKS_DIR = '.githooks'

// Pre-commit reports rather than rewrites, as CI does: `gofmt -w` from a hook
// would change files after they were staged, so the commit would not hold what
// the hook just formatted.
const GO_PRE_COMMIT = `#!/bin/sh
set -e
unformatted=$(gofmt -l .)
if [ -n "$unformatted" ]; then
  echo "gofmt needed on (run: gofmt -w .):"
  echo "$unformatted"
  exit 1
fi
go vet ./...
`

// golangci-lint before the tests: a lint finding is cheaper to surface than a
// full race-enabled test run.
const GO_PRE_PUSH = `#!/bin/sh
set -e
echo "🔍 Running pre-push verify..."
golangci-lint run
go test -race ./...
echo "✅ Verify passed — pushing."
`

export function installGoGitHooks(
	targetDir: string
): Promise<{ filesWritten: string[]; hooksPathSet: boolean }> {
	return installGitHooks(targetDir, GO_HOOKS_DIR, {
		preCommit: GO_PRE_COMMIT,
		prePush: GO_PRE_PUSH,
	})
}
