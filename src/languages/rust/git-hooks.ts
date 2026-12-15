/**
 * Rust git hooks (#1095). Same shape as the Go ones: a committed `.githooks/`
 * directory plus `core.hooksPath`, since Husky needs node. The mechanics live in
 * `src/base/git-hooks.ts`.
 */
import { installGitHooks } from '../../base/git-hooks.js'

export const RUST_HOOKS_DIR = '.githooks'

// Pre-commit reports rather than rewrites, as CI does.
const RUST_PRE_COMMIT = `#!/bin/sh
set -e
cargo fmt --all --check
`

// `cargo deny` is left to CI: it needs a separate install and fetches the
// advisory database over the network.
const RUST_PRE_PUSH = `#!/bin/sh
set -e
echo "🔍 Running pre-push verify..."
cargo clippy --workspace --all-targets --all-features -- -D warnings
cargo test --workspace --all-features
echo "✅ Verify passed — pushing."
`

export function installRustGitHooks(
	targetDir: string
): Promise<{ filesWritten: string[]; hooksPathSet: boolean }> {
	return installGitHooks(targetDir, RUST_HOOKS_DIR, {
		preCommit: RUST_PRE_COMMIT,
		prePush: RUST_PRE_PUSH,
	})
}
