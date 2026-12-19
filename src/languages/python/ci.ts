/**
 * Python CI generation (#290), built on the language-agnostic skeleton in
 * `src/base/ci.ts`. No `setup-node`, no `pnpm` — the Python path runs on Linux
 * with `actions/setup-python` and pip.
 *
 * Like the Swift path there's no `ProjectConfig` to read: the one fact CI needs
 * beyond the fixed job shapes — which interpreters to test on — is declared in
 * pyproject.toml, so the matrix is derived from the repo itself.
 */
import path from 'node:path'
import fs from 'fs-extra'
import { type CiJob, type GitLabSpec, renderGitHubWorkflow, renderGitLabCI } from '../../base/ci.js'

/**
 * The newest interpreter the emitted matrix tests against, and the one the
 * single-interpreter jobs (lint, typecheck) run on.
 *
 * ponytail: a constant, bumped by hand once a year when CPython ships a minor.
 * Resolving "latest" at generation time would need a network call from a
 * generator whose whole job is emitting text.
 */
const LATEST_PYTHON = '3.13'

/** The oldest interpreter to assume when pyproject declares no floor. */
const DEFAULT_FLOOR = '3.10'

/** The pip-flow dependency manifest CI installs when the repo has one (#1134). */
const REQUIREMENTS_FILE = 'requirements.txt'

export interface PythonProject {
	/**
	 * Interpreter versions for the test matrix, oldest first. Two points — the
	 * declared floor and the newest release — rather than every minor between:
	 * breaks show up at the ends of the range (a removed 3.9 builtin, a new 3.13
	 * deprecation), and the middle costs runner minutes to re-prove them absent.
	 */
	pythonVersions: string[]
	/**
	 * The repo is managed with uv (#1089): CI installs with `astral-sh/setup-uv` and
	 * runs every tool through `uv run`, so the versions CI uses are the ones the
	 * lockfile pins. Anything else keeps the plain pip flow.
	 */
	uv: boolean
	/**
	 * A `requirements.txt` sits next to pyproject.toml (#1134). The pip flow installs
	 * it before the project and the tools, so a repo that declares its dependencies
	 * there doesn't die with `ImportError` on the first third-party import. Absent
	 * (or false) keeps the CI exactly as it was.
	 */
	requirements?: boolean
}

const minorOf = (version: string): number => Number.parseInt(version.split('.')[1] ?? '0', 10)

/**
 * Pull the supported-Python floor out of a pyproject.toml. A regex rather than
 * a TOML parser: this is one key, and a parser is a dependency the CLI would
 * carry solely to read it.
 */
