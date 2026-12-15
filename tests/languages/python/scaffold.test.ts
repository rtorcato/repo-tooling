import { join } from 'node:path'
import fs from 'fs-extra'
import { describe, expect, it } from 'vitest'
import { checkGitHooks, checkPrePushHook } from '../../../src/base/checks.js'
import { buildPresetConfig, computeFileList } from '../../../src/cli/commands/setup-presets.js'
import { runDoctor } from '../../../src/cli/commands/doctor.js'
import { PYTHON_GIT_HOOKS, runPythonChecks } from '../../../src/languages/python/checks.js'
import {
	generatePythonProject,
	pythonDistName,
	pythonFileList,
	pythonNameProblem,
	pythonPackageName,
	withDevTools,
} from '../../../src/languages/python/scaffold.js'
import { useTmpDir } from '../../helpers/tmp-dir.js'

const newTmpDir = useTmpDir()

/** Scaffold a preset into a fresh dir, without locking (that needs uv and the network). */
async function scaffold(
	preset: 'python-library' | 'python-cli' = 'python-library',
	name = 'my-py-lib'
) {
	const dir = newTmpDir()
	await generatePythonProject(buildPresetConfig(preset, name), dir)
	return dir
}

describe('pythonNameProblem', () => {
	it.each(['class', 'import', 'async', '@org/lambda'])('rejects the keyword %s', (name) => {
		expect(pythonNameProblem(name)).toMatch(/keyword/)
	})

	it.each(['logging', 'test', 'json', 'Types', 'asyncio', 'distutils'])(
		'rejects the stdlib module %s',
		(name) => {
			expect(pythonNameProblem(name)).toMatch(/standard-library/)
		}
	)

	it.each(['pytest', 'ruff', 'mypy', 'hatchling', 'Ruff'])(
		'rejects the scaffold tool %s',
		(name) => {
			expect(pythonNameProblem(name)).toMatch(/depend on itself/)
		}
	)

	it.each(['my-py-lib', '@org/acme-kit', 'logging-utils', 'pytest-helpers', '2fa-kit', '---'])(
		'accepts %s',
		(name) => {
			expect(pythonNameProblem(name)).toBeNull()
		}
	)
})

describe('pythonPackageName', () => {
	it('snake-cases a hyphenated repo name', () => {
		expect(pythonPackageName('my-py-lib')).toBe('my_py_lib')
	})

	it('drops an npm-style scope and mixed case', () => {
		expect(pythonPackageName('@org/My.Cool Lib')).toBe('my_cool_lib')
	})

	// Import names are identifiers, so neither of these can be used raw.
	it('prefixes a leading digit', () => {
		expect(pythonPackageName('2fa-kit')).toBe('pkg_2fa_kit')
	})

	it('falls back to package when nothing usable survives', () => {
		expect(pythonPackageName('---')).toBe('package')
	})
})

describe('pythonDistName', () => {
	it('normalises the way PEP 503 does', () => {
		expect(pythonDistName('My_Py.Lib')).toBe('my-py-lib')
	})
})

describe('python presets', () => {
	it('python-library is a Python config with no JS tool choices', () => {
		const config = buildPresetConfig('python-library', 'demo')
		expect(config).toMatchObject({
			language: 'python',
			projectType: 'library',
			linting: { tool: 'none' },
			testing: { framework: 'none' },
			commitLint: false,
			semanticRelease: false,
		})
	})

	it('python-cli differs only in project type', () => {
		expect(buildPresetConfig('python-cli', 'demo').projectType).toBe('cli')
	})

	it('dry-run lists exactly what the scaffolder writes, bar uv.lock', async () => {
		for (const preset of ['python-library', 'python-cli'] as const) {
			const dir = newTmpDir()
			const config = buildPresetConfig(preset, 'demo-pkg')
			await generatePythonProject(config, dir)
			const listed = computeFileList(config).filter(
				(f) => f !== '.repo-tooling.json' && f !== 'uv.lock'
			)
			for (const file of listed) expect(await fs.pathExists(join(dir, file)), file).toBe(true)
			expect(pythonFileList(config)).toEqual(computeFileList(config))
		}
	})
})

