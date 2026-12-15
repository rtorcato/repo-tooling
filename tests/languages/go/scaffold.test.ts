import { join } from 'node:path'
import fs from 'fs-extra'
import { describe, expect, it } from 'vitest'
import { buildPresetConfig, computeFileList } from '../../../src/cli/commands/setup-presets.js'
import { runDoctor } from '../../../src/cli/commands/doctor.js'
import { runGoChecks } from '../../../src/languages/go/checks.js'
import {
	generateGoProject,
	goFileList,
	goModulePath,
	goPackageName,
} from '../../../src/languages/go/scaffold.js'
import { useTmpDir } from '../../helpers/tmp-dir.js'

const newTmpDir = useTmpDir()

async function scaffold(name = 'my-go-lib') {
	const dir = newTmpDir()
	await generateGoProject(buildPresetConfig('go-library', name), dir)
	return dir
}

/** Every file under dir, relative, with forward slashes. */
async function listFiles(dir: string, rel = ''): Promise<string[]> {
	const out: string[] = []
	for (const entry of await fs.readdir(join(dir, rel), { withFileTypes: true })) {
		const child = rel ? `${rel}/${entry.name}` : entry.name
		if (entry.isDirectory()) out.push(...(await listFiles(dir, child)))
		else out.push(child)
	}
	return out
}

describe('goModulePath', () => {
	it('keeps a name that is already an import path', () => {
		expect(goModulePath('github.com/acme/thing')).toBe('github.com/acme/thing')
	})

	it('puts a bare name under the example.com placeholder', () => {
		expect(goModulePath('My Go Lib')).toBe('example.com/my-go-lib')
	})
})

describe('goPackageName', () => {
	it.each([
		['github.com/rtorcato/go-common', 'common'],
		['example.com/my-go-lib', 'mygolib'],
		['example.com/2fa', 'pkg2fa'],
		['example.com/---', 'lib'],
		// #1102, #1136: version suffixes and names Go reserves.
		['github.com/acme/thing/v2', 'thing'],
		['example.com/thing/v12', 'thing'],
		// #1147: a lone version element has no name before it, so it gets the prefix.
		['example.com/v2', 'pkgv2'],
		['example.com/v12', 'pkgv12'],
		['example.com/v1', 'v1'],
		['example.com/go', 'pkggo'],
		['example.com/func', 'pkgfunc'],
		['example.com/go-type', 'pkgtype'],
		['example.com/map', 'pkgmap'],
		['example.com/main', 'pkgmain'],
	])('%s → %s', (modulePath, expected) => {
		expect(goPackageName(modulePath)).toBe(expected)
	})
})

describe('go-library preset', () => {
	it('is a Go config with no JS tool choices', () => {
		expect(buildPresetConfig('go-library', 'demo')).toMatchObject({
			language: 'go',
			projectType: 'library',
			linting: { tool: 'none' },
			testing: { framework: 'none' },
			gitHooks: true,
			commitLint: false,
			semanticRelease: false,
			bundler: 'none',
		})
	})

	it('dry-run lists exactly what the scaffolder writes (plus the lockfile setup adds)', async () => {
		const config = buildPresetConfig('go-library', 'my-go-lib')
		const dir = newTmpDir()
		await generateGoProject(config, dir)
		const written = (await listFiles(dir)).sort()
		const listed = computeFileList(config)
			.filter((f) => f !== '.repo-tooling.json')
			.sort()
		expect(listed).toEqual(
			goFileList(config)
				.filter((f) => f !== '.repo-tooling.json')
				.sort()
		)
		expect(written).toEqual(listed)
	})

	it('writes a module that every Go check is happy with', async () => {
		const dir = await scaffold()
		expect(await fs.readFile(join(dir, 'go.mod'), 'utf-8')).toMatch(
			/^module example\.com\/my-go-lib\n\ngo \d+\.\d+\.0\n$/
		)
		const results = await runGoChecks(dir)
		for (const r of results) expect(r.status, `${r.check}: ${r.detail}`).toBe('ok')
		const doctor = await runDoctor(dir)
		for (const check of ['Dependabot', 'CodeQL', 'GitHub Actions', 'Pre-push hook']) {
			expect(doctor.find((r) => r.check === check)?.status, check).toBe('ok')
		}
	})

	it('leaves an existing go.mod alone and writes no source beside it', async () => {
		const dir = newTmpDir()
		const mod = 'module github.com/acme/existing\n\ngo 1.26.0\n\nrequire example.com/dep v1.0.0\n'
		await fs.writeFile(join(dir, 'go.mod'), mod)
		await generateGoProject(buildPresetConfig('go-library', 'other-name'), dir)
		expect(await fs.readFile(join(dir, 'go.mod'), 'utf-8')).toBe(mod)
		expect(await fs.pathExists(join(dir, 'othername.go'))).toBe(false)
		expect(await fs.readFile(join(dir, 'README.md'), 'utf-8')).toContain(
			'go get github.com/acme/existing'
		)
	})
})
