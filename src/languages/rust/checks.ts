/**
 * Rust language module — checks (#1095), on the same template as Go (#1093).
 * Partial support: `doctor` and `fix`, plus the `rust-library` setup preset.
 *
 * The standard encoded here is the one rust-common runs: a toolchain pinned in
 * rust-toolchain.toml, `cargo fmt --check`, `cargo clippy -D warnings`,
 * `cargo test` and `cargo deny`, with Dependabot on `cargo`, `rust-toolchain`
 * and `github-actions`. Deliberately *not* checked:
 *
 * - **rustfmt.toml / clippy.toml** — the defaults are the standard; either file
 *   is the repo's own choice.
 * - **A committed Cargo.lock** — Cargo's own advice has moved over time, and a
 *   library may leave it out. CI checks it is current when it is there.
 * - **Tests existing** — Rust's unit tests live inside the source files, so
 *   there's no file to look for. CI running `cargo test` is the check.
 */
import path from 'node:path'
import fs from 'fs-extra'
import {
	type FileCheck,
	type GitHooksProfile,
	checkActionPins,
	checkFile,
	readCiText,
} from '../../base/checks.js'
import type { CheckResult } from '../../base/types.js'
import { RUST_HOOKS_DIR } from './git-hooks.js'
import { ignoresTarget } from './gitignore.js'

const TOOLCHAIN_CHECK: FileCheck = {
	check: 'rust-toolchain',
	// rustup reads the extension-less name too, and prefers it when both exist.
	candidates: ['rust-toolchain', 'rust-toolchain.toml'],
	expected: 'name a toolchain `channel`',
	// The extension-less file may also be a bare channel name on one line.
	matcher: (contents) =>
		/^\s*channel\s*=\s*["'][^"']+["']/m.test(contents) || /^[\w.-]+\s*$/.test(contents),
	hint: 'Run `npx @rtorcato/repo-tooling fix rust-toolchain` to pin the toolchain in rust-toolchain.toml',
}

const DENY_CHECK: FileCheck = {
	check: 'cargo-deny',
	// The three places `cargo deny` looks.
	candidates: ['deny.toml', '.deny.toml', '.cargo/deny.toml'],
	expected: 'configure advisories, licenses, bans or sources',
	matcher: (contents) => /^\s*\[(advisories|licenses|bans|sources)[\].]/m.test(contents),
	hint: 'Run `npx @rtorcato/repo-tooling fix cargo-deny` to scaffold deny.toml',
}

export async function checkRustGitignore(dir: string): Promise<CheckResult> {
	const check = 'Rust .gitignore'
	const filepath = path.join(dir, '.gitignore')
	const hint = 'Run `npx @rtorcato/repo-tooling fix rust-gitignore` to add `/target/`'
	if (!(await fs.pathExists(filepath))) {
		return { check, status: 'missing', detail: 'no .gitignore', hint }
	}
	if (!ignoresTarget(await fs.readFile(filepath, 'utf-8'))) {
		return { check, status: 'drift', detail: '.gitignore does not ignore target/', hint }
	}
	return { check, status: 'ok', detail: '.gitignore ignores target/' }
}

/** `cargo`, optionally with a `+toolchain` override, then the subcommand. */
const cargo = (rest: string) => new RegExp(`\\bcargo\\s+(?:\\+\\S+\\s+)?${rest}`)

/** The four gates the standard asks CI to run. */
const RUST_CI_GATES: ReadonlyArray<{ label: string; pattern: RegExp }> = [
	{ label: '`cargo fmt --check`', pattern: cargo('fmt\\b[^\\n]*--check\\b') },
	{
		label: '`cargo clippy -D warnings`',
		// On the clippy line itself, or through the environment for every rustc call.
		pattern: new RegExp(
			`${cargo('clippy\\b[^\\n]*(?:-D\\s*|--deny[ =])warnings').source}|(?:RUSTFLAGS|CLIPPYFLAGS)\\b[^\\n]*-D\\s*warnings`
		),
	},
	{ label: '`cargo test`', pattern: cargo('(?:test|nextest)\\b') },
	// The action runs `cargo deny check` without the workflow spelling it out.
	// Installing cargo-deny (or naming a step after it) runs nothing, so a bare
	// mention doesn't count: it needs the `check` subcommand or the action (#1149).
	{
		label: '`cargo deny`',
		pattern: /\bcargo[\s-]deny\b[^\n]*\bcheck\b|\buses:\s*['"]?[^\s'"]*cargo-deny-action\b/,
	},
]

export async function checkRustCI(dir: string): Promise<CheckResult> {
	const check = 'Rust CI'
	const hint =
		'Run `npx @rtorcato/repo-tooling fix rust-ci --diff` to see the generated workflow, then `fix rust-ci` to write it'
	const contents = await readCiText(dir)
	if (contents === null) {
		return { check, status: 'missing', detail: 'no CI workflow', hint }
	}
	const missing = RUST_CI_GATES.filter((gate) => !gate.pattern.test(contents)).map((g) => g.label)
	if (missing.length > 0) {
		return { check, status: 'drift', detail: `CI never runs ${missing.join(', ')}`, hint }
	}
	return {
		check,
		status: 'ok',
		detail: `CI runs ${RUST_CI_GATES.map((g) => g.label).join(', ')}`,
	}
}

/**
 * The Rust shape of the base `Git hooks` / `Pre-push hook` checks (#309).
 * `install` is null for the same reason Go's is: `core.hooksPath` is per-clone
 * local state that nothing commits.
 */
export const RUST_GIT_HOOKS: GitHooksProfile = {
	dir: RUST_HOOKS_DIR,
	install: null,
	verifyCommand: 'cargo test',
	fixTarget: 'rust-git-hooks',
}

/** The Rust module's suite, layered on top of the base checks by doctor. */
export async function runRustChecks(dir: string): Promise<CheckResult[]> {
	return [
		await checkFile(dir, TOOLCHAIN_CHECK),
		await checkFile(dir, DENY_CHECK),
		await checkRustGitignore(dir),
		await checkRustCI(dir),
		await checkActionPins(dir, 'rust-ci'),
	]
}