describe('generatePythonProject', () => {
	it('writes a src-layout package, a test and PEP 561 marker', async () => {
		const dir = await scaffold()
		for (const file of [
			'pyproject.toml',
			'src/my_py_lib/__init__.py',
			'src/my_py_lib/py.typed',
			'tests/test_my_py_lib.py',
			'ruff.toml',
			'mypy.ini',
			'pytest.ini',
			'.github/workflows/ci.yml',
			'.github/dependabot.yml',
			'.github/workflows/codeql.yml',
			'.githooks/pre-commit',
			'.githooks/pre-push',
			'README.md',
		]) {
			expect(await fs.pathExists(join(dir, file)), file).toBe(true)
		}
	})

	it('writes no JS artefacts', async () => {
		const dir = await scaffold()
		for (const file of ['package.json', 'tsconfig.json', 'biome.json', 'pnpm-workspace.yaml']) {
			expect(await fs.pathExists(join(dir, file)), file).toBe(false)
		}
	})

	it('declares PEP 621 metadata, a Python floor and a uv dev group', async () => {
		const dir = await scaffold()
		const pyproject = await fs.readFile(join(dir, 'pyproject.toml'), 'utf-8')
		expect(pyproject).toContain('name = "my-py-lib"')
		expect(pyproject).toContain('requires-python = ">=3.10"')
		expect(pyproject).toContain('[dependency-groups]')
		for (const tool of ['ruff', 'mypy', 'pytest']) expect(pyproject).toContain(`"${tool}>=`)
		expect(pyproject).not.toContain('[project.scripts]')
	})

	it('python-cli adds an entry point and a CLI module', async () => {
		const dir = await scaffold('python-cli', 'my-tool')
		const pyproject = await fs.readFile(join(dir, 'pyproject.toml'), 'utf-8')
		expect(pyproject).toContain('[project.scripts]\nmy-tool = "my_tool.cli:main"')
		expect(await fs.pathExists(join(dir, 'src/my_tool/cli.py'))).toBe(true)
		const test = await fs.readFile(join(dir, 'tests/test_my_tool.py'), 'utf-8')
		expect(test).toContain('from my_tool.cli import main')
	})

	it('emits a Dependabot uv block and a uv CI workflow', async () => {
		const dir = await scaffold()
		const dependabot = await fs.readFile(join(dir, '.github/dependabot.yml'), 'utf-8')
		expect(dependabot).toContain('package-ecosystem: uv')
		expect(dependabot).not.toContain('package-ecosystem: pip')
		const ci = await fs.readFile(join(dir, '.github/workflows/ci.yml'), 'utf-8')
		expect(ci).toContain('uv sync --locked')
	})

	it('scaffolds a 4-space editorconfig section for Python', async () => {
		const dir = await scaffold()
		expect(await fs.readFile(join(dir, '.editorconfig'), 'utf-8')).toContain('[*.py]')
	})

	it('commits node-free git hooks the base checks accept', async () => {
		const dir = await scaffold()
		expect((await checkGitHooks(dir, PYTHON_GIT_HOOKS)).status).toBe('ok')
		expect((await checkPrePushHook(dir, PYTHON_GIT_HOOKS)).status).toBe('ok')
	})

	// Only uv.lock is missing: setup generates it when uv is on PATH.
	it('passes its own Python checks bar the lockfile it could not generate', async () => {
		const dir = await scaffold()
		const results = await runPythonChecks(dir)
		expect(results.map((r) => `${r.check}: ${r.status}`)).toEqual([
			'pyproject.toml: ok',
			'uv: drift',
			'Ruff: ok',
			'mypy: ok',
			'pytest: ok',
			'Python dev tools: ok',
			'Python .gitignore: ok',
			'Python tests: ok',
		])
		await fs.writeFile(join(dir, 'uv.lock'), 'version = 1\n')
		expect((await runPythonChecks(dir)).every((r) => r.status === 'ok')).toBe(true)
	})

	const legacy = '[project]\nname = "legacy"\nversion = "9.9.9"\nrequires-python = ">=3.11"\n'
	const preset = () => buildPresetConfig('python-library', 'other-name')

	// CI runs `uv run ruff`, so the tools have to be in the group `uv sync` installs (#1113).
	it('adds only the dev group to an existing pyproject.toml, and no package', async () => {
		const dir = newTmpDir()
		await fs.writeFile(join(dir, 'pyproject.toml'), legacy)
		const result = await generatePythonProject(preset(), dir)

		expect(result).toMatchObject({ uv: true, devToolsAdded: ['mypy', 'pytest', 'ruff'] })
		expect(await fs.readFile(join(dir, 'pyproject.toml'), 'utf-8')).toBe(
			`${legacy}\n[dependency-groups]\ndev = [\n    "mypy>=1.13",\n    "pytest>=8",\n    "ruff>=0.8",\n]\n`
		)
		expect(await fs.pathExists(join(dir, 'src'))).toBe(false)
		expect(await fs.readFile(join(dir, 'tests/test_smoke.py'), 'utf-8')).toContain('def test_smoke')
		const ci = await fs.readFile(join(dir, '.github/workflows/ci.yml'), 'utf-8')
		expect(ci).toContain('uv run ruff')
	})

	it('writes no placeholder test where tests already exist', async () => {
		const dir = newTmpDir()
		await fs.writeFile(join(dir, 'pyproject.toml'), legacy)
		await fs.outputFile(join(dir, 'tests/test_real.py'), '')
		await generatePythonProject(preset(), dir)
		expect(await fs.pathExists(join(dir, 'tests/test_smoke.py'))).toBe(false)
	})

	// An old lockfile would fail `uv sync --locked` once the dev group grows.
	it('does not call a lockfile current after adding dev tools', async () => {
		const dir = newTmpDir()
		await fs.writeFile(join(dir, 'pyproject.toml'), legacy)
		await fs.writeFile(join(dir, 'uv.lock'), 'version = 1\n')
		expect((await generatePythonProject(preset(), dir)).locked).toBe(false)
	})

	// A workspace root has no [project] table but is already on uv.
	it('keeps a uv workspace root on uv throughout', async () => {
		const dir = newTmpDir()
		await fs.writeFile(join(dir, 'pyproject.toml'), '[tool.uv.workspace]\nmembers = ["pkgs/*"]\n')
		const result = await generatePythonProject(preset(), dir)

		expect(result).toMatchObject({ uv: true, devToolsAdded: ['mypy', 'pytest', 'ruff'] })
		const ci = await fs.readFile(join(dir, '.github/workflows/ci.yml'), 'utf-8')
		expect(ci).toContain('uv sync --locked')
		const dependabot = await fs.readFile(join(dir, '.github/dependabot.yml'), 'utf-8')
		expect(dependabot).toContain('package-ecosystem: uv')
	})

	it('writes a placeholder test where tests/ holds no test file', async () => {
		const dir = newTmpDir()
		await fs.writeFile(join(dir, 'pyproject.toml'), legacy)
		await fs.outputFile(join(dir, 'tests/__init__.py'), '')
		await generatePythonProject(preset(), dir)
		expect(await fs.pathExists(join(dir, 'tests/test_smoke.py'))).toBe(true)
	})

	it.each([
		[
			'Poetry with dependency groups',
			'[tool.poetry]\nname = "legacy"\n\n[dependency-groups]\ndev = []\n',
			'poetry.lock',
		],
		['a requirements file', legacy, 'requirements.txt'],
		['Poetry', '[tool.poetry]\nname = "legacy"\n', 'poetry.lock'],
	])('keeps the pip flow for a repo on %s', async (_label, manifest, other) => {
		const dir = newTmpDir()
		await fs.writeFile(join(dir, 'pyproject.toml'), manifest)
		await fs.writeFile(join(dir, other), '')
		const result = await generatePythonProject(preset(), dir)

		expect(result).toMatchObject({ uv: false, devToolsAdded: [] })
		expect(await fs.readFile(join(dir, 'pyproject.toml'), 'utf-8')).toBe(manifest)
		const ci = await fs.readFile(join(dir, '.github/workflows/ci.yml'), 'utf-8')
		expect(ci).not.toContain('uv sync')
		const dependabot = await fs.readFile(join(dir, '.github/dependabot.yml'), 'utf-8')
		expect(dependabot).toContain('package-ecosystem: pip')
	})

	it('runs a clean doctor for the scaffolded CI once the lockfile exists', async () => {
		const dir = await scaffold()
		await fs.writeFile(join(dir, 'uv.lock'), 'version = 1\n')
		const results = await runDoctor(dir, { offline: true })
		const ci = results.find((r) => r.check === 'GitHub Actions')
		expect(ci?.status).toBe('ok')
	})
})

