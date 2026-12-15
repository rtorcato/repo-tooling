import { join } from 'node:path'
import fs from 'fs-extra'
import { describe, expect, it } from 'vitest'
import { BASE_FIXERS } from '../../../src/base/fixers.js'
import { runDoctor } from '../../../src/cli/commands/doctor.js'
import { FIXERS } from '../../../src/languages/js/fixers.js'
import { checkPythonGitignore, runPythonChecks } from '../../../src/languages/python/checks.js'
import { PYTHON_FIXERS } from '../../../src/languages/python/fixers.js'
import { ensurePythonGitignore } from '../../../src/languages/python/gitignore.js'
import { getFixTargetForCheck } from '../../../src/cli/commands/fix-targets.js'
import { SWIFT_FIXERS } from '../../../src/languages/swift/fixers.js'
import { useTmpDir } from '../../helpers/tmp-dir.js'

const newTmpDir = useTmpDir()

function fixer(target: string) {
	const found = PYTHON_FIXERS.find((f) => f.target === target)
	if (!found) throw new Error(`no python fixer: ${target}`)
	return found
}

const ctx = (targetDir: string) => ({
	targetDir,
	pkg: null,
	result: { check: 'x', status: 'missing' as const, detail: '' },
	lock: null,
})

/** The marker that makes detectLanguage resolve the Python module. */
async function pythonRepo(dir: string): Promise<string> {
	await fs.writeFile(join(dir, 'pyproject.toml'), '[project]\nrequires-python = ">=3.10"\n')
	return dir
}

