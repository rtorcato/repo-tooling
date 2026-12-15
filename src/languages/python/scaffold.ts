/**
 * Python project scaffolding (#1089) — what `setup --preset python-library` and
 * `python-cli` write. The Python twin of ./../swift/scaffold.ts.
 *
 * The standard is uv (environment, lockfile, dev dependency group), Ruff (lint
 * *and* format), mypy and pytest, on a `src/` layout built by hatchling. The
 * tool configs are the same shipped presets `fix ruff` / `fix mypy` / `fix
 * pytest` write, so a scaffolded repo and a repaired one end up identical.
 *
 * No package.json, tsconfig, bundler or pnpm: a Python repo shares only the
 * language-agnostic half (.editorconfig, Dependabot, CodeQL, the AI files).
 */
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import fs, { assertInsideWriteRoot } from '../../base/safe-fs.js'
import type { ProjectConfig } from '../../cli/commands/setup.js'
import { installAiSetup } from '../../cli/generators/agent-rules.js'
import { generateEditorConfig } from '../../cli/generators/misc.js'
import { writeReadmeUnlessPresent } from '../../cli/generators/readme.js'
import { generateCodeQLWorkflow, generateDependabotConfig } from '../../cli/generators/security.js'
import { copyPreset } from '../../cli/utils/copy-preset.js'
import { LANGUAGES } from '../registry.js'
import { readPyproject, renderPythonWorkflow } from './ci.js'
import { PYTHON_HOOKS_DIR, installPythonGitHooks } from './git-hooks.js'
import { ensurePythonGitignore } from './gitignore.js'
import { PYTHON_KEYWORDS, PYTHON_STDLIB_MODULES } from './reserved-names.js'

/**
 * The importable package name: `my-py-lib` → `my_py_lib`. Import names are
 * identifiers, so a scope (`@org/`), hyphens, dots and spaces go, and a leading
 * digit is prefixed. Falls back to `package` when nothing usable survives.
 */
export function pythonPackageName(projectName: string): string {
	const base = projectName.replace(/^@[^/]+\//, '')
	const snake = base
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '_')
		.replace(/^_+|_+$/g, '')
	if (snake.length === 0) return 'package'
	return /^\d/.test(snake) ? `pkg_${snake}` : snake
}

