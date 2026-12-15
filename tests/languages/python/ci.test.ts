import { join } from 'node:path'
import fs from 'fs-extra'
import { describe, expect, it } from 'vitest'
import {
	parsePyproject,
	pythonGithubJobs,
	readPyproject,
	renderPythonGitLabCI,
	renderPythonWorkflow,
} from '../../../src/languages/python/ci.js'
import { useTmpDir } from '../../helpers/tmp-dir.js'

const newTmpDir = useTmpDir()

describe('parsePyproject', () => {
	it('tests the declared floor and the newest interpreter', () => {
		expect(parsePyproject('requires-python = ">=3.10"\n').pythonVersions).toEqual(['3.10', '3.13'])
	})

	it('reads the Poetry spelling of the same constraint', () => {
		expect(parsePyproject('[tool.poetry.dependencies]\npython = "^3.11"\n').pythonVersions).toEqual(
			['3.11', '3.13']
		)
	})

	it('falls back to a floor when the manifest declares none', () => {
		expect(parsePyproject('[project]\nname = "demo"\n').pythonVersions).toEqual(['3.10', '3.13'])
	})

	// Emitting a matrix entry for an interpreter older than the floor would fail
	// CI on a repo that correctly declared it doesn't support that version.
	it('collapses to one entry when the floor is the newest release', () => {
		expect(parsePyproject('requires-python = ">=3.13"\n').pythonVersions).toEqual(['3.13'])
	})

	it('collapses when the floor is newer than anything we know about', () => {
		expect(parsePyproject('requires-python = ">=3.14"\n').pythonVersions).toEqual(['3.14'])
	})
})

describe('readPyproject', () => {
	it('falls back to the default range with no manifest', async () => {
		expect((await readPyproject(newTmpDir())).pythonVersions).toEqual(['3.10', '3.13'])
	})

	it('reads the floor off disk', async () => {
		const dir = newTmpDir()
		await fs.writeFile(join(dir, 'pyproject.toml'), '[project]\nrequires-python = ">=3.12"\n')
		expect((await readPyproject(dir)).pythonVersions).toEqual(['3.12', '3.13'])
	})
})

describe('pythonGithubJobs', () => {
	const jobs = pythonGithubJobs({ pythonVersions: ['3.10', '3.13'], uv: false })

	it('lints, typechecks and tests', () => {
		expect(jobs.map((j) => j.id)).toEqual(['lint', 'typecheck', 'test'])
	})

	it('runs both halves of ruff — the linter and the formatter', () => {
		const lint = jobs.find((j) => j.id === 'lint')?.steps ?? ''
		expect(lint).toContain('ruff check --output-format=github')
		expect(lint).toContain('ruff format --check')
	})

	// mypy against bare source reports every third-party import as missing.
	it('installs the project before typechecking it', () => {
		const typecheck = jobs.find((j) => j.id === 'typecheck')?.steps ?? ''
		expect(typecheck).toContain('pip install -e .')
		expect(typecheck).toContain('mypy .')
	})

	it('matrixes the test job over the supported interpreters', () => {
		const test = jobs.find((j) => j.id === 'test')
		expect(test?.extra).toContain("- '3.10'")
		expect(test?.extra).toContain("- '3.13'")
		expect(test?.steps).toContain('pytest')
	})
})

describe('renderPythonWorkflow', () => {
	const workflow = renderPythonWorkflow({ pythonVersions: ['3.11', '3.13'], uv: false })

	it('wraps the jobs in the shared skeleton', () => {
		expect(workflow).toContain('check-skip:')
		expect(workflow).toMatch(/^name: 🚀 CI\/CD Pipeline/)
	})

	it('satisfies the Python tests check it is generated for', () => {
		expect(workflow).toMatch(/\bpytest\b/)
	})

	it('runs on Linux — nothing here needs a mac runner', () => {
		expect(workflow).not.toContain('macos')
	})
})

describe('renderPythonGitLabCI', () => {
	const ci = renderPythonGitLabCI({ pythonVersions: ['3.10', '3.13'], uv: false })

	it('pins the image to the newest supported interpreter', () => {
		expect(ci).toContain('image: python:3.13')
	})

	it('derives its stages from the jobs', () => {
		expect(ci).toContain('stages:\n  - lint\n  - test')
	})

	it('runs ruff and pytest', () => {
		expect(ci).toContain('ruff check')
		expect(ci).toContain('- pytest')
	})
})

