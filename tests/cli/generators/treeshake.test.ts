import fs from 'fs-extra'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
	generateTreeshakeCheck,
	inferSubpathsFromExports,
} from '../../../src/cli/generators/treeshake.js'
import { parseWorkspacePackages } from '../../../src/cli/generators/misc.js'
import { useTmpDir } from '../../helpers/tmp-dir.js'

const newTmpDir = useTmpDir()

describe('inferSubpathsFromExports', () => {
	it('returns empty when pkg has no exports', () => {
		expect(inferSubpathsFromExports({})).toEqual({
			allCandidates: [],
			defaultAllowed: null,
		})
	})

	it('returns empty when pkg is null', () => {
		expect(inferSubpathsFromExports(null)).toEqual({
			allCandidates: [],
			defaultAllowed: null,
		})
	})

	it('extracts subpaths and ignores the root + wildcard entries', () => {
		const result = inferSubpathsFromExports({
			exports: {
				'.': './dist/index.js',
				'./clipboard': './dist/clipboard/index.js',
				'./geolocation': './dist/geolocation/index.js',
				'./*': './dist/*.js',
			},
		})
		expect(result.allCandidates).toEqual(['clipboard', 'geolocation'])
		expect(result.defaultAllowed).toBe('clipboard')
	})
})

