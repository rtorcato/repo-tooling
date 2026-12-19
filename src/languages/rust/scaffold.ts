/**
 * Rust project scaffolding (#1095): what `setup --preset rust-library` writes.
 *
 * Same split as the Go scaffolder: only the language-agnostic half
 * (.editorconfig, Dependabot, CodeQL, the AI agent files) is shared, and the
 * rest is written here.
 *
 * One crate, not a workspace: `cargo` commands with `--workspace` work on both,
 * so a repo that grows a second crate keeps the same CI. No Cargo.lock is
 * written; the first `cargo build` creates it. No release automation.
 */
import path from 'node:path'
import fs from '../../base/safe-fs.js'
import type { ProjectConfig } from '../../cli/commands/setup.js'
import { installAiSetup } from '../../cli/generators/agent-rules.js'
import { generateEditorConfig } from '../../cli/generators/misc.js'
import { writeReadmeUnlessPresent } from '../../cli/generators/readme.js'
import { generateCodeQLWorkflow, generateDependabotConfig } from '../../cli/generators/security.js'
import { copyPreset, presetConflict } from '../../cli/utils/copy-preset.js'
import { LANGUAGES } from '../registry.js'
import { LATEST_RUST, renderRustWorkflow } from './ci.js'
import { RUST_HOOKS_DIR, installRustGitHooks } from './git-hooks.js'
import { ensureRustGitignore } from './gitignore.js'

/**
 * The crate name for a project name: lowercase letters, digits, `-` and `_`,
 * starting with a letter, which is what Cargo and crates.io accept.
 */
export function crateName(projectName: string): string {
	const last = projectName.trim().split('/').at(-1) ?? ''
	const slug = last
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, '-')
		.replace(/^[-_]+|[-_]+$/g, '')
	if (slug.length === 0) return 'lib'
	return /^\d/.test(slug) ? `crate-${slug}` : slug
}

function cargoToml(name: string): string {
	const [major, minor] = LATEST_RUST.split('.')
	return `[package]
name = "${name}"
version = "0.1.0"
edition = "2024"
rust-version = "${major}.${minor}"
license = "MIT"
description = "Your crate description here."

[dependencies]

[lints.rust]
unsafe_code = "forbid"
missing_docs = "warn"
`
}

/**
 * A documented item with a test, so the scaffold's own CI is green on the first
 * push: `missing_docs` is a warning, and CI denies warnings.
 */
const LIB_RS = `//! The public surface of this crate. Replace this file with your own API.

/// The current version of the crate, from Cargo.toml.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn has_a_version() {
        assert_eq!(VERSION.split('.').count(), 3);
    }
}
`

/** rustfmt indents with four spaces; the shared .editorconfig defaults to tabs. */
const EDITORCONFIG_RUST = `
[*.{rs,toml}]
indent_style = space
indent_size = 4
`

function readme(config: ProjectConfig, name: string): string {
	return `# ${config.projectName}

> Generated with [@rtorcato/repo-tooling](https://www.npmjs.com/package/@rtorcato/repo-tooling)

## Description

Your crate description here.

## Installation

\`\`\`bash
cargo add ${name}
\`\`\`

## Development

\`\`\`bash
cargo build                                                              # Build, and write Cargo.lock (commit it)
cargo test --workspace --all-features                                    # Run the tests
cargo fmt --all                                                          # Format
cargo clippy --workspace --all-targets --all-features -- -D warnings     # Lint the way CI does
cargo deny check                                                         # Advisories, licences, bans, sources
\`\`\`

rustup installs the toolchain pinned in \`rust-toolchain.toml\` on first use.
Install cargo-deny once with \`cargo install --locked cargo-deny\`.

### Git hooks

\`.githooks/\` is committed, but git only runs it once each clone points at it:

\`\`\`bash
git config core.hooksPath .githooks
\`\`\`

\`pre-commit\` runs \`cargo fmt --check\`; \`pre-push\` runs clippy and the tests.

## Tooling

- **rustfmt and Clippy**: format and lint, with warnings denied in CI
- **cargo-deny**: advisories, licences, bans and sources (\`deny.toml\`)
- **GitHub Actions**: \`cargo fmt --check\`, clippy, \`cargo test\` and \`cargo deny\`
- **Dependabot**: \`cargo\`, \`rust-toolchain\` and \`github-actions\` updates

Run \`npx @rtorcato/repo-tooling doctor\` any time to audit this repo against the standard.

## License

[Add your license here]
`
}

