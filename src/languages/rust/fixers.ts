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