describe('generateTreeshakeCheck', () => {
	it('writes package.json, check.mjs, and src/entry.ts under apps/treeshake-check', async () => {
		const dir = newTmpDir()
		const written = await generateTreeshakeCheck(dir, {
			workspaceName: '@my-org/my-lib',
			allowedSubpath: 'clipboard',
			forbiddenSubpaths: ['geolocation', 'storage'],
		})

		expect(written).toEqual([
			'apps/treeshake-check/package.json',
			'apps/treeshake-check/check.mjs',
			'apps/treeshake-check/src/entry.ts',
			'pnpm-workspace.yaml',
		])
		expect(await fs.pathExists(join(dir, 'apps', 'treeshake-check', 'package.json'))).toBe(true)
		expect(await fs.pathExists(join(dir, 'apps', 'treeshake-check', 'check.mjs'))).toBe(true)
		expect(await fs.pathExists(join(dir, 'apps', 'treeshake-check', 'src', 'entry.ts'))).toBe(true)
	})

	it('writes a pnpm-workspace.yaml listing the root and apps/*', async () => {
		const dir = newTmpDir()
		await generateTreeshakeCheck(dir, {
			workspaceName: '@my-org/my-lib',
			allowedSubpath: 'clipboard',
			forbiddenSubpaths: [],
		})
		const ws = await fs.readFile(join(dir, 'pnpm-workspace.yaml'), 'utf-8')
		expect(parseWorkspacePackages(ws)).toEqual(['.', 'apps/*'])
		// Build approvals use the allowBuilds map (pnpm 11 ignores the older
		// onlyBuiltDependencies list → ERR_PNPM_IGNORED_BUILDS).
		expect(ws).toContain('allowBuilds')
		expect(ws).toContain('esbuild: true')
		// docs-path (apps/docs) build approvals are seeded ahead of need
		expect(ws).toContain('sharp: true')
		expect(ws).toContain('core-js: false')
	})

	const generate = (dir: string, packageManager?: 'bun') =>
		generateTreeshakeCheck(dir, {
			workspaceName: '@my-org/my-lib',
			allowedSubpath: 'clipboard',
			forbiddenSubpaths: [],
			packageManager,
		})

	it.each([
		['indented', "# mine\npackages:\n  # libs\n  - 'packages/*'\n", ['.', 'apps/*', 'packages/*']],
		['flush-left', 'packages:\n- packages/*\n', ['.', 'apps/*', 'packages/*']],
		['settings-only', 'verifyDepsBeforeRun: false\n', ['.', 'apps/*']],
		['apps/* without the root', "packages:\n  - 'apps/*'\n", ['.', 'apps/*']],
	])('merges into an existing pnpm-workspace.yaml (%s)', async (_, before, members) => {
		const dir = newTmpDir()
		const file = join(dir, 'pnpm-workspace.yaml')
		await fs.writeFile(file, before)

		expect(await generate(dir)).toContain('pnpm-workspace.yaml')
		const ws = await fs.readFile(file, 'utf-8')
		expect(parseWorkspacePackages(ws)).toEqual(members)
		expect(ws).toMatch(/^allowBuilds:\n {2}esbuild: true$/m)
		for (const line of before.split('\n')) expect(ws).toContain(line)
		// One indent per list, or the YAML is invalid.
		const list = /^packages:\n((?:[ \t]*-.*\n)+)/m.exec(ws)?.[1] ?? ''
		expect(new Set(list.match(/^[ \t]*(?=-)/gm)).size).toBe(1)

		expect(await generate(dir)).not.toContain('pnpm-workspace.yaml')
		expect(await fs.readFile(file, 'utf-8')).toBe(ws)
	})

	it.each([
		[
			'CRLF, flush-left',
			"packages:\r\n- 'packages/*'\r\n",
			"packages:\r\n- '.'\r\n- 'apps/*'\r\n- 'packages/*'\r\n\r\n# pnpm",
		],
		[
			'CRLF, indented and already listed',
			"packages:\r\n  - '.'\r\n  - 'apps/*'\r\nallowBuilds:\r\n  sharp: true\r\n",
			'allowBuilds:\r\n  esbuild: true\r\n  sharp: true\r\n',
		],
		[
			'4-space allowBuilds',
			"packages:\n    - 'apps/*'\nallowBuilds:\n    # mine\n    sharp: true\n",
			"packages:\n    - '.'\n    - 'apps/*'\nallowBuilds:\n    esbuild: true\n    # mine\n    sharp: true\n",
		],
		[
			'an empty allowBuilds key',
			"allowBuilds:\nverifyDepsBeforeRun: false\npackages:\n  - '.'\n  - 'apps/*'\n",
			'allowBuilds:\n  esbuild: true\nverifyDepsBeforeRun: false\n',
		],
		[
			'a byte-order mark',
			'\uFEFFallowBuilds:\n  sharp: true\n',
			'allowBuilds:\n  esbuild: true\n  sharp: true\n',
		],
	])('keeps the indent and line endings (%s)', async (_, before, expected) => {
		const dir = newTmpDir()
		await fs.writeFile(join(dir, 'pnpm-workspace.yaml'), before)
		await generate(dir)
		const ws = await fs.readFile(join(dir, 'pnpm-workspace.yaml'), 'utf-8')
		expect(ws).toContain(expected)
		if (before.includes('\r\n')) expect(ws.replace(/\r\n/g, '')).not.toMatch(/[\r\n]/)
	})

	it.each([
		['allowBuilds: {}', "packages:\n  - '.'\n  - 'apps/*'\nallowBuilds: {}\n"],
		[
			'an inline allowBuilds map',
			"packages: # x\n  - '.'\n  - 'apps/*'\nallowBuilds: { sharp: true }\n",
		],
		['a packages list on the next line', "packages:\n  ['packages/*']\n"],
		['a quoted packages key', "'packages':\n  - 'packages/*'\n"],
	])('leaves %s alone and says so', async (_, before) => {
		const warn = vi.spyOn(console, 'error').mockImplementation(() => {})
		const dir = newTmpDir()
		await fs.writeFile(join(dir, 'pnpm-workspace.yaml'), before)
		expect(await generate(dir)).not.toContain('pnpm-workspace.yaml')
		expect(await fs.readFile(join(dir, 'pnpm-workspace.yaml'), 'utf-8')).toBe(before)
		expect(warn).toHaveBeenCalledWith(expect.stringContaining('by hand'))
		warn.mockRestore()
	})

	it('keeps a hand-made esbuild build decision', async () => {
		const dir = newTmpDir()
		await fs.writeFile(join(dir, 'pnpm-workspace.yaml'), 'allowBuilds:\n  esbuild: false\n')
		await generate(dir)
		const ws = await fs.readFile(join(dir, 'pnpm-workspace.yaml'), 'utf-8')
		expect(ws).toContain('esbuild: false')
		expect(ws).not.toContain('esbuild: true')
	})

	it('leaves an inline packages list alone', async () => {
		const dir = newTmpDir()
		const before = "packages: ['packages/*']\n"
		await fs.writeFile(join(dir, 'pnpm-workspace.yaml'), before)
		expect(await generate(dir)).not.toContain('pnpm-workspace.yaml')
		expect(await fs.readFile(join(dir, 'pnpm-workspace.yaml'), 'utf-8')).toBe(before)
	})

	it.each([
		['none', undefined, ['.', 'apps/*']],
		['an array', ['packages/*'], ['.', 'packages/*', 'apps/*']],
		['apps/* without the root', ['apps/*'], ['.', 'apps/*']],
		[
			'the packages form',
			{ packages: ['packages/*'] },
			{ packages: ['.', 'packages/*', 'apps/*'] },
		],
		['a catalog only', { catalog: {} }, { catalog: {}, packages: ['.', 'apps/*'] }],
	])('lists the root and apps/* in Bun workspaces (%s)', async (_, before, after) => {
		const dir = newTmpDir()
		await fs.writeFile(
			join(dir, 'package.json'),
			JSON.stringify({ name: '@my-org/my-lib', workspaces: before }, null, '\t')
		)

		expect(await generate(dir, 'bun')).toContain('package.json')
		const source = await fs.readFile(join(dir, 'package.json'), 'utf-8')
		expect(JSON.parse(source).workspaces).toEqual(after)
		expect(source).toContain('\n\t"name"')
		expect(await fs.pathExists(join(dir, 'pnpm-workspace.yaml'))).toBe(false)
		expect(await generate(dir, 'bun')).not.toContain('package.json')
	})

	it('reads a Bun package.json that starts with a byte-order mark', async () => {
		const dir = newTmpDir()
		await fs.writeFile(join(dir, 'package.json'), '\uFEFF{ "name": "@my-org/my-lib" }\n')

		expect(await generate(dir, 'bun')).toContain('package.json')
		const pkg = await fs.readJson(join(dir, 'package.json'))
		expect(pkg.workspaces).toEqual(['.', 'apps/*'])
	})

	it('bakes the workspace name + allowed subpath into entry.ts', async () => {
		const dir = newTmpDir()
		await generateTreeshakeCheck(dir, {
			workspaceName: '@my-org/my-lib',
			allowedSubpath: 'clipboard',
			forbiddenSubpaths: ['geolocation'],
		})
		const entry = await fs.readFile(
			join(dir, 'apps', 'treeshake-check', 'src', 'entry.ts'),
			'utf-8'
		)
		expect(entry).toContain("export * from '@my-org/my-lib/clipboard'")
	})

	it('emits ALLOWED_MODULES + FORBIDDEN_MODULES in check.mjs', async () => {
		const dir = newTmpDir()
		await generateTreeshakeCheck(dir, {
			workspaceName: '@my-org/my-lib',
			allowedSubpath: 'clipboard',
			forbiddenSubpaths: ['geolocation', 'storage'],
		})
		const check = await fs.readFile(join(dir, 'apps', 'treeshake-check', 'check.mjs'), 'utf-8')
		expect(check).toContain('ALLOWED_MODULES = ["clipboard"]')
		expect(check).toContain('FORBIDDEN_MODULES')
		expect(check).toContain('geolocation')
		expect(check).toContain('storage')
		expect(check).toContain("import { build } from 'esbuild'")
	})

	it('uses workspace:* for the dependency on the target library', async () => {
		const dir = newTmpDir()
		await generateTreeshakeCheck(dir, {
			workspaceName: '@my-org/my-lib',
			allowedSubpath: 'clipboard',
			forbiddenSubpaths: [],
		})
		const pkg = await fs.readJson(join(dir, 'apps', 'treeshake-check', 'package.json'))
		expect(pkg.dependencies['@my-org/my-lib']).toBe('workspace:*')
		expect(pkg.devDependencies.esbuild).toBeDefined()
		expect(pkg.private).toBe(true)
	})

	it('keeps app files that already exist and writes only the missing ones (#1226)', async () => {
		const dir = newTmpDir()
		const app = join(dir, 'apps', 'treeshake-check')
		await fs.outputFile(join(app, 'package.json'), '{ "name": "mine" }\n')
		await fs.outputFile(join(app, 'src', 'entry.ts'), '// mine\n')

		const written = await generateTreeshakeCheck(dir, {
			workspaceName: '@my-org/my-lib',
			allowedSubpath: 'clipboard',
			forbiddenSubpaths: ['geolocation'],
		})

		expect(await fs.readFile(join(app, 'package.json'), 'utf-8')).toBe('{ "name": "mine" }\n')
		expect(await fs.readFile(join(app, 'src', 'entry.ts'), 'utf-8')).toBe('// mine\n')
		expect(await fs.pathExists(join(app, 'check.mjs'))).toBe(true)
		expect(written).toContain(join('apps', 'treeshake-check', 'check.mjs'))
		expect(written).not.toContain(join('apps', 'treeshake-check', 'package.json'))
		expect(written).not.toContain(join('apps', 'treeshake-check', 'src', 'entry.ts'))
	})
})
