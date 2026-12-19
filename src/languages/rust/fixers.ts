/**
 * Rust language module — fixers (#1095). One per check in ./checks.ts that has
 * a file to write. `Action pins` has none: the SHA of someone else's action is
 * content only the project can supply, so its hint says what to do.
 */
import path from 'node:path'
import chalk from 'chalk'
import fs from '../../base/safe-fs.js'
import { fixDenyListGate } from '../../base/ci-gate-fix.js'
import type { Fixer } from '../../base/fixers.js'
import { buildPresetConfig } from '../../cli/commands/setup-presets.js'
import { copyPreset } from '../../cli/utils/copy-preset.js'
import { LOCKFILE_NAME, writeLockfile } from '../../cli/utils/lockfile.js'
import { renderRustGitLabCI, renderRustWorkflow } from './ci.js'
import { RUST_HOOKS_DIR, installRustGitHooks } from './git-hooks.js'
import { ensureRustGitignore } from './gitignore.js'

/**
 * True when `Cargo.toml` has a `[package]` with no `license`, `license-file` or
 * `license.workspace` (#1152). `cargo deny` fails such a crate on itself
 * (`error[unlicensed]`), and a `cargo new` crate starts out that way. A virtual
 * workspace manifest has no `[package]`, so it never trips this.
 */
export async function crateLacksLicense(targetDir: string): Promise<boolean> {
	let manifest: string
	try {
		manifest = await fs.readFile(path.join(targetDir, 'Cargo.toml'), 'utf-8')
	} catch {
		return false
	}
	let section = ''
	let hasPackage = false
	for (const raw of manifest.split(/\r?\n/)) {
		const line = raw.trim()
		const header = /^\[\s*([^\]]+?)\s*\]\s*(#.*)?$/.exec(line)
		if (header) {
			section = header[1] ?? ''
			if (section === 'package') hasPackage = true
			continue
		}
		if (section === 'package' && /^(license|license-file)(\s*=|\.workspace\s*=)/.test(line)) {
			return false
		}
	}
	return hasPackage
}

export const RUST_FIXERS: Fixer[] = [
	{
		target: 'rust-toolchain',
		description: 'Scaffold rust-toolchain.toml (a pinned channel with clippy and rustfmt)',
		appliesTo: ['rust-toolchain'],
		outputs: ['rust-toolchain.toml'],
		canFixDrift: true,
		async run({ targetDir }) {
			const result = await copyPreset('rust-toolchain', targetDir)
			return { filesWritten: [result.target] }
		},
	},
	{
		target: 'cargo-deny',
		description: 'Scaffold deny.toml (cargo-deny: advisories, licences, bans and sources)',
		appliesTo: ['cargo-deny'],
		outputs: ['deny.toml'],
		canFixDrift: true,
		async run({ targetDir }) {
			const result = await copyPreset('cargo-deny', targetDir)
			// Never edits Cargo.toml: the licence is the author's call. Say why
			// `cargo deny` will fail on the crate itself, and what clears it.
			if (await crateLacksLicense(targetDir)) {
				console.error(
					chalk.yellow(
						'   Cargo.toml has no `license` or `license-file`, so `cargo deny` fails on your own crate (error[unlicensed]).\n' +
							'   Add `license = "<SPDX id>"` under [package], or for a crate that is not published set `publish = false`\n' +
							'   and add `[licenses.private]` with `ignore = true` to deny.toml.'
					)
				)
			}
			return { filesWritten: [result.target] }
		},
	},
	{
		target: 'rust-gitignore',
		description: 'Add /target/ to .gitignore',
		appliesTo: ['Rust .gitignore'],
		// Appends what's missing; never clobbers a project's own entries.
		riskLevel: 'safe-merge',
		outputs: ['.gitignore'],
		canFixDrift: true,
		async run({ targetDir }) {
			return { filesWritten: await ensureRustGitignore(targetDir) }
		},
	},
	{
		target: 'rust-git-hooks',
		description: `Scaffold ${RUST_HOOKS_DIR}/pre-commit + pre-push (cargo fmt, clippy, test) and point git at them via core.hooksPath`,
		appliesTo: ['Git hooks', 'Pre-push hook'],
		outputs: [`${RUST_HOOKS_DIR}/pre-commit`, `${RUST_HOOKS_DIR}/pre-push`],
		canFixDrift: true,
		async run({ targetDir }) {
			const { filesWritten, hooksPathSet } = await installRustGitHooks(targetDir)
			console.error(
				hooksPathSet
					? chalk.dim(`   git config core.hooksPath ${RUST_HOOKS_DIR}`)
					: chalk.yellow(
							`   run \`git config core.hooksPath ${RUST_HOOKS_DIR}\` once per clone — it's local git config, not a committed file`
						)
			)
			return { filesWritten }
		},
	},
	{
		target: 'rust-ci',
		description:
			'Scaffold .github/workflows/ci.yml for Rust (cargo fmt, clippy -D warnings, test and deny; SHA-pinned)',
		appliesTo: ['GitHub Actions', 'Rust CI'],
		outputs: ['.github/workflows/ci.yml'],
		canFixDrift: true,
		async run({ targetDir, result, root }) {
			const patched = await fixDenyListGate({ targetDir, result, root })
			if (patched) return patched
			const workflowsDir = path.join(targetDir, '.github', 'workflows')
			await fs.ensureDir(workflowsDir)
			await fs.writeFile(path.join(workflowsDir, 'ci.yml'), renderRustWorkflow())
			return { filesWritten: ['.github/workflows/ci.yml'] }
		},
	},
	{
		target: 'rust-gitlab-ci',
		description: 'Scaffold .gitlab-ci.yml for Rust (cargo fmt, clippy, test and deny)',
		appliesTo: ['GitLab CI'],
		outputs: ['.gitlab-ci.yml'],
		canFixDrift: true,
		async run({ targetDir }) {
			await fs.writeFile(path.join(targetDir, '.gitlab-ci.yml'), renderRustGitLabCI())
			return { filesWritten: ['.gitlab-ci.yml'] }
		},
	},
	{
		target: 'rust-lockfile',
		description: `Scaffold ${LOCKFILE_NAME} recording the Rust tool choices`,
		appliesTo: ['lockfile'],
		outputs: [LOCKFILE_NAME],
		riskLevel: 'safe-add',
		canFixDrift: false,
		async run({ targetDir }) {
			await writeLockfile(targetDir, buildPresetConfig('rust-library', path.basename(targetDir)))
			return { filesWritten: [LOCKFILE_NAME] }
		},
	},
]
