import { join } from 'node:path'
import fs from 'fs-extra'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runDoctor } from '../../src/cli/commands/doctor.js'
import { fixCommand } from '../../src/cli/commands/fix.js'
import { renderCodeQLWorkflow } from '../../src/base/ci.js'
import {
	addCodeQLLanguages,
	codeqlLanguagesFor,
	declaredCodeQLLanguages,
	findCodeQLWorkflow,
	missingCodeQLLanguages,
} from '../../src/base/codeql.js'
import { useTmpDir } from '../helpers/tmp-dir.js'

const newTmpDir = useTmpDir()

const JS_MATRIX = ['javascript-typescript']

/** A JS app with a Go backend, or a Rust one: two manifests at the root (#1142). */
async function seedBeside(dir: string, manifest: 'go.mod' | 'Cargo.toml') {
	await fs.writeJson(join(dir, 'package.json'), { name: 'app', dependencies: { next: '1' } })
	await fs.writeFile(
		join(dir, manifest),
		manifest === 'go.mod' ? 'module example.com/x\n' : '[workspace]\n'
	)
}

const codeqlResult = async (dir: string) => (await runDoctor(dir)).find((r) => r.check === 'CodeQL')

describe('codeqlLanguagesFor (#1142)', () => {
	it.each([
		['go.mod', ['javascript-typescript', 'go']],
		['Cargo.toml', ['javascript-typescript', 'rust']],
	] as const)('adds the language of a %s beside package.json', async (manifest, expected) => {
		const dir = newTmpDir()
		await seedBeside(dir, manifest)
		expect(await codeqlLanguagesFor(dir, JS_MATRIX)).toEqual(expected)
	})

	it('adds JS to a Go module that has JS dependencies', async () => {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, 'package.json'), { devDependencies: { husky: '1' } })
		await fs.writeFile(join(dir, 'go.mod'), 'module example.com/x\n')
		expect(await codeqlLanguagesFor(dir, ['go'])).toEqual(['go', 'javascript-typescript'])
	})

	it('adds nothing for a single-manifest repo, a scripts-only package.json or an empty matrix', async () => {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, 'package.json'), { name: 'app', dependencies: { next: '1' } })
		expect(await codeqlLanguagesFor(dir, JS_MATRIX)).toEqual(JS_MATRIX)
		const goOnly = newTmpDir()
		await fs.writeJson(join(goOnly, 'package.json'), { scripts: { docs: 'x' } })
		await fs.writeFile(join(goOnly, 'go.mod'), 'module example.com/x\n')
		expect(await codeqlLanguagesFor(goOnly, ['go'])).toEqual(['go'])
		expect(await codeqlLanguagesFor(dir, [])).toEqual([])
	})
})

describe('reading a CodeQL workflow', () => {
	it('reads the matrix the generator writes', () => {
		const content = renderCodeQLWorkflow(['javascript-typescript', 'go'])
		expect(declaredCodeQLLanguages(content)).toEqual(['javascript-typescript', 'go'])
		expect(missingCodeQLLanguages(content, ['javascript-typescript', 'go'])).toEqual([])
		expect(missingCodeQLLanguages(content, ['javascript-typescript', 'rust'])).toEqual(['rust'])
	})

	it('reads a block-list matrix and a comma list on the init step', () => {
		expect(declaredCodeQLLanguages('matrix:\n  language:\n    - go\n    - python\n')).toEqual([
			'go',
			'python',
		])
		expect(declaredCodeQLLanguages('with:\n  languages: go, python\n')).toEqual(['go', 'python'])
	})

	it('accepts the short names CodeQL also takes', () => {
		expect(
			missingCodeQLLanguages('language: [javascript, go]\n', ['javascript-typescript', 'go'])
		).toEqual([])
		expect(missingCodeQLLanguages('language: [typescript]\n', ['javascript-typescript'])).toEqual(
			[]
		)
	})

	it('cannot tell when no list is declared, so reports nothing missing', () => {
		expect(declaredCodeQLLanguages('name: CodeQL\n')).toBeNull()
		expect(declaredCodeQLLanguages('languages: ${{ matrix.language }}\n')).toBeNull()
		expect(missingCodeQLLanguages('name: CodeQL\n', ['go'])).toEqual([])
	})

	it('adds to the inline matrix and keeps every language already in it', () => {
		const content = renderCodeQLWorkflow(['python', 'javascript-typescript'])
		const updated = addCodeQLLanguages(content, ['go']) as string
		expect(declaredCodeQLLanguages(updated)).toEqual(['python', 'javascript-typescript', 'go'])
		expect(
			updated.replace('python, javascript-typescript, go', 'python, javascript-typescript')
		).toBe(content)
	})

	it('leaves a matrix it cannot extend alone', () => {
		expect(addCodeQLLanguages('matrix:\n  language:\n    - go\n', ['rust'])).toBeNull()
	})
})

