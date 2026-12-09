import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import fs from 'fs-extra'
import { describe, expect, it, vi } from 'vitest'
import { checkDocsCheck } from '../../src/base/checks.js'
import { docsCheckCommand } from '../../src/cli/commands/docs-check.js'
import {
	type DocsCheckInput,
	assertRefResolves,
	cliDeclarations,
	collectChanges,
	evaluateDocsCheck,
	exportedNames,
	manifestKeys,
} from '../../src/base/docs-check.js'
import {
	DOCS_CHECK_CLI_VERSION,
	REUSABLE_DOCS_CHECK_WORKFLOW,
	renderDocsCheckWorkflow,
} from '../../src/languages/js/ci.js'
import { useTmpDir } from '../helpers/tmp-dir.js'

const newTmpDir = useTmpDir()

const input = (over: Partial<DocsCheckInput> = {}): DocsCheckInput => ({
	title: 'feat: add a thing',
	body: '',
	labels: [],
	headRef: 'feat/x',
	author: 'someone',
	changedFiles: ['src/a.ts'],
	manifestChanges: [],
	exportChanges: [],
	cliChanges: [],
	generatedApi: false,
	...over,
})

describe('evaluateDocsCheck (#1060)', () => {
	it('fails a feat PR that touches no docs', () => {
		const r = evaluateDocsCheck(input())
		expect(r.status).toBe('fail')
		expect(r.message).toMatch(/no-docs-needed/)
	})

	it.each([
		'apps/docs/docs/x.md',
		'docs/a.md',
		'README.md',
		'skills/x/SKILL.md',
		'packages/a/README.md',
	])('passes when %s changes', (file) => {
		expect(evaluateDocsCheck(input({ changedFiles: ['src/a.ts', file] })).status).toBe('pass')
	})

	it('skips chore/docs/ci titles, release and dependabot PRs', () => {
		for (const title of ['docs: x', 'chore(deps): bump', 'ci: x', 'refactor: x']) {
			expect(evaluateDocsCheck(input({ title })).status).toBe('skipped')
		}
		expect(evaluateDocsCheck(input({ headRef: 'changeset-release/main' })).status).toBe('skipped')
		expect(evaluateDocsCheck(input({ headRef: 'dependabot/npm/x' })).status).toBe('skipped')
		expect(evaluateDocsCheck(input({ author: 'dependabot[bot]' })).status).toBe('skipped')
	})

	it('treats `fix!:` as a trigger, and a plain fix as nothing to check', () => {
		expect(evaluateDocsCheck(input({ title: 'fix!: drop x' })).status).toBe('fail')
		expect(evaluateDocsCheck(input({ title: 'chore!: drop x' })).status).toBe('fail')
		expect(evaluateDocsCheck(input({ title: 'fix: typo' })).status).toBe('skipped')
	})

	it('triggers on manifest, CLI and skill changes without a feat title', () => {
		const t = { title: 'fix: x' }
		expect(evaluateDocsCheck(input({ ...t, manifestChanges: ['entry added: ./x'] })).status).toBe(
			'fail'
		)
		expect(evaluateDocsCheck(input({ ...t, cliChanges: ['option added: --x'] })).status).toBe(
			'fail'
		)
		expect(
			evaluateDocsCheck(input({ ...t, changedFiles: ['skills/a/references/x.md'] })).status
		).toBe('fail')
	})

	it('accepts the label only with a reason line', () => {
		const labels = ['no-docs-needed']
		expect(evaluateDocsCheck(input({ labels })).status).toBe('fail')
		expect(evaluateDocsCheck(input({ labels })).message).toMatch(/needs a body line/)
		expect(
			evaluateDocsCheck(input({ labels, body: 'x\nNo docs needed: internal helper only\n' })).status
		).toBe('pass')
		expect(evaluateDocsCheck(input({ labels, body: 'No docs needed: short' })).status).toBe('fail')
		expect(evaluateDocsCheck(input({ body: 'No docs needed: internal helper only' })).status).toBe(
			'fail'
		)
	})

	it('only warns on export changes in a generated-API repo, but feat stays hard', () => {
		const exp = { title: 'fix: x', exportChanges: ['src/index.ts added: foo'] }
		expect(evaluateDocsCheck(input({ ...exp, generatedApi: true })).status).toBe('warn')
		expect(evaluateDocsCheck(input({ ...exp })).status).toBe('fail')
		expect(
			evaluateDocsCheck(input({ generatedApi: true, exportChanges: exp.exportChanges })).status
		).toBe('fail')
	})

	it('skips when nothing public changed', () => {
		expect(evaluateDocsCheck(input({ title: 'fix: x' })).status).toBe('skipped')
	})
})

