/**
 * Python language module — fixers (#290). One per check in ./checks.ts.
 *
 * `python-lockfile` records the config `setup --preset python-library` (or
 * `python-cli`, when pyproject declares `[project.scripts]`) would have written —
 * possible since #1089 added those presets. Before them there was no honest
 * config to record, and a fabricated set of JS tool choices in a Python repo's
 * lockfile would have been worse than doctor saying the lockfile is absent.
 */
import path from 'node:path'
import chalk from 'chalk'
import fs from '../../base/safe-fs.js'
import type { Fixer } from '../../base/fixers.js'
import { FixerAbort } from '../../base/fixer-abort.js'
import { buildPresetConfig } from '../../cli/commands/setup-presets.js'
import { copyPreset } from '../../cli/utils/copy-preset.js'
import { LOCKFILE_NAME, writeLockfile } from '../../cli/utils/lockfile.js'
import { readPyproject, renderPythonGitLabCI, renderPythonWorkflow } from './ci.js'
import { PYTHON_HOOKS_DIR, installPythonGitHooks } from './git-hooks.js'
import { ensurePythonGitignore } from './gitignore.js'
import { lockWithUv } from './scaffold.js'

export const PYTHON_FIXERS: Fixer[] = [
	{
		target: 'uv-lock',
		description: 'Resolve the dependencies and write uv.lock (runs `uv lock`)',
		appliesTo: ['uv'],
		outputs: ['uv.lock'],
		// Only ever creates the lockfile; an existing one is refreshed in place by uv.
		riskLevel: 'safe-add',
		async run({ targetDir }) {
			if (!(await lockWithUv(targetDir))) {
				throw new FixerAbort(
					'uv-lock-failed',
					'`uv lock` did not succeed',
					'Install uv (https://docs.astral.sh/uv/), check pyproject.toml, and run `uv lock` by hand'
				)
			}
			return { filesWritten: ['uv.lock'] }
		},
	},
	{
		target: 'python-lockfile',
		description: `Scaffold ${LOCKFILE_NAME} recording the Python tool choices`,
		appliesTo: ['lockfile'],
		outputs: [LOCKFILE_NAME],
		riskLevel: 'safe-add',
		canFixDrift: false,
		async run({ targetDir }) {
			// A Python repo has no package.json to infer from, so record what the
			// matching preset would have written — the same config, minus the scaffolding.
			const pyproject = (await fs.pathExists(path.join(targetDir, 'pyproject.toml')))
				? await fs.readFile(path.join(targetDir, 'pyproject.toml'), 'utf-8')
				: ''
			const preset = /^\[project\.scripts\]/m.test(pyproject) ? 'python-cli' : 'python-library'
			await writeLockfile(targetDir, buildPresetConfig(preset, path.basename(targetDir)))
			return { filesWritten: [LOCKFILE_NAME] }
		},
	},
	{
		target: 'ruff',
		description: 'Scaffold ruff.toml (lint + format — the linter and the formatter in one tool)',
		appliesTo: ['Ruff'],
		outputs: ['ruff.toml'],
		canFixDrift: true,
		async run({ targetDir }) {
			const result = await copyPreset('ruff', targetDir)
			return { filesWritten: [result.target] }
		},
	},
	{
		target: 'mypy',
		description: 'Scaffold mypy.ini (strict on your code, lenient on untyped dependencies)',
		appliesTo: ['mypy'],
		outputs: ['mypy.ini'],
		canFixDrift: true,
		async run({ targetDir }) {
			const result = await copyPreset('mypy', targetDir)
			return { filesWritten: [result.target] }
		},
	},
	{
		target: 'pytest',
		description: 'Scaffold pytest.ini (strict markers and config, warnings as errors)',
		appliesTo: ['pytest'],
		outputs: ['pytest.ini'],
		canFixDrift: true,
		async run({ targetDir }) {
			const result = await copyPreset('pytest', targetDir)
			return { filesWritten: [result.target] }
		},
	},
	{
		target: 'python-gitignore',
		description:
			'Add the Python artefacts (__pycache__, .venv, tool caches, build output) to .gitignore',
		appliesTo: ['Python .gitignore'],
		// Appends what's missing; never clobbers a project's own entries.
		riskLevel: 'safe-merge',
		outputs: ['.gitignore'],
		canFixDrift: true,
		async run({ targetDir }) {
			return { filesWritten: await ensurePythonGitignore(targetDir) }
		},
	},
	{
		target: 'python-git-hooks',
		description: `Scaffold ${PYTHON_HOOKS_DIR}/pre-commit + pre-push (ruff, mypy, pytest) and point git at them via core.hooksPath`,
		appliesTo: ['Git hooks', 'Pre-push hook'],
		outputs: [`${PYTHON_HOOKS_DIR}/pre-commit`, `${PYTHON_HOOKS_DIR}/pre-push`],
		canFixDrift: true,
		async run({ targetDir }) {
			const { filesWritten, hooksPathSet } = await installPythonGitHooks(targetDir)
			console.error(
				hooksPathSet
					? chalk.dim(`   git config core.hooksPath ${PYTHON_HOOKS_DIR}`)
					: chalk.yellow(
							`   run \`git config core.hooksPath ${PYTHON_HOOKS_DIR}\` once per clone — it's local git config, not a committed file`
						)
			)
			return { filesWritten }
		},
	},
	{
		target: 'python-ci',
		description:
			'Scaffold .github/workflows/ci.yml for Python (ruff, mypy, pytest across the supported interpreters)',
		appliesTo: ['GitHub Actions'],
		outputs: ['.github/workflows/ci.yml'],
		canFixDrift: true,
		async run({ targetDir }) {
			const workflowsDir = path.join(targetDir, '.github', 'workflows')
			await fs.ensureDir(workflowsDir)
			const workflow = renderPythonWorkflow(await readPyproject(targetDir))
			await fs.writeFile(path.join(workflowsDir, 'ci.yml'), workflow)
			return { filesWritten: ['.github/workflows/ci.yml'] }
		},
	},
	{
		target: 'python-gitlab-ci',
		description: 'Scaffold .gitlab-ci.yml for Python (ruff + pytest on the official Python image)',
		appliesTo: ['GitLab CI'],
		outputs: ['.gitlab-ci.yml'],
		canFixDrift: true,
		async run({ targetDir }) {
			const ci = renderPythonGitLabCI(await readPyproject(targetDir))
			await fs.writeFile(path.join(targetDir, '.gitlab-ci.yml'), ci)
			return { filesWritten: ['.gitlab-ci.yml'] }
		},
	},
]