describe('python fixers', () => {
	// A fixer whose appliesTo doesn't match a real check name is dead code: `fix`
	// looks fixers up by check, so it would simply never run.
	it('every fixer resolves a check doctor actually emits for a Python repo', async () => {
		const dir = await pythonRepo(newTmpDir())
		const emitted = new Set((await runDoctor(dir)).map((r) => r.check))
		for (const f of PYTHON_FIXERS) {
			for (const check of f.appliesTo) {
				expect(emitted, `${f.target} → ${check}`).toContain(check)
			}
		}
	})

	it('uses target names that do not collide with the other fixer sets', () => {
		// `fix --list` shows every language's fixers in one list.
		const taken = new Set([...FIXERS, ...BASE_FIXERS, ...SWIFT_FIXERS].map((f) => f.target))
		for (const f of PYTHON_FIXERS) expect(taken).not.toContain(f.target)
	})

	// #303, in the Python shape: doctor reports the base findings, so `fix` has to
	// have a fixer for them rather than returning `unsupported` for every one.
	it('base + Python fixers cover every check doctor emits for a Python repo', async () => {
		const dir = await pythonRepo(newTmpDir())
		const fixable = new Set([...BASE_FIXERS, ...PYTHON_FIXERS].flatMap((f) => f.appliesTo))
		const uncovered = (await runDoctor(dir))
			.map((r) => r.check)
			.filter((check) => !fixable.has(check))
		// `language` and `Monorepo` are informational. `Git identity` is unfixable
		// by design (#328) — only the operator knows their own address. `README
		// badges` needs a package.json to build from, which a
		// Python repo hasn't got. `pyproject.toml`, `Python dev tools` and
		// `Python tests` are content only the project can write. `Release gate` and
		// `Release environment` (#429) are covered by the base `release-environment` fixer.
		expect(uncovered).toEqual([
			'language',
			'Monorepo',
			'Git identity',
			'Git author history',
			// #1038: which repo-tooling release to trust is a human call, so no fixer picks a SHA.
			'Reusable workflow pins',
			'Docs check',
			// #754: secret values can't be read back, so moving one is manual.
			'Release secrets',
			// #1043: who may approve a release is a human call, so no fixer edits it.
			'Release reviewers',
			'Repository secrets',
			// #1057: description and topics are the owner's words, so doctor only prints the gh command.
			'Repository metadata',
			'README badges',
			'pyproject.toml',
			'Python dev tools',
			'Python tests',
		])
	})

	it('ruff writes a config the Ruff check accepts', async () => {
		const dir = newTmpDir()
		const { filesWritten } = await fixer('ruff').run(ctx(dir))
		expect(filesWritten).toEqual(['ruff.toml'])
		expect((await runPythonChecks(dir)).find((r) => r.check === 'Ruff')?.status).toBe('ok')
	})

	it('mypy writes a config the mypy check accepts', async () => {
		const dir = newTmpDir()
		const { filesWritten } = await fixer('mypy').run(ctx(dir))
		expect(filesWritten).toEqual(['mypy.ini'])
		expect((await runPythonChecks(dir)).find((r) => r.check === 'mypy')?.status).toBe('ok')
	})

	it('pytest writes a config the pytest check accepts', async () => {
		const dir = newTmpDir()
		const { filesWritten } = await fixer('pytest').run(ctx(dir))
		expect(filesWritten).toEqual(['pytest.ini'])
		expect((await runPythonChecks(dir)).find((r) => r.check === 'pytest')?.status).toBe('ok')
	})

	it('python-ci writes a workflow that satisfies the Python tests check', async () => {
		const dir = await pythonRepo(newTmpDir())
		await fs.outputFile(join(dir, 'tests/test_demo.py'), '')
		const { filesWritten } = await fixer('python-ci').run(ctx(dir))
		expect(filesWritten).toEqual(['.github/workflows/ci.yml'])
		const results = await runPythonChecks(dir)
		expect(results.find((r) => r.check === 'Python tests')?.status).toBe('ok')
	})

	it('python-gitlab-ci writes a pipeline that runs the suite', async () => {
		const dir = await pythonRepo(newTmpDir())
		const { filesWritten } = await fixer('python-gitlab-ci').run(ctx(dir))
		expect(filesWritten).toEqual(['.gitlab-ci.yml'])
		expect(await fs.readFile(join(dir, '.gitlab-ci.yml'), 'utf-8')).toContain('pytest')
	})

	it('python-git-hooks writes hooks the base Git hooks / Pre-push checks accept', async () => {
		const dir = await pythonRepo(newTmpDir())
		const { filesWritten } = await fixer('python-git-hooks').run(ctx(dir))
		expect(filesWritten).toEqual(['.githooks/pre-commit', '.githooks/pre-push'])
		expect(await fs.readFile(join(dir, '.githooks/pre-push'), 'utf-8')).toContain('pytest')
		// Executable, or git silently ignores the hook.
		expect((await fs.stat(join(dir, '.githooks/pre-commit'))).mode & 0o111).toBeTruthy()

		const results = await runDoctor(dir)
		expect(results.find((r) => r.check === 'Git hooks')?.status).toBe('ok')
		expect(results.find((r) => r.check === 'Pre-push hook')?.status).toBe('ok')
	})

	// uv installs the dev tools into `.venv`, which a hook never has on PATH (#1112).
	it.each([
		['uv.lock', ''],
		['pyproject.toml', '[dependency-groups]\ndev = ["ruff"]\n'],
	])('python-git-hooks goes through uv run when %s marks a uv repo', async (file, body) => {
		const dir = newTmpDir()
		await fs.writeFile(join(dir, file), body)
		await fixer('python-git-hooks').run(ctx(dir))

		const preCommit = await fs.readFile(join(dir, '.githooks/pre-commit'), 'utf-8')
		expect(preCommit).toContain('uv run ruff format\nuv run ruff check --fix')
		const prePush = await fs.readFile(join(dir, '.githooks/pre-push'), 'utf-8')
		expect(prePush).toContain('uv run ruff check\nuv run mypy .\nuv run pytest')
	})

	it('python-git-hooks calls the tools directly in a pip repo', async () => {
		const dir = await pythonRepo(newTmpDir())
		await fixer('python-git-hooks').run(ctx(dir))
		expect(await fs.readFile(join(dir, '.githooks/pre-commit'), 'utf-8')).not.toContain('uv run')
	})

	// No .git in the temp dir: an unguarded `git config` would walk up and
	// rewrite whatever repo the tmp dir happens to sit inside.
	it('python-git-hooks does not touch git config outside a repo', async () => {
		const dir = newTmpDir()
		await expect(fixer('python-git-hooks').run(ctx(dir))).resolves.toBeTruthy()
	})
})