describe('extractors', () => {
	it('reads exported names and re-exports', () => {
		const names = exportedNames(
			`// export const hidden = 1\nexport const a = 1\nexport async function b() {}\nexport type { C as D, E }\nexport interface F {}\nexport * from './x'\nexport * as ns from './y'\n`
		)
		expect([...names].sort()).toEqual(['* from ./x', 'D', 'E', 'F', 'a', 'b', 'ns'])
	})

	it('reads CLI declarations and manifest keys', () => {
		expect(
			[...cliDeclarations(`program.command('doctor').option('-d, --directory <p>', 'x')`)].sort()
		).toEqual(['command doctor', 'option -d, --directory'])
		expect(
			[...manifestKeys('{"exports":{".":"./a.js","./b":"./b.js"},"bin":{"x":"./x.js"}}')].sort()
		).toEqual(['bin "x', 'exports ".', 'exports "./b'])
	})
})

describe('collectChanges', () => {
	const run = (cwd: string, ...args: string[]) =>
		execFileSync('git', args, {
			cwd,
			env: {
				PATH: process.env.PATH ?? '',
				HOME: cwd,
				GIT_CONFIG_GLOBAL: '/dev/null',
				GIT_CONFIG_SYSTEM: '/dev/null',
			},
		}).toString()

	it('finds export, manifest and CLI changes between two commits', async () => {
		const dir = newTmpDir()
		run(dir, 'init', '-q', '-b', 'main')
		run(dir, 'config', 'user.email', 't@t.t')
		run(dir, 'config', 'user.name', 't')
		run(dir, 'config', 'commit.gpgsign', 'false')
		const pkg = (extra: object) =>
			JSON.stringify({
				name: 'x',
				exports: { '.': './dist/index.js', ...extra },
				bin: { x: './dist/cli/index.js' },
			})
		await fs.outputFile(join(dir, 'package.json'), pkg({}))
		await fs.outputFile(join(dir, 'src/index.ts'), 'export const a = 1\n')
		await fs.outputFile(join(dir, 'src/cli/index.ts'), "program.command('a')\n")
		run(dir, 'add', '.')
		run(dir, 'commit', '-qm', 'base')
		const base = run(dir, 'rev-parse', 'HEAD').trim()
		await fs.outputFile(join(dir, 'package.json'), pkg({ './b': './dist/b.js' }))
		await fs.outputFile(join(dir, 'src/index.ts'), 'export const a = 1\nexport const b = 2\n')
		await fs.outputFile(join(dir, 'src/cli/index.ts'), "program.command('a').option('--new')\n")
		run(dir, 'add', '.')
		run(dir, 'commit', '-qm', 'head')
		const c = await collectChanges(dir, base, 'HEAD')
		expect(c.manifestChanges).toEqual(['entry added: exports "./b'])
		expect(c.exportChanges).toEqual(['src/index.ts added: b'])
		expect(c.cliChanges).toEqual(['declaration added: option --new'])
		expect(c.changedFiles).toContain('src/index.ts')
	})
})

