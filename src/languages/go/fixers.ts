/**
 * Go language module — fixers (#1093). One per check in ./checks.ts that has
 * a file to write. `Go module`, `Go tests` and `Action pins` have none: the
 * module path, the tests and the SHA of someone else's action are content only
 * the project can supply, so their hints say what to do.
 */
import path from 'node:path'
import chalk from 'chalk'
import fs from '../../base/safe-fs.js'
import { fixDenyListGate } from '../../base/ci-gate-fix.js'
import type { Fixer } from '../../base/fixers.js'
import { buildPresetConfig } from '../../cli/commands/setup-presets.js'
import { copyPreset } from '../../cli/utils/copy-preset.js'
import { LOCKFILE_NAME, writeLockfile } from '../../cli/utils/lockfile.js'
import { readGoModule, renderGoGitLabCI, renderGoWorkflow } from './ci.js'
import { GO_HOOKS_DIR, installGoGitHooks } from './git-hooks.js'
import { ensureGoGitignore } from './gitignore.js'

export const GO_FIXERS: Fixer[] = [
	{
		target: 'golangci-lint',
		description: 'Scaffold .golangci.yml (golangci-lint v2, standard linters plus gofmt)',
		appliesTo: ['golangci-lint'],
		outputs: ['.golangci.yml'],
		canFixDrift: true,
		async run({ targetDir }) {
			const result = await copyPreset('golangci', targetDir)
			return { filesWritten: [result.target] }
		},
	},
	{
		target: 'go-gitignore',
		description: 'Add the Go artefacts (*.test, *.out, binaries, go.work) to .gitignore',
		appliesTo: ['Go .gitignore'],
		// Appends what's missing; never clobbers a project's own entries.
		riskLevel: 'safe-merge',
		outputs: ['.gitignore'],
		canFixDrift: true,
		async run({ targetDir }) {
			return { filesWritten: await ensureGoGitignore(targetDir) }
		},
	},
	{
		target: 'go-git-hooks',
		description: `Scaffold ${GO_HOOKS_DIR}/pre-commit + pre-push (gofmt, go vet, golangci-lint, go test -race) and point git at them via core.hooksPath`,
		appliesTo: ['Git hooks', 'Pre-push hook'],
		outputs: [`${GO_HOOKS_DIR}/pre-commit`, `${GO_HOOKS_DIR}/pre-push`],
		canFixDrift: true,
		async run({ targetDir }) {
			const { filesWritten, hooksPathSet } = await installGoGitHooks(targetDir)
			console.error(
				hooksPathSet
					? chalk.dim(`   git config core.hooksPath ${GO_HOOKS_DIR}`)
					: chalk.yellow(
							`   run \`git config core.hooksPath ${GO_HOOKS_DIR}\` once per clone — it's local git config, not a committed file`
						)
			)
			return { filesWritten }
		},
	},
	{
		target: 'go-ci',
		description:
			'Scaffold .github/workflows/ci.yml for Go (golangci-lint, then gofmt, go vet, go build and go test -race across the go.mod floor and the latest release; SHA-pinned)',
		appliesTo: ['GitHub Actions', 'Go CI'],
		outputs: ['.github/workflows/ci.yml'],
		canFixDrift: true,
		async run({ targetDir, result, root }) {
			const patched = await fixDenyListGate({ targetDir, result, root })
			if (patched) return patched
			const workflowsDir = path.join(targetDir, '.github', 'workflows')
			await fs.ensureDir(workflowsDir)
			const workflow = renderGoWorkflow(await readGoModule(targetDir))
			await fs.writeFile(path.join(workflowsDir, 'ci.yml'), workflow)
			return { filesWritten: ['.github/workflows/ci.yml'] }
		},
	},
	{
		target: 'go-gitlab-ci',
		description: 'Scaffold .gitlab-ci.yml for Go (golangci-lint, go vet and go test -race)',
		appliesTo: ['GitLab CI'],
		outputs: ['.gitlab-ci.yml'],
		canFixDrift: true,
		async run({ targetDir }) {
			const ci = renderGoGitLabCI(await readGoModule(targetDir))
			await fs.writeFile(path.join(targetDir, '.gitlab-ci.yml'), ci)
			return { filesWritten: ['.gitlab-ci.yml'] }
		},
	},
	{
		target: 'go-lockfile',
		description: `Scaffold ${LOCKFILE_NAME} recording the Go tool choices`,
		appliesTo: ['lockfile'],
		outputs: [LOCKFILE_NAME],
		riskLevel: 'safe-add',
		canFixDrift: false,
		async run({ targetDir }) {
			// No package.json to infer from, so record what `setup --preset
			// go-library` would have written: the same config, minus the scaffolding.
			await writeLockfile(targetDir, buildPresetConfig('go-library', path.basename(targetDir)))
			return { filesWritten: [LOCKFILE_NAME] }
		},
	},
]