describe('withDevTools', () => {
	const tools = ['mypy', 'pytest', 'ruff']

	it.each([
		['an inline dev array', '[dependency-groups]\ndev = ["pytest>=7"]\n', ['mypy', 'ruff']],
		['a multiline dev array', '[dependency-groups]\ndev = [\n    "ruff",\n]\n', ['mypy', 'pytest']],
		['an empty dev array', '[dependency-groups]\ndev = []\n', tools],
		['a table with no dev key', '[dependency-groups]\ndocs = ["ruff"]\n', tools],
		['a table followed by another', '[dependency-groups]\n\n[tool.x]\ndev = ["ruff"]\n', tools],
		['no trailing newline', '[project]\nname = "x"', tools],
		['an indented dev key', '[dependency-groups]\n  dev = ["ruff"]\n', ['mypy', 'pytest']],
		['an indented table', '  [dependency-groups]\n  dev = ["ruff"]\n', ['mypy', 'pytest']],
		['a quoted dev key', '[dependency-groups]\n"dev" = ["ruff"]\n', ['mypy', 'pytest']],
		['an indented next key', '[dependency-groups]\n  dev = []\n  docs = ["ruff"]\n', tools],
	])('fills %s without dropping anything', (_label, manifest, added) => {
		const result = withDevTools(manifest)
		expect(result.added).toEqual(added)
		// Insert-only: every original line is still there, and a second pass is a no-op.
		for (const line of manifest.split('\n').filter((l) => !/^\s*"?dev"? = /.test(l))) {
			expect(result.manifest).toContain(line)
		}
		expect(result.manifest.match(/^\s*\[dependency-groups\]/gm)).toHaveLength(1)
		expect(result.manifest.split(/^\s*\[tool/m)[0]?.match(/^\s*"?dev"? =/gm)).toHaveLength(1)
		expect(withDevTools(result.manifest)).toEqual({ manifest: result.manifest, added: [] })
	})

	it('adds no table beside a dotted dependency-groups key', () => {
		const manifest = 'dependency-groups.dev = ["ruff"]\n'
		expect(withDevTools(manifest)).toEqual({ manifest, added: [] })
	})

	it('does not count a look-alike package as the tool', () => {
		const manifest = '[dependency-groups]\ndev = ["pytest-cov", "ruff-lsp"]\n'
		expect(withDevTools(manifest).added).toEqual(tools)
	})
})