describe('docs-check workflow and doctor check', () => {
	it('keeps the committed docs-check.yml equal to the generator (run `pnpm sync:ci`)', () => {
		expect(readFileSync(REUSABLE_DOCS_CHECK_WORKFLOW, 'utf-8')).toBe(renderDocsCheckWorkflow())
	})

	it('defaults cli-version to a pinned release, never latest (#1064)', () => {
		expect(DOCS_CHECK_CLI_VERSION).toMatch(/^\d+\.\d+\.\d+$/)
		const yml = renderDocsCheckWorkflow()
		expect(yml).toContain(`default: '${DOCS_CHECK_CLI_VERSION}'`)
		expect(yml).not.toMatch(/default: '?latest/)
	})

	it('is read-only and routes PR metadata through env', () => {
		const yml = renderDocsCheckWorkflow()
		expect(yml).toMatch(/^permissions:\n {2}contents: read\n/m)
		const run = yml.slice(yml.indexOf('run: |'))
		expect(run).not.toContain('${{')
	})

	const wf = async (body: string) => {
		const dir = newTmpDir()
		await fs.outputFile(join(dir, 'README.md'), '# x')
		await fs.outputFile(join(dir, '.github/workflows/ci.yml'), body)
		return dir
	}
	const SHA = '0123456789abcdef0123456789abcdef01234567'

	it('is optional-missing with no docs check, not applicable without docs', async () => {
		expect((await checkDocsCheck(await wf('jobs: {}\n'))).status).toBe('optional-missing')
		expect((await checkDocsCheck(newTmpDir())).detail).toMatch(/not applicable/)
	})

	it('is ok for the standalone workflow or js-ci with docs-check: true', async () => {
		const types = 'on:\n  pull_request:\n    types: [opened, labeled]\n'
		const a = await wf(
			`${types}jobs:\n  d:\n    uses: rtorcato/repo-tooling/.github/workflows/docs-check.yml@${SHA} # v6.7.0\n`
		)
		expect((await checkDocsCheck(a)).status).toBe('ok')
		const b = await wf(
			`${types}jobs:\n  d:\n    uses: rtorcato/repo-tooling/.github/workflows/js-ci.yml@${SHA}\n    with:\n      docs-check: true\n`
		)
		expect((await checkDocsCheck(b)).status).toBe('ok')
		const c = await wf(
			`${types}jobs:\n  d:\n    uses: rtorcato/repo-tooling/.github/workflows/js-ci.yml@${SHA}\n    with:\n      changesets: true\n`
		)
		expect((await checkDocsCheck(c)).status).toBe('optional-missing')
	})

	it('flags a caller whose pull_request types lack labeled', async () => {
		const d = await wf(
			`on:\n  pull_request:\n    types: [opened]\njobs:\n  d:\n    uses: rtorcato/repo-tooling/.github/workflows/docs-check.yml@${SHA}\n`
		)
		const r = await checkDocsCheck(d)
		expect(r.status).toBe('optional-missing')
		expect(r.detail).toMatch(/labeled/)
	})
})

describe('docs-check unresolvable base (#1062)', () => {
	const init = async () => {
		const dir = newTmpDir()
		const git = (...a: string[]) =>
			execFileSync('git', a, {
				cwd: dir,
				env: {
					PATH: process.env.PATH ?? '',
					HOME: dir,
					GIT_CONFIG_GLOBAL: '/dev/null',
					GIT_CONFIG_SYSTEM: '/dev/null',
				},
			})
		git('init', '-q', '-b', 'main')
		git('config', 'user.email', 't@t.t')
		git('config', 'user.name', 't')
		git('config', 'commit.gpgsign', 'false')
		await fs.outputFile(join(dir, 'a.txt'), 'a\n')
		git('add', '.')
		git('commit', '-qm', 'base')
		return dir
	}

	it('assertRefResolves accepts HEAD and rejects a missing ref', async () => {
		const dir = await init()
		await expect(assertRefResolves(dir, 'HEAD', '--head')).resolves.toBeUndefined()
		await expect(assertRefResolves(dir, 'master', '--base')).rejects.toThrow(/--base "master"/)
	})

	it('exits non-zero under enforce and zero under warn', async () => {
		const dir = await init()
		const prev = process.exitCode
		const quiet = vi.spyOn(console, 'error').mockImplementation(() => {})
		try {
			process.exitCode = 0
			await docsCheckCommand({ directory: dir, base: 'master', mode: 'enforce' })
			expect(process.exitCode).toBe(1)
			process.exitCode = 0
			await docsCheckCommand({ directory: dir, base: 'master', mode: 'warn' })
			expect(process.exitCode).toBe(0)
		} finally {
			quiet.mockRestore()
			process.exitCode = prev
		}
	})
})
