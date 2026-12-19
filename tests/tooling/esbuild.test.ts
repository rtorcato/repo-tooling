import { access, mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildCode, externalsPlugins } from '../../tooling/esbuild/index.mjs'

async function project(pkg?: object) {
	const dir = await mkdtemp(join(tmpdir(), 'esbuild-externals-'))
	if (pkg) await writeFile(join(dir, 'package.json'), JSON.stringify(pkg))
	return dir
}

describe('esbuild externalsPlugins', () => {
	it('skips esbuild-node-externals for a zero-dependency package', async () => {
		expect(
			await externalsPlugins(await project({ name: 'x', devDependencies: { a: '1' } }))
		).toEqual([])
	})

	it('skips it when there is no package.json', async () => {
		expect(await externalsPlugins(await project())).toEqual([])
	})

	it('loads the plugin when the package declares dependencies', async () => {
		const plugins = await externalsPlugins(await project({ dependencies: { a: '1' } }))
		expect(plugins.map((p) => p.name)).toEqual(['node-externals'])
	})
})

describe('esbuild buildCode output layout', () => {
	// `absWorkingDir` stands in for the cwd, which vitest workers cannot change
	async function build(entries: string[], options = {}) {
		const dir = await project()
		for (const entry of entries) {
			await mkdir(dirname(join(dir, entry)), { recursive: true })
			await writeFile(join(dir, entry), 'export const a = 1\n')
		}
		await buildCode(entries, { absWorkingDir: dir, logLevel: 'silent', ...options })
		return (file: string) =>
			access(join(dir, file)).then(
				() => true,
				() => false
			)
	}

	it('keeps the folder of a single entry under src', async () => {
		const built = await build(['src/placeholder/index.ts'])
		expect(await built('dist/placeholder/index.js')).toBe(true)
		expect(await built('dist/index.js')).toBe(false)
	})

	it('builds a lone src/index.ts to dist/index.js', async () => {
		const built = await build(['src/index.ts'])
		expect(await built('dist/index.js')).toBe(true)
	})

	it('leaves the base to esbuild for entries outside src', async () => {
		const built = await build(['lib/foo/index.ts'])
		expect(await built('dist/index.js')).toBe(true)
	})

	it('lets the caller set outbase', async () => {
		const built = await build(['src/cli/index.ts'], { outbase: 'src/cli' })
		expect(await built('dist/index.js')).toBe(true)
	})
})