describe('doctor and fix on a package.json + go.mod / Cargo.toml repo (#1142)', () => {
	beforeEach(() => {
		vi.spyOn(console, 'log').mockImplementation(() => {})
		vi.spyOn(console, 'error').mockImplementation(() => {})
	})
	afterEach(() => vi.restoreAllMocks())

	it.each([
		['go.mod', 'go'],
		['Cargo.toml', 'rust'],
	] as const)('reports a one-language matrix as drift beside a %s', async (manifest, language) => {
		const dir = newTmpDir()
		await seedBeside(dir, manifest)
		await fs.outputFile(
			join(dir, '.github', 'workflows', 'codeql.yml'),
			renderCodeQLWorkflow(JS_MATRIX)
		)
		const codeql = await codeqlResult(dir)
		expect(codeql?.status).toBe('drift')
		expect(codeql?.detail).toContain(language)
		expect(codeql?.hint).toMatch(/fix codeql/)
	})

	it('is ok once the matrix has both', async () => {
		const dir = newTmpDir()
		await seedBeside(dir, 'go.mod')
		await fs.outputFile(
			join(dir, '.github', 'workflows', 'codeql.yml'),
			renderCodeQLWorkflow(['javascript-typescript', 'go'])
		)
		expect((await codeqlResult(dir))?.status).toBe('ok')
	})

	it('stays ok on a single-manifest repo with a one-language matrix', async () => {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, 'package.json'), { name: 'app', dependencies: { next: '1' } })
		await fs.outputFile(
			join(dir, '.github', 'workflows', 'codeql.yml'),
			renderCodeQLWorkflow(JS_MATRIX)
		)
		expect((await codeqlResult(dir))?.status).toBe('ok')
	})

	it('scaffolds both languages when there is no workflow yet', async () => {
		const dir = newTmpDir()
		await seedBeside(dir, 'go.mod')
		await fixCommand('codeql', { directory: dir, yes: true })
		const content = await fs.readFile(join(dir, '.github/workflows/codeql.yml'), 'utf-8')
		expect(declaredCodeQLLanguages(content)).toEqual(['javascript-typescript', 'go'])
		expect((await codeqlResult(dir))?.status).toBe('ok')
	})

	it('adds the missing language to an existing workflow without dropping one', async () => {
		const dir = newTmpDir()
		await seedBeside(dir, 'Cargo.toml')
		const file = join(dir, '.github', 'workflows', 'codeql.yml')
		// A language the standard doesn't know about, and a hand-edited schedule.
		const custom = renderCodeQLWorkflow(['javascript-typescript', 'actions']).replace(
			"cron: '0 6 * * 1'",
			"cron: '0 3 * * 5'"
		)
		await fs.outputFile(file, custom)
		await fixCommand('codeql', { directory: dir, yes: true })
		const after = await fs.readFile(file, 'utf-8')
		expect(declaredCodeQLLanguages(after)).toEqual(['javascript-typescript', 'actions', 'rust'])
		expect(after).toContain("cron: '0 3 * * 5'")
		expect((await codeqlResult(dir))?.status).toBe('ok')
	})

	it('leaves a workflow with no inline matrix alone and says so', async () => {
		const dir = newTmpDir()
		await seedBeside(dir, 'go.mod')
		const file = join(dir, '.github', 'workflows', 'codeql.yml')
		const blockMatrix =
			'jobs:\n  a:\n    strategy:\n      matrix:\n        language:\n          - javascript-typescript\n'
		await fs.outputFile(file, blockMatrix)
		await fixCommand('codeql', { directory: dir, yes: true })
		expect(await fs.readFile(file, 'utf-8')).toBe(blockMatrix)
		expect(vi.mocked(console.error).mock.calls.flat().join('\n')).toContain('add go by hand')
	})
})

describe('findCodeQLWorkflow beside a workflow it cannot read (#1245)', () => {
	it('throws instead of inviting a second CodeQL workflow', async () => {
		const dir = newTmpDir()
		fs.ensureDirSync(join(dir, '.github', 'workflows'))
		fs.symlinkSync('nowhere', join(dir, '.github', 'workflows', 'scan.yml'))

		await expect(findCodeQLWorkflow(dir)).rejects.toThrow("can't be read")
	})
})