export function parsePyproject(
	contents: string,
	hasUvLock = false,
	hasRequirements = false
): PythonProject {
	// PEP 621 `requires-python = ">=3.10"`, or Poetry's
	// `python = "^3.11"` under [tool.poetry.dependencies].
	const constraint =
		contents.match(/^requires-python\s*=\s*["']([^"']+)["']/m)?.[1] ??
		contents.match(/^\s*python\s*=\s*["']([^"']+)["']/m)?.[1] ??
		''
	const floor = constraint.match(/(\d+\.\d+)/)?.[1] ?? DEFAULT_FLOOR

	// A floor at or above the newest release we know about collapses the matrix
	// to one entry rather than emitting a version that doesn't exist yet.
	const versions = minorOf(floor) >= minorOf(LATEST_PYTHON) ? [floor] : [floor, LATEST_PYTHON]
	// `uv.lock` is the strongest signal; `[tool.uv]` and `[dependency-groups]`
	// (PEP 735, what `uv add --dev` writes) cover a repo that hasn't locked yet.
	// Without a lockfile, a Poetry project stays Poetry's even with those groups.
	const uv =
		hasUvLock ||
		(!/^[ \t]*\[tool\.poetry\b/m.test(contents) &&
			/^[ \t]*(\[(tool\.uv|dependency-groups)\b|dependency-groups[ \t]*\.)/m.test(contents))
	return { pythonVersions: versions, uv, requirements: hasRequirements }
}

export async function readPyproject(dir: string): Promise<PythonProject> {
	const filepath = path.join(dir, 'pyproject.toml')
	const hasUvLock = await fs.pathExists(path.join(dir, 'uv.lock'))
	const hasRequirements = await fs.pathExists(path.join(dir, REQUIREMENTS_FILE))
	if (!(await fs.pathExists(filepath))) {
		return {
			pythonVersions: [DEFAULT_FLOOR, LATEST_PYTHON],
			uv: hasUvLock,
			requirements: hasRequirements,
		}
	}
	return parsePyproject(await fs.readFile(filepath, 'utf-8'), hasUvLock, hasRequirements)
}

/** Checkout + interpreter. `cache: pip` keys off the manifests pip resolves from. */
function pythonSetup(version: string): string {
	return `      - name: 📦 Checkout repository
        uses: actions/checkout@v7

      - name: 🐍 Set up Python ${version}
        uses: actions/setup-python@v6
        with:
          python-version: '${version}'
          cache: pip`
}

/** Checkout, uv and the interpreter, then the locked environment. */
function uvSetup(version: string): string {
	return `      - name: 📦 Checkout repository
        uses: actions/checkout@v7

      - name: 🐍 Set up uv and Python ${version}
        uses: astral-sh/setup-uv@v10
        with:
          python-version: '${version}'
          enable-cache: true

      - name: 📦 Install dependencies
        run: uv sync --locked`
}

function uvGithubJobs(project: PythonProject): CiJob[] {
	return [
		{
			id: 'lint',
			steps: `${uvSetup(LATEST_PYTHON)}

      - name: 🔍 ruff check
        run: uv run ruff check --output-format=github

      - name: 🎨 ruff format --check
        run: uv run ruff format --check`,
		},
		{
			id: 'typecheck',
			steps: `${uvSetup(LATEST_PYTHON)}

      - name: 🔎 mypy
        run: uv run mypy .`,
		},
		{
			id: 'test',
			extra: matrixExtra(project),
			steps: `${uvSetup('${{ matrix.python-version }}')}

      - name: 🧪 pytest
        run: uv run pytest`,
		},
	]
}

function matrixExtra(project: PythonProject): string {
	return `    name: pytest \${{ matrix.python-version }}
    strategy:
      fail-fast: false
      matrix:
        python-version:
${project.pythonVersions.map((v) => `          - '${v}'`).join('\n')}`
}

export function pythonGithubJobs(project: PythonProject): CiJob[] {
	if (project.uv) return uvGithubJobs(project)
	// Before the project install, so a pinned requirement wins over whatever
	// `pip install -e .` would resolve on its own.
	const installRequirements = project.requirements
		? `          pip install -r ${REQUIREMENTS_FILE}\n`
		: ''
	return [
		{
			id: 'lint',
			steps: `${pythonSetup(LATEST_PYTHON)}

      - name: 📦 Install Ruff
        run: pip install ruff

      - name: 🔍 ruff check
        run: ruff check --output-format=github

      - name: 🎨 ruff format --check
        run: ruff format --check`,
		},
		{
			id: 'typecheck',
			// mypy needs the package's own dependencies importable to resolve their
			// types — running it against bare source reports every third-party import
			// as missing.
			steps: `${pythonSetup(LATEST_PYTHON)}

      - name: 📦 Install project and mypy
        run: |
          pip install --upgrade pip
${installRequirements}          pip install -e .
          pip install mypy

      - name: 🔎 mypy
        run: mypy .`,
		},
		{
			id: 'test',
			extra: matrixExtra(project),
			steps: `      - name: 📦 Checkout repository
        uses: actions/checkout@v7

      - name: 🐍 Set up Python \${{ matrix.python-version }}
        uses: actions/setup-python@v6
        with:
          python-version: \${{ matrix.python-version }}
          cache: pip

      - name: 📦 Install project and pytest
        run: |
          pip install --upgrade pip
${installRequirements}          pip install -e .
          pip install pytest

      - name: 🧪 pytest
        run: pytest`,
		},
	]
}

export function renderPythonWorkflow(project: PythonProject): string {
	return renderGitHubWorkflow(pythonGithubJobs(project))
}

/**
 * The workflow for a Python package below the repo root (#1114). GitHub only runs
 * workflows from the root, so it is its own file there, with every job working in
 * `dir`. The job ids and the workflow name carry the directory: a second `ci`
 * check would blur the root's required one, and a shared name would share its
 * concurrency group and cancel it.
 */
export function renderNestedPythonWorkflow(
	project: PythonProject,
	dir: string
): { file: string; contents: string } {
	const slug = `python-${dir.replace(/[^\w-]+/g, '-')}`
	const workingDirectory = `    defaults:
      run:
        working-directory: ${JSON.stringify(dir)}`
	const jobs = pythonGithubJobs(project).map((job) => ({
		...job,
		id: `${slug}-${job.id}`,
		extra: job.extra
			? `${job.extra.replace('name: pytest', `name: ${slug}-pytest`)}\n${workingDirectory}`
			: workingDirectory,
	}))
	return {
		file: `${slug}.yml`,
		contents: renderGitHubWorkflow(jobs, { name: JSON.stringify(`Python (${dir})`), gate: slug }),
	}
}

/**
 * GitLab runs the same three commands in the official Python image. The matrix
 * is dropped: GitLab's `parallel:matrix` would need a per-job image override,
 * and a mirrored repo is a secondary pipeline — the version sweep lives on the
 * GitHub side.
 */
function pythonGitlabSpec(project: PythonProject): GitLabSpec {
	if (project.uv) {
		const python = project.pythonVersions.at(-1) ?? LATEST_PYTHON
		return {
			// uv's own image: the interpreter plus uv, so there is no install step.
			image: `ghcr.io/astral-sh/uv:python${python}-bookworm`,
			preamble: `variables:
  UV_CACHE_DIR: "$CI_PROJECT_DIR/.cache/uv"

cache:
  paths:
    - .cache/uv`,
			jobs: [
				{
					id: 'lint',
					stage: 'lint',
					script: ['uv sync --locked', 'uv run ruff check', 'uv run ruff format --check'],
				},
				{
					id: 'test',
					stage: 'test',
					script: ['uv sync --locked', 'uv run pytest'],
				},
			],
		}
	}
	const image = `python:${project.pythonVersions.at(-1) ?? LATEST_PYTHON}`
	return {
		image,
		preamble: `variables:
  PIP_CACHE_DIR: "$CI_PROJECT_DIR/.cache/pip"

cache:
  paths:
    - .cache/pip`,
		jobs: [
			{
				id: 'lint',
				stage: 'lint',
				script: ['pip install ruff', 'ruff check', 'ruff format --check'],
			},
			{
				id: 'test',
				stage: 'test',
				script: [
					...(project.requirements ? [`pip install -r ${REQUIREMENTS_FILE}`] : []),
					'pip install -e .',
					'pip install pytest',
					'pytest',
				],
			},
		],
	}
}

export function renderPythonGitLabCI(project: PythonProject): string {
	return renderGitLabCI(pythonGitlabSpec(project))
}
