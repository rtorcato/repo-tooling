import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'

const build = fileURLToPath(new URL('../helpers/rollup-build.mjs', import.meta.url))

describe('rollup preset', () => {
	it('builds a small library to ESM, CJS and declarations', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'rollup-preset-'))
		await mkdir(join(dir, 'src'))
		await writeFile(
			join(dir, 'tsconfig.json'),
			JSON.stringify({
				compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler' },
				include: ['src'],
			})
		)
		await writeFile(
			join(dir, 'src/math.ts'),
			'export const double = (n: number): number => n * 2\n'
		)
		await writeFile(
			join(dir, 'src/index.ts'),
			"import { sep } from 'node:path'\nexport { double } from './math'\nexport const separator: string = sep\n"
		)

		const { stdout } = await promisify(execFile)(process.execPath, [build], { cwd: dir })

		expect(JSON.parse(stdout)).toEqual({ esm: 4, cjs: 4 })
		// preserveModules: one output file per source file, builtins left external
		expect(await readFile(join(dir, 'dist/math.mjs'), 'utf8')).toContain('double')
		expect(await readFile(join(dir, 'dist/index.mjs'), 'utf8')).toContain("from 'node:path'")
		expect(await readFile(join(dir, 'dist/index.d.ts'), 'utf8')).toContain('separator: string')
	}, 60_000)
})
