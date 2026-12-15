import { checkActionPins } from '../../../src/base/checks.js'
import { join } from 'node:path'
import fs from 'fs-extra'
import { describe, expect, it } from 'vitest'
import { runDoctor } from '../../../src/cli/commands/doctor.js'
import { dependabotConfigDeltas } from '../../../src/cli/generators/security.js'
import {
	checkGoCI,
	checkGoGitignore,
	checkGoModule,
	checkGoTests,
	isGolangciV2,
	runGoChecks,
} from '../../../src/languages/go/checks.js'
import { useTmpDir } from '../../helpers/tmp-dir.js'

const newTmpDir = useTmpDir()

const status = (results: Awaited<ReturnType<typeof runGoChecks>>, check: string) =>
	results.find((r) => r.check === check)?.status

async function goRepo(dir: string, mod = 'module example.com/x\n\ngo 1.26.0\n') {
	await fs.writeFile(join(dir, 'go.mod'), mod)
	return dir
}

describe('checkGoModule', () => {
	it('is ok with a module path and a go directive', async () => {
		const result = await checkGoModule(await goRepo(newTmpDir()))
		expect(result.status).toBe('ok')
		expect(result.detail).toContain('1.26')
	})

	it('drifts with no go directive', async () => {
		const result = await checkGoModule(await goRepo(newTmpDir(), 'module example.com/x\n'))
		expect(result.status).toBe('drift')
		expect(result.detail).toContain('`go` directive')
	})

	it('drifts with no module path', async () => {
		const result = await checkGoModule(await goRepo(newTmpDir(), 'go 1.26.0\n'))
		expect(result.status).toBe('drift')
	})
})

describe('isGolangciV2', () => {
	it.each([
		['version: "2"\n', true],
		["version: '2'\n", true],
		['version: 2\n', true],
		['version = "2"\n', true],
		['{ "version": "2" }', true],
		// A v1 config has no version key, and fails to load under v2.
		['linters:\n  enable:\n    - errcheck\n', false],
	])('%j → %s', (contents, expected) => {
		expect(isGolangciV2(contents)).toBe(expected)
	})
})

describe('checkGoGitignore', () => {
	it('drifts when the Go artefacts are not ignored', async () => {
		const dir = newTmpDir()
		await fs.writeFile(join(dir, '.gitignore'), '*.test\n')
		const result = await checkGoGitignore(dir)
		expect(result.status).toBe('drift')
		expect(result.detail).toContain('go.work')
	})
})

describe('checkGoTests', () => {
	it('finds a nested _test.go but not one under vendor/', async () => {
		const dir = newTmpDir()
		await fs.outputFile(join(dir, 'vendor', 'x', 'x_test.go'), 'package x\n')
		expect((await checkGoTests(dir)).status).toBe('missing')
		await fs.outputFile(join(dir, 'internal', 'y', 'y_test.go'), 'package y\n')
		expect((await checkGoTests(dir)).status).toBe('ok')
	})
})

describe('checkGoCI', () => {
	it('is missing with no CI at all', async () => {
		expect((await checkGoCI(newTmpDir())).status).toBe('missing')
	})

	it('names each gate CI never runs, and wants -race on go test', async () => {
		const dir = newTmpDir()
		await fs.outputFile(
			join(dir, '.github', 'workflows', 'ci.yml'),
			'jobs:\n  t:\n    steps:\n      - run: go test ./...\n'
		)
		const result = await checkGoCI(dir)
		expect(result.status).toBe('drift')
		expect(result.detail).toContain('`go vet`')
		expect(result.detail).toContain('golangci-lint')
		expect(result.detail).toContain('`go test -race`')
	})

	it('pools the gates across workflows', async () => {
		const dir = newTmpDir()
		const wf = join(dir, '.github', 'workflows')
		await fs.outputFile(join(wf, 'lint.yml'), '- uses: golangci/golangci-lint-action@x\n')
		await fs.outputFile(join(wf, 'test.yml'), '- run: go vet ./...\n- run: go test -race ./...\n')
		expect((await checkGoCI(dir)).status).toBe('ok')
	})
})

describe('checkActionPins', () => {
	it('flags a tag ref and passes a SHA, a local action and a docker image', async () => {
		const dir = newTmpDir()
		await fs.outputFile(
			join(dir, '.github', 'workflows', 'ci.yml'),
			[
				'      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
				'      - uses: ./.github/actions/local',
				'      - uses: docker://alpine:3',
				'      - uses: actions/setup-go@v7',
			].join('\n')
		)
		const result = await checkActionPins(dir, 'go-ci')
		expect(result.status).toBe('drift')
		expect(result.detail).toContain('ci.yml:4 (actions/setup-go@v7)')
		expect(result.detail).not.toContain('checkout')
	})

	it('is ok with no workflows', async () => {
		expect((await checkActionPins(newTmpDir(), 'go-ci')).status).toBe('ok')
	})
})

describe('doctor on a Go repo', () => {
	it('runs the Go suite on top of the base checks, with nothing JS-shaped', async () => {
		const dir = await goRepo(newTmpDir())
		const results = await runDoctor(dir)
		const checks = results.map((r) => r.check)
		expect(results.find((r) => r.check === 'language')?.detail).toContain('Go')
		expect(checks).toContain('golangci-lint')
		expect(checks).toContain('Go CI')
		expect(checks).toContain('Dependabot')
		expect(checks).toContain('CodeQL')
		expect(checks).not.toContain('package.json')
		expect(checks).not.toContain('Biome')
	})

	it('suggests Go fix targets, never the JS ones', async () => {
		const dir = await goRepo(newTmpDir())
		const results = await runDoctor(dir)
		const hint = (check: string) => results.find((r) => r.check === check)?.hint ?? ''
		expect(hint('golangci-lint')).toContain('fix golangci-lint')
		expect(hint('Go CI')).toContain('fix go-ci')
		expect(status(await runGoChecks(dir), 'Go tests')).toBe('missing')
	})

	it('expects a gomod Dependabot block with the canonical groups', () => {
		expect(dependabotConfigDeltas('updates:\n  - package-ecosystem: gomod\n', 'gomod')).toEqual([
			'missing `production-minor` group',
			'missing `dev-minor` group',
			'missing `major-updates` group',
		])
	})
})
