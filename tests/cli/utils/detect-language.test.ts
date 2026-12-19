import { join } from 'node:path'
import fs from 'fs-extra'
import { describe, expect, it } from 'vitest'
import {
	detectAuditLanguage,
	detectLanguage,
	detectNestedLanguages,
	isFreshDir,
} from '../../../src/cli/utils/detect-language.js'
import { useTmpDir } from '../../helpers/tmp-dir.js'

const newTmpDir = useTmpDir()

// #1010: a repo declares it has no language stack, and the declaration wins.
describe('language: none', () => {
	const declare = (dir: string) =>
		fs.writeJson(join(dir, '.repo-tooling.json'), {
			version: 4,
			record: { config: { language: 'none' }, writtenBy: 'x', writtenAt: 'y' },
		})

	it('reads unknown, even beside a marker file', async () => {
		const dir = newTmpDir()
		await declare(dir)
		await fs.writeFile(join(dir, 'package.json'), '{}')
		expect(await detectLanguage(dir)).toBe('unknown')
		expect(await detectAuditLanguage(dir)).toBe('unknown')
	})

	it('is not a fresh dir and is not audited as JS', async () => {
		const dir = newTmpDir()
		await declare(dir)
		expect(await isFreshDir(dir)).toBe(false)
		expect(await detectAuditLanguage(dir)).toBe('unknown')
	})
})

describe('detectLanguage', () => {
	it('returns unknown for a bare dir with no marker files', async () => {
		expect(await detectLanguage(newTmpDir())).toBe('unknown')
	})

	it.each([
		['package.json', 'js'],
		['Package.swift', 'swift'],
		['cpanfile', 'perl'],
		['Makefile.PL', 'perl'],
		['dist.ini', 'perl'],
		['pyproject.toml', 'python'],
		['setup.py', 'python'],
		['go.mod', 'go'],
		['Cargo.toml', 'rust'],
	])('resolves %s to %s', async (marker, expected) => {
		const dir = newTmpDir()
		await fs.writeFile(join(dir, marker), '')
		expect(await detectLanguage(dir)).toBe(expected)
	})

	it('prefers js when package.json coexists with another marker (first match wins)', async () => {
		const dir = newTmpDir()
		await fs.writeFile(join(dir, 'package.json'), '{}')
		await fs.writeFile(join(dir, 'pyproject.toml'), '')
		expect(await detectLanguage(dir)).toBe('js')
	})

	it('prefers swift over a docs-only package.json (#633)', async () => {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, 'package.json'), { private: true, scripts: { docs: 'x' } })
		await fs.writeFile(join(dir, 'Package.swift'), '')
		expect(await detectLanguage(dir)).toBe('swift')
	})

	it('prefers go over a tooling-only package.json (#1093)', async () => {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, 'package.json'), { private: true, scripts: { docs: 'x' } })
		await fs.writeFile(join(dir, 'go.mod'), 'module example.com/x\n\ngo 1.26.0\n')
		expect(await detectLanguage(dir)).toBe('go')
	})

	it('prefers rust over a tooling-only package.json (#1095)', async () => {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, 'package.json'), { private: true })
		await fs.writeFile(join(dir, 'Cargo.toml'), '[workspace]\n')
		expect(await detectLanguage(dir)).toBe('rust')
	})

	it('keeps js when package.json ships JS next to go.mod', async () => {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, 'package.json'), { main: './index.js' })
		await fs.writeFile(join(dir, 'go.mod'), 'module example.com/x\n')
		expect(await detectLanguage(dir)).toBe('js')
	})

	// #1102: a private Vite or Next app has no entry point either.
	it.each([
		['dependencies', 'next'],
		['devDependencies', 'vite'],
	])('keeps js when %s has %s next to go.mod', async (field, name) => {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, 'package.json'), { private: true, [field]: { [name]: '1' } })
		await fs.writeFile(join(dir, 'go.mod'), 'module example.com/x\n')
		expect(await detectLanguage(dir)).toBe('js')
	})

	it.each([
		['js', {}],
		['go', { dependencies: { next: '1' } }],
	])('lets a declared %s settle package.json + go.mod', async (language, pkg) => {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, 'package.json'), pkg)
		await fs.writeFile(join(dir, 'go.mod'), 'module example.com/x\n')
		await fs.writeJson(join(dir, '.repo-tooling.json'), { record: { config: { language } } })
		expect(await detectLanguage(dir)).toBe(language)
	})

	it('keeps js when an app framework sits next to Cargo.toml', async () => {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, 'package.json'), { private: true, devDependencies: { vite: '1' } })
		await fs.writeFile(join(dir, 'Cargo.toml'), '[package]\n')
		expect(await detectLanguage(dir)).toBe('js')
		await fs.writeJson(join(dir, '.repo-tooling.json'), {
			record: { config: { language: 'rust' } },
		})
		expect(await detectLanguage(dir)).toBe('rust')
	})

	it('ignores a declared js with no package.json', async () => {
		const dir = newTmpDir()
		await fs.writeFile(join(dir, 'go.mod'), 'module example.com/x\n')
		await fs.writeJson(join(dir, '.repo-tooling.json'), { config: { language: 'js' } })
		expect(await detectLanguage(dir)).toBe('go')
	})

	it.each(['main', 'exports', 'bin'])(
		'keeps js when package.json declares %s next to Package.swift',
		async (field) => {
			const dir = newTmpDir()
			await fs.writeJson(join(dir, 'package.json'), { [field]: './index.js' })
			await fs.writeFile(join(dir, 'Package.swift'), '')
			expect(await detectLanguage(dir)).toBe('js')
		}
	)
})