/** The distribution name (PEP 503 normalised): `My_Py.Lib` → `my-py-lib`. */
export function pythonDistName(projectName: string): string {
	const dist = projectName
		.replace(/^@[^/]+\//, '')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
	return dist.length > 0 ? dist : 'package'
}

const isCli = (config: ProjectConfig): boolean => config.projectType === 'cli'

/** What CI and the hooks run, so what the dev group has to declare. */
const DEV_REQUIREMENTS = ['mypy>=1.13', 'pytest>=8', 'ruff>=0.8']

/** Distributions the scaffold itself depends on: the build backend and the dev tools. */
const TOOL_DISTRIBUTIONS = new Set([
	'hatchling',
	...DEV_REQUIREMENTS.map((r) => r.replace(/[<>=!~].*$/, '')),
])

/**
 * Why `projectName` cannot be scaffolded as a Python package, or null when it
 * can (#1115). The import name must not be a keyword (`class` is a syntax error)
 * or a standard-library module (it would shadow `logging`, `test`, …), and
 * neither name may be a tool the scaffold installs (`pytest` would depend on
 * itself). Judged on the derived names, so `@org/Class` and `class` both fail.
 */
export function pythonNameProblem(projectName: string): string | null {
	const pkg = pythonPackageName(projectName)
	const dist = pythonDistName(projectName)
	if (PYTHON_KEYWORDS.has(pkg)) {
		return `"${pkg}" is a Python keyword, so \`import ${pkg}\` is a syntax error`
	}
	if (PYTHON_STDLIB_MODULES.has(pkg)) {
		return `"${pkg}" is a standard-library module; the package would shadow it`
	}
	if (TOOL_DISTRIBUTIONS.has(dist) || TOOL_DISTRIBUTIONS.has(pkg)) {
		return `"${dist}" is a tool the scaffold installs; the package would depend on itself`
	}
	return null
}

const devArray = (requirements: string[]): string =>
	requirements.map((r) => `\n    "${r}",`).join('')

/**
 * An existing pyproject.toml with whichever of ruff, mypy and pytest its `dev`
 * group lacks. CI runs them with `uv run` after a plain `uv sync`, which installs
 * that group and nothing else (#1113). Only ever inserts text, so everything
 * already in the file survives.
 *
 * ponytail: line-based, not a TOML parser. It edits the `[dependency-groups]`
 * table and leaves a dotted or inline `dependency-groups` key alone, since a
 * table next to one would define it twice.
 */
export function withDevTools(manifest: string): { manifest: string; added: string[] } {
	if (/^[ \t]*dependency-groups[ \t]*[.=]/m.test(manifest)) return { manifest, added: [] }
	// TOML lets headers and keys be indented; missing one writes it a second time.
	const header = /^[ \t]*\[[ \t]*dependency-groups[ \t]*\][^\n]*(\n|$)/m.exec(manifest)
	const bodyStart = header ? header.index + header[0].length : 0
	const section = header ? (manifest.slice(bodyStart).split(/^[ \t]*\[/m)[0] ?? '') : ''
	const dev = /^[ \t]*["']?dev["']?\s*=\s*\[/m.exec(section)
	// The `dev` array runs to the next key in the table.
	const declared = dev
		? (section
				.slice(dev.index + dev[0].length)
				.split(/^[ \t]*(?:[\w-]+|"[^"\n]*"|'[^'\n]*')\s*=/m)[0] ?? '')
		: ''
	const missing = DEV_REQUIREMENTS.filter(
		(r) => !new RegExp(`["']${r.split('>=')[0]}(?![\\w-])`).test(declared)
	)
	const added = missing.map((r) => r.split('>=')[0] ?? r)
	if (missing.length === 0) return { manifest, added }

	const insert = (at: number, text: string) => manifest.slice(0, at) + text + manifest.slice(at)
	if (!header) {
		const gap = manifest.endsWith('\n') ? '\n' : '\n\n'
		const table = `${gap}[dependency-groups]\ndev = [${devArray(missing)}\n]\n`
		return { manifest: manifest + table, added }
	}
	if (!dev) {
		const newline = header[0].endsWith('\n') ? '' : '\n'
		return { manifest: insert(bodyStart, `${newline}dev = [${devArray(missing)}\n]\n`), added }
	}
	const at = bodyStart + dev.index + dev[0].length
	const multiline = /^\r?\n/.test(manifest.slice(at))
	const items = multiline ? devArray(missing) : missing.map((r) => `"${r}", `).join('')
	return { manifest: insert(at, items), added }
}

/**
 * Whether an existing manifest runs through uv: CI, Dependabot, the lockfile and
 * the dev-group edit all follow this. A repo already on uv stays on it (a
 * workspace root has no `[project]`). Otherwise uv takes over only a PEP 621
 * project that neither Poetry nor requirements files install.
 */
async function usesUv(targetDir: string, manifest: string): Promise<boolean> {
	if ((await readPyproject(targetDir)).uv) return true
	if (!/^[ \t]*\[project\]/m.test(manifest) || /^[ \t]*\[tool\.poetry\b/m.test(manifest)) {
		return false
	}
	const entries = await fs.readdir(targetDir)
	return !entries.some((f) => /^requirements.*\.(txt|in)$/.test(f))
}

/** Whether pytest has a file to collect. An empty `tests/` or a lone `__init__.py` has none. */
async function hasPytestFiles(dir: string): Promise<boolean> {
	const found = await Promise.all(
		['tests', 'test'].map((sub) =>
			fs.readdir(path.join(dir, sub), { recursive: true }).catch(() => [])
		)
	)
	return [...(await fs.readdir(dir)), ...found.flat()].some((f) =>
		/^(test_.*|.*_test)\.py$/.test(path.basename(String(f)))
	)
}

/** A repo with no tests makes pytest exit 5, which fails CI and the pre-push hook. */
const SMOKE_TEST = `def test_smoke() -> None:
    """Placeholder so pytest has something to run. Replace it with real tests."""
`

/**
 * `requires-python` and the shipped presets (`target-version = "py310"`,
 * `python_version = 3.10`) have to agree, or ruff and mypy would check the code
 * against an interpreter the package doesn't claim to support.
 */
function pyproject(config: ProjectConfig, pkg: string): string {
	const dist = pythonDistName(config.projectName)
	return `[build-system]
requires = ["hatchling"]
build-backend = "hatchling.build"

[project]
name = "${dist}"
version = "0.1.0"
description = "Your package description here."
readme = "README.md"
requires-python = ">=3.10"
dependencies = []
${isCli(config) ? `\n[project.scripts]\n${dist} = "${pkg}.cli:main"\n` : ''}
[dependency-groups]
dev = [${devArray(DEV_REQUIREMENTS)}
]

[tool.hatch.build.targets.wheel]
packages = ["src/${pkg}"]
`
}

function initFile(config: ProjectConfig): string {
	const dist = pythonDistName(config.projectName)
	return `"""${dist}."""

from importlib.metadata import PackageNotFoundError, version

try:
    __version__ = version("${dist}")
except PackageNotFoundError:  # running from a source tree that was never installed
    __version__ = "0.0.0"

__all__ = ["__version__"]
`
}

function cliFile(config: ProjectConfig): string {
	const dist = pythonDistName(config.projectName)
	return `"""Command-line entry point."""

import argparse
from collections.abc import Sequence

from . import __version__


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="${dist}", description="Your CLI description here.")
    parser.add_argument("--version", action="version", version=__version__)
    parser.parse_args(argv)
    return 0
`
}

function testFile(config: ProjectConfig, pkg: string): string {
	const cli = isCli(config)
	return `from ${pkg} import __version__
${cli ? `from ${pkg}.cli import main\n` : ''}

def test_version_is_not_empty() -> None:
    assert __version__
${
	cli
		? `

def test_cli_runs() -> None:
    assert main([]) == 0
`
		: ''
}`
}

/** Python is 4-space by convention while the shared .editorconfig is tab-first. */
const PYTHON_EDITORCONFIG_SECTION = `
[*.py]
indent_style = space
indent_size = 4
`

function readme(config: ProjectConfig, pkg: string): string {
	const dist = pythonDistName(config.projectName)
	return `# ${config.projectName}

> Generated with [@rtorcato/repo-tooling](https://www.npmjs.com/package/@rtorcato/repo-tooling)

## Description

Your ${isCli(config) ? 'CLI' : 'package'} description here.

## Development

Install [uv](https://docs.astral.sh/uv/), then:

\`\`\`bash
uv sync                      # Create .venv and install the project plus the dev group
uv run pytest                # Run the test suite
uv run ruff format           # Format
uv run ruff check --fix      # Lint and autofix
uv run mypy .                # Type-check
\`\`\`

Ruff is the formatter *and* the linter — black, flake8 and isort are deliberately
not part of the standard, because a second tool fights the first. \`uv.lock\` is
committed; CI installs with \`uv sync --locked\`.

### Git hooks

\`${PYTHON_HOOKS_DIR}/\` is committed, but git only runs it once each clone points at it:

\`\`\`bash
git config core.hooksPath ${PYTHON_HOOKS_DIR}
\`\`\`

\`pre-commit\` runs \`ruff format\` and \`ruff check --fix\`; \`pre-push\` runs
\`ruff check\`, \`mypy .\` and \`pytest\` — the same gate as CI.

## Project Structure

\`\`\`
${config.projectName}/
├── src/${pkg}/        # Package source (src layout)
├── tests/             # pytest suite
├── pyproject.toml     # PEP 621 metadata, uv dev group, hatchling build
├── uv.lock            # Locked dependency set
├── ruff.toml          # Ruff configuration
├── mypy.ini           # mypy configuration
├── pytest.ini         # pytest configuration
└── ${PYTHON_HOOKS_DIR}/         # pre-commit + pre-push
\`\`\`
${isCli(config) ? `\nThe \`${dist}\` command is declared under \`[project.scripts]\` and calls \`${pkg}.cli:main\`. Run it with \`uv run ${dist}\`.\n` : ''}
## Tooling

- **uv** — environment, lockfile and dev dependency group
- **Ruff** — linting and formatting
- **mypy** — strict type-checking
- **pytest** — tests
- **GitHub Actions** — Ruff, mypy and pytest on the declared interpreter range

Run \`npx @rtorcato/repo-tooling doctor\` any time to audit this repo against the standard.

## Contributing

1. Fork the repository
2. Create your feature branch (\`git checkout -b feature/amazing-feature\`)
3. Commit your changes (\`git commit -m 'feat: add amazing feature'\`)
4. Push to the branch (\`git push origin feature/amazing-feature\`)
5. Open a Pull Request

## License

[Add your license here]
`
}

/**
 * Relative paths `setup --dry-run` reports for a Python config, in write order.
 * Kept beside the writer so the two can't drift. `uv.lock` is listed because
 * setup generates it when uv is on PATH; a skipped run leaves it out.
 */
export function pythonFileList(config: ProjectConfig): string[] {
	const pkg = pythonPackageName(config.projectName)
	const files = [
		'.repo-tooling.json',
		'pyproject.toml',
		`src/${pkg}/__init__.py`,
		`src/${pkg}/py.typed`,
		...(isCli(config) ? [`src/${pkg}/cli.py`] : []),
		`tests/test_${pkg}.py`,
		'ruff.toml',
		'mypy.ini',
		'pytest.ini',
		'.gitignore',
		'.editorconfig',
		'.github/workflows/ci.yml',
		'uv.lock',
	]
	if (config.gitHooks) files.push(`${PYTHON_HOOKS_DIR}/pre-commit`, `${PYTHON_HOOKS_DIR}/pre-push`)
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
 * Resolve and lock the dependency set with uv. Best effort by design: a missing
 * uv or an offline machine must not fail a scaffold whose files are already on
 * disk, so this reports whether it worked and the caller prints the follow-up.
 *
 * uv writes `uv.lock` itself, so the symlink guard is applied here first; that
 * refusal does throw. From a workspace member uv writes the workspace root's
 * lockfile, so every parent's `uv.lock` is checked too (the guard passes the
 * ones above the write root).
 */
export async function lockWithUv(targetDir: string): Promise<boolean> {
	for (let dir = path.resolve(targetDir); ; dir = path.dirname(dir)) {
		await assertInsideWriteRoot(path.join(dir, 'uv.lock'))
		if (dir === path.dirname(dir)) break
	}
	const result = spawnSync('uv', ['lock'], { cwd: targetDir, stdio: 'ignore' })
	return result.status === 0
}

/**
 * Scaffold a uv-managed Python package. The Python arm of `generateConfigs`.
 *
 * Like the Swift scaffold, an existing manifest is source, not config: nothing is
 * scaffolded under `src/` for a package it doesn't declare. It only gains the dev
 * tools CI needs (see `withDevTools`), and a placeholder test if it has none.
 *
 * @returns whether this is a uv project, whether `uv.lock` is current, and the
 * tools added to an existing manifest, so the caller can say what's left to do.
 */
export async function generatePythonProject(
	config: ProjectConfig,
	targetDir: string,
	options: { lock?: boolean } = {}
): Promise<{ locked: boolean; uv: boolean; devToolsAdded: string[] }> {
	const pkg = pythonPackageName(config.projectName)
	const manifest = path.join(targetDir, 'pyproject.toml')
	let useUv = true
	let devToolsAdded: string[] = []

	if (await fs.pathExists(manifest)) {
		const existing = await fs.readFile(manifest, 'utf-8')
		useUv = await usesUv(targetDir, existing)
		if (useUv) {
			const result = withDevTools(existing)
			devToolsAdded = result.added
			if (devToolsAdded.length > 0) await fs.writeFile(manifest, result.manifest)
		}
		if (!(await hasPytestFiles(targetDir))) {
			await fs.outputFile(path.join(targetDir, 'tests', 'test_smoke.py'), SMOKE_TEST)
		}
	} else {
		await fs.writeFile(manifest, pyproject(config, pkg))
		const src = path.join(targetDir, 'src', pkg)
		await fs.outputFile(path.join(src, '__init__.py'), initFile(config))
		// PEP 561: tells type checkers the package ships inline types.
		await fs.outputFile(path.join(src, 'py.typed'), '')
		if (isCli(config)) await fs.outputFile(path.join(src, 'cli.py'), cliFile(config))
		await fs.outputFile(path.join(targetDir, 'tests', `test_${pkg}.py`), testFile(config, pkg))
	}

	await copyPreset('ruff', targetDir)
	await copyPreset('mypy', targetDir)
	await copyPreset('pytest', targetDir)
	await ensurePythonGitignore(targetDir)

	await generateEditorConfig(targetDir)
	await fs.appendFile(path.join(targetDir, '.editorconfig'), PYTHON_EDITORCONFIG_SECTION)

	// CI installs with `uv sync --locked`, so the lockfile is what makes the first
	// push green: generate it now when uv is here, say so when it isn't. New dev
	// tools make an existing lockfile stale, so that one is locked again.
	const current =
		devToolsAdded.length === 0 && (await fs.pathExists(path.join(targetDir, 'uv.lock')))
	const locked = current || (useUv && options.lock === true && (await lockWithUv(targetDir)))

	const workflowsDir = path.join(targetDir, '.github', 'workflows')
	await fs.ensureDir(workflowsDir)
	await fs.writeFile(
		path.join(workflowsDir, 'ci.yml'),
		renderPythonWorkflow({ ...(await readPyproject(targetDir)), uv: useUv })
	)

	if (config.gitHooks) await installPythonGitHooks(targetDir)

	if (config.securityAutomation) {
		await generateDependabotConfig(targetDir, useUv ? 'uv' : 'pip')
		await generateCodeQLWorkflow(targetDir, LANGUAGES.python.codeqlLanguages)
	}

	// Before the AI files, which upsert a skills block into the README (#868).
	await writeReadmeUnlessPresent(path.join(targetDir, 'README.md'), readme(config, pkg))

	if (config.aiSetup) await installAiSetup(targetDir)
	return { locked, uv: useUv, devToolsAdded }
}