describe('uv-managed repos (#1089)', () => {
	it('detects uv from the lockfile, [tool.uv] or a PEP 735 dependency group', () => {
		expect(parsePyproject('[project]\nname = "x"\n').uv).toBe(false)
		expect(parsePyproject('[project]\nname = "x"\n', true).uv).toBe(true)
		expect(parsePyproject('[tool.uv]\nmanaged = true\n').uv).toBe(true)
		expect(parsePyproject('[dependency-groups]\ndev = ["pytest"]\n').uv).toBe(true)
	})

	it('reads uv.lock off disk', async () => {
		const dir = newTmpDir()
		await fs.writeFile(join(dir, 'pyproject.toml'), '[project]\nname = "x"\n')
		expect((await readPyproject(dir)).uv).toBe(false)
		await fs.writeFile(join(dir, 'uv.lock'), 'version = 1\n')
		expect((await readPyproject(dir)).uv).toBe(true)
	})

	it('installs with setup-uv and runs every tool through uv run', () => {
		const workflow = renderPythonWorkflow({ pythonVersions: ['3.10', '3.13'], uv: true })
		expect(workflow).toContain('astral-sh/setup-uv@')
		expect(workflow).toContain('uv sync --locked')
		for (const cmd of [
			'uv run ruff check',
			'uv run ruff format --check',
			'uv run mypy .',
			'uv run pytest',
		]) {
			expect(workflow).toContain(cmd)
		}
		// The matrix still drives the interpreter, through setup-uv.
		expect(workflow).toContain("python-version: '${{ matrix.python-version }}'")
		expect(workflow).not.toContain('pip install')
	})

	it('keeps the pip flow for a repo that is not on uv', () => {
		const workflow = renderPythonWorkflow({ pythonVersions: ['3.10', '3.13'], uv: false })
		expect(workflow).toContain('pip install')
		expect(workflow).not.toContain('setup-uv')
	})

	it('runs GitLab on uv’s own image', () => {
		const ci = renderPythonGitLabCI({ pythonVersions: ['3.10', '3.13'], uv: true })
		expect(ci).toContain('ghcr.io/astral-sh/uv:python3.13')
		expect(ci).toContain('uv run pytest')
	})
})

describe('requirements.txt in the pip flow (#1134)', () => {
	const base = { pythonVersions: ['3.10', '3.13'], uv: false }
	const withReq = { ...base, requirements: true }

	it('detects requirements.txt off disk, with or without a pyproject.toml', async () => {
		const bare = newTmpDir()
		expect((await readPyproject(bare)).requirements).toBe(false)
		await fs.writeFile(join(bare, 'requirements.txt'), 'requests\n')
		expect((await readPyproject(bare)).requirements).toBe(true)

		const full = newTmpDir()
		await fs.writeFile(join(full, 'pyproject.toml'), '[project]\nrequires-python = ">=3.12"\n')
		expect((await readPyproject(full)).requirements).toBe(false)
		await fs.writeFile(join(full, 'requirements.txt'), 'requests\n')
		expect((await readPyproject(full)).requirements).toBe(true)
	})

	it('installs it before the project in the typecheck and test jobs', () => {
		for (const id of ['typecheck', 'test']) {
			const steps = pythonGithubJobs(withReq).find((j) => j.id === id)?.steps ?? ''
			const req = steps.indexOf('pip install -r requirements.txt')
			expect(req).toBeGreaterThan(-1)
			expect(req).toBeLessThan(steps.indexOf('pip install -e .'))
		}
	})

	it('emits the same CI as before when the repo has no requirements file', () => {
		expect(renderPythonWorkflow(base)).not.toContain('requirements.txt')
		expect(renderPythonWorkflow({ ...base, requirements: false })).toBe(renderPythonWorkflow(base))
		expect(renderPythonGitLabCI(base)).not.toContain('requirements.txt')
	})

	it('installs it on GitLab before the project', () => {
		const ci = renderPythonGitLabCI(withReq)
		expect(ci.indexOf('pip install -r requirements.txt')).toBeGreaterThan(-1)
		expect(ci.indexOf('pip install -r requirements.txt')).toBeLessThan(
			ci.indexOf('pip install -e .')
		)
	})

	it('leaves the uv flow alone', () => {
		expect(renderPythonWorkflow({ ...withReq, uv: true })).not.toContain('requirements.txt')
	})
})