describe('ensurePythonGitignore', () => {
	it('creates the file when absent and satisfies the check', async () => {
		const dir = newTmpDir()
		expect(await ensurePythonGitignore(dir)).toEqual(['.gitignore'])
		expect((await checkPythonGitignore(dir)).status).toBe('ok')
	})

	it('appends to an existing .gitignore without dropping its entries', async () => {
		const dir = newTmpDir()
		await fs.writeFile(join(dir, '.gitignore'), 'secrets.env\n')
		await ensurePythonGitignore(dir)
		const contents = await fs.readFile(join(dir, '.gitignore'), 'utf-8')
		expect(contents).toContain('secrets.env')
		expect((await checkPythonGitignore(dir)).status).toBe('ok')
	})

	it('does not duplicate an entry the repo already ignores', async () => {
		const dir = newTmpDir()
		await fs.writeFile(join(dir, '.gitignore'), '__pycache__/\nnotes.md\n')
		await ensurePythonGitignore(dir)
		const contents = await fs.readFile(join(dir, '.gitignore'), 'utf-8')
		expect(contents.match(/^__pycache__\/$/gm)).toHaveLength(1)
		expect((await checkPythonGitignore(dir)).status).toBe('ok')
	})

	it('is a no-op when everything is already covered', async () => {
		const dir = newTmpDir()
		await fs.writeFile(join(dir, '.gitignore'), '__pycache__/\n.venv/\n.pytest_cache/\n')
		expect(await ensurePythonGitignore(dir)).toEqual([])
	})
})

describe('python-lockfile and uv-lock (#1089)', () => {
	const fixer = (target: string) => {
		const found = PYTHON_FIXERS.find((f) => f.target === target)
		if (!found) throw new Error(`no ${target} fixer`)
		return found
	}

	it('python-lockfile records the library preset', async () => {
		const dir = await pythonRepo(newTmpDir())
		await fixer('python-lockfile').run({ targetDir: dir } as never)
		const lock = await fs.readJson(join(dir, '.repo-tooling.json'))
		expect(lock.record.config).toMatchObject({ language: 'python', projectType: 'library' })
	})

	it('python-lockfile records the cli preset when pyproject declares scripts', async () => {
		const dir = newTmpDir()
		await fs.writeFile(
			join(dir, 'pyproject.toml'),
			'[project]\nrequires-python = ">=3.10"\n[project.scripts]\ntool = "tool:main"\n'
		)
		await fixer('python-lockfile').run({ targetDir: dir } as never)
		const lock = await fs.readJson(join(dir, '.repo-tooling.json'))
		expect(lock.record.config.projectType).toBe('cli')
	})

	it('doctor suggests both for a Python repo', () => {
		expect(getFixTargetForCheck('lockfile', 'python')).toBe('python-lockfile')
		expect(getFixTargetForCheck('uv', 'python')).toBe('uv-lock')
	})
})

describe('python-ci for a package below the repo root (#1114)', () => {
	const file = '.github/workflows/python-packages-pylib.yml'

	async function workspace() {
		const root = newTmpDir()
		const pkg = join(root, 'packages', 'pylib')
		await fs.ensureDir(join(root, '.git'))
		await fs.outputFile(join(root, '.github/workflows/ci.yml'), 'name: root\n')
		await fs.ensureDir(join(pkg, 'tests'))
		await pythonRepo(pkg)
		return { root, pkg }
	}
	const testsStatus = async (pkg: string) =>
		(await runDoctor(pkg)).find((r) => r.check === 'Python tests')?.status

	it('writes a root workflow that works in the package, and the drift clears', async () => {
		const { root, pkg } = await workspace()
		expect(await testsStatus(pkg)).toBe('drift')

		const { filesWritten } = await fixer('python-ci').run({ ...ctx(pkg), root })

		expect(filesWritten).toEqual([join('..', '..', file)])
		expect(await fs.pathExists(join(pkg, '.github'))).toBe(false)
		expect(await fs.readFile(join(root, '.github/workflows/ci.yml'), 'utf-8')).toBe('name: root\n')
		const workflow = await fs.readFile(join(root, file), 'utf-8')
		expect(workflow).toContain('name: "Python (packages/pylib)"')
		expect(workflow.match(/working-directory: "packages\/pylib"/g)).toHaveLength(3)
		// Nothing may share a check name with the root ci.yml's required gate.
		expect(workflow).not.toMatch(/^ {2}ci:/m)
		expect(workflow).toMatch(/^ {2}python-packages-pylib:/m)
		expect(await testsStatus(pkg)).toBe('ok')
	})

	it('leaves an edited workflow that still runs pytest alone', async () => {
		const { root, pkg } = await workspace()
		await fs.writeFile(join(root, file), 'run: pytest -x\n')

		const { filesWritten } = await fixer('python-ci').run({ ...ctx(pkg), root })

		expect(filesWritten).toEqual([])
		expect(await fs.readFile(join(root, file), 'utf-8')).toBe('run: pytest -x\n')
	})
})