describe('detectAuditLanguage (#632)', () => {
	it('audits a fresh dir — dotfiles only — as js', async () => {
		const dir = newTmpDir()
		await fs.ensureDir(join(dir, '.git'))
		expect(await detectAuditLanguage(dir)).toBe('js')
	})

	it('keeps unknown for a dir with content but no marker', async () => {
		const dir = newTmpDir()
		await fs.writeFile(join(dir, 'main.go'), 'package main\n')
		expect(await detectAuditLanguage(dir)).toBe('unknown')
	})

	it('defers to a marker when there is one', async () => {
		const dir = newTmpDir()
		await fs.writeFile(join(dir, 'Package.swift'), '')
		expect(await detectAuditLanguage(dir)).toBe('swift')
	})
})

describe('isFreshDir (#827)', () => {
	it('is true for a dir with only dotfiles', async () => {
		const dir = newTmpDir()
		await fs.ensureDir(join(dir, '.git'))
		await fs.writeFile(join(dir, '.repo-tooling.json'), '{}')
		expect(await isFreshDir(dir)).toBe(true)
	})

	it('is false once there is a marker or any content', async () => {
		const withPkg = newTmpDir()
		await fs.writeFile(join(withPkg, 'package.json'), '{}')
		const withReadme = newTmpDir()
		await fs.writeFile(join(withReadme, 'README.md'), '# x\n')
		expect(await isFreshDir(withPkg)).toBe(false)
		expect(await isFreshDir(withReadme)).toBe(false)
	})
})

/** Writes `marker` inside `dir/relative`, creating the path. */
async function seed(dir: string, relative: string, marker: string): Promise<void> {
	await fs.outputFile(join(dir, relative, marker), '')
}

describe('detectNestedLanguages', () => {
	it('finds a JS docs app under a Swift root — the #317 case', async () => {
		const dir = newTmpDir()
		await fs.writeFile(join(dir, 'Package.swift'), '')
		await seed(dir, 'apps/docs', 'package.json')
		expect(await detectNestedLanguages(dir, 'swift')).toEqual([
			{ dir: 'apps/docs', language: 'js' },
		])
	})

	it('stays quiet when every package matches the root language', async () => {
		const dir = newTmpDir()
		await fs.writeFile(join(dir, 'package.json'), '{}')
		await seed(dir, 'apps/docs', 'package.json')
		await seed(dir, 'packages/core', 'package.json')
		expect(await detectNestedLanguages(dir, 'js')).toEqual([])
	})

	it('reports every differing package, sorted', async () => {
		const dir = newTmpDir()
		await fs.writeFile(join(dir, 'package.json'), '{}')
		await seed(dir, 'packages/scraper', 'pyproject.toml')
		await seed(dir, 'apps/mobile', 'Package.swift')
		expect(await detectNestedLanguages(dir, 'js')).toEqual([
			{ dir: 'apps/mobile', language: 'swift' },
			{ dir: 'packages/scraper', language: 'python' },
		])
	})

	it('ignores node_modules and dot dirs', async () => {
		const dir = newTmpDir()
		await fs.writeFile(join(dir, 'Package.swift'), '')
		await seed(dir, 'node_modules/left-pad', 'package.json')
		await seed(dir, '.venv/lib', 'package.json')
		expect(await detectNestedLanguages(dir, 'swift')).toEqual([])
	})

	it('does not descend into a package it has already reported', async () => {
		const dir = newTmpDir()
		await fs.writeFile(join(dir, 'Package.swift'), '')
		await seed(dir, 'docs', 'package.json')
		await seed(dir, 'docs/api', 'pyproject.toml')
		expect(await detectNestedLanguages(dir, 'swift')).toEqual([{ dir: 'docs', language: 'js' }])
	})
})