/**
 * Relative paths `setup --dry-run` reports for a Rust config, in write order.
 * The greenfield list: with an existing Cargo.toml the writer keeps it and skips
 * src/lib.rs, so the preview over-reports there, the safe direction.
 */
export function rustFileList(config: ProjectConfig): string[] {
	const files = [
		'.repo-tooling.json',
		'Cargo.toml',
		'src/lib.rs',
		'rust-toolchain.toml',
		'deny.toml',
		'.gitignore',
		'.editorconfig',
		'.github/workflows/ci.yml',
	]
	if (config.gitHooks) {
		files.push(`${RUST_HOOKS_DIR}/pre-commit`, `${RUST_HOOKS_DIR}/pre-push`)
	}
	if (config.securityAutomation) {
		files.push(
			'.github/dependabot.yml',
			'.github/workflows/dependabot-automerge.yml',
			'.github/workflows/codeql.yml'
		)
	}
	if (config.aiSetup) {
		files.push(
			'AGENTS.md',
			'CLAUDE.md',
			'.cursor/rules/repo-tooling.mdc',
			'.github/copilot-instructions.md',
			'.claude/skills/repo-tooling/SKILL.md',
			'.mcp.json.example'
		)
	}
	files.push('README.md')
	return files
}

/**
 * Scaffold a Rust library. The Rust arm of `generateConfigs`.
 *
 * Cargo.toml is source, not config: an existing one is left byte-identical and
 * no source is written next to it.
 */
export async function generateRustProject(config: ProjectConfig, targetDir: string) {
	const manifest = path.join(targetDir, 'Cargo.toml')
	const name = crateName(config.projectName)

	if (!(await fs.pathExists(manifest))) {
		await fs.writeFile(manifest, cargoToml(name))
		await fs.ensureDir(path.join(targetDir, 'src'))
		await fs.writeFile(path.join(targetDir, 'src', 'lib.rs'), LIB_RS)
	}

	await copyPreset('rust-toolchain', targetDir)
	// deny.toml holds a project's own licence allow-list, bans and advisory
	// ignores, so a customised one is kept (#1153), like Cargo.toml above.
	if (await presetConflict('cargo-deny', targetDir)) {
		console.error('deny.toml already exists with its own content; keeping it')
	} else {
		await copyPreset('cargo-deny', targetDir)
	}
	await ensureRustGitignore(targetDir)

	await generateEditorConfig(targetDir)
	const editorconfig = path.join(targetDir, '.editorconfig')
	await fs.writeFile(
		editorconfig,
		`${await fs.readFile(editorconfig, 'utf-8')}${EDITORCONFIG_RUST}`
	)

	const workflowsDir = path.join(targetDir, '.github', 'workflows')
	await fs.ensureDir(workflowsDir)
	await fs.writeFile(path.join(workflowsDir, 'ci.yml'), renderRustWorkflow())

	if (config.gitHooks) {
		await installRustGitHooks(targetDir)
	}

	if (config.securityAutomation) {
		await generateDependabotConfig(targetDir, LANGUAGES.rust.dependabotEcosystem)
		await generateCodeQLWorkflow(targetDir, LANGUAGES.rust.codeqlLanguages)
	}

	// Before the AI files, which upsert a skills block into the README (#868).
	await writeReadmeUnlessPresent(path.join(targetDir, 'README.md'), readme(config, name))

	if (config.aiSetup) {
		await installAiSetup(targetDir)
	}
}
