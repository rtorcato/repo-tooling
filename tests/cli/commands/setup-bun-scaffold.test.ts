import { join, relative } from 'node:path'
import fs from 'fs-extra'
import inquirer from 'inquirer'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { forPackageManager } from '../../../src/base/package-manager.js'
import { fixCommand } from '../../../src/cli/commands/fix.js'
import { setupProject } from '../../../src/cli/commands/setup.js'
import { generateCommunityHealth } from '../../../src/cli/generators/community-health.js'
import { generatePrePushHook } from '../../../src/cli/generators/git.js'
import { generateKnipConfig } from '../../../src/cli/generators/misc.js'
import {
	composeVerifyScript,
	composeVerifyScriptFromPkg,
} from '../../../src/cli/generators/package-json.js'
import { generateTreeshakeCheck } from '../../../src/cli/generators/treeshake.js'
import { buildPresetConfig } from '../../../src/cli/commands/setup-presets.js'
import { useTmpDir } from '../../helpers/tmp-dir.js'

// Step 2 of the Bun plan (#1181): the files `setup` writes for a Bun repo. CI
// workflows (#1183) and Dependabot (#1185) are later steps and still say pnpm,
// so the sweeps below skip `.github/`.
vi.mock('inquirer', () => ({ default: { prompt: vi.fn() } }))

// Preflight and install are the parts that shell out; both are swapped here.
vi.mock('../../../src/cli/generators/misc.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../../src/cli/generators/misc.js')>()
	return {
		...actual,
		detectPnpmVersion: vi.fn(actual.detectPnpmVersion),
		detectBunVersion: vi.fn(() => null),
	}
})
vi.mock('../../../src/cli/utils/install.js', () => ({ installDependencies: vi.fn() }))

const newTmpDir = useTmpDir()

async function listFiles(dir: string, base = dir): Promise<string[]> {
	const out: string[] = []
	for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name)
		if (entry.isDirectory()) out.push(...(await listFiles(full, base)))
		else out.push(relative(base, full))
	}
	return out
}

async function scaffold(preset: string, extra: Record<string, unknown> = {}) {
	const dir = newTmpDir()
	const log = vi.spyOn(console, 'log').mockImplementation(() => {})
	const error = vi.spyOn(console, 'error').mockImplementation(() => {})
	const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
	try {
		await setupProject({
			directory: dir,
			preset,
			yes: true,
			skipInstall: true,
			packageManager: 'bun',
			...extra,
		} as Parameters<typeof setupProject>[0])
	} finally {
		log.mockRestore()
		error.mockRestore()
		warn.mockRestore()
	}
	return dir
}

beforeEach(() => {
	vi.mocked(inquirer.prompt).mockReset()
})

afterEach(() => {
	process.exitCode = undefined
})

describe('setup --package-manager bun --preset library', () => {
	it('writes no pnpm command, file or pin outside .github/', async () => {
		const dir = await scaffold('library')
		expect(process.exitCode).toBeUndefined()

		const files = (await listFiles(dir)).filter((f) => !f.startsWith('.github/'))
		expect(files).toContain('package.json')
		// No pnpm file.
		expect(files.filter((f) => /pnpm/i.test(f))).toEqual([])

		// No pnpm command or pin in any file's text.
		const offenders: string[] = []
		for (const file of files) {
			if ((await fs.readFile(join(dir, file), 'utf-8')).includes('pnpm')) offenders.push(file)
		}
		expect(offenders).toEqual([])
	})

	it('pins packageManager to bun@x.y.z', async () => {
		const dir = await scaffold('library')
		const pkg = await fs.readJson(join(dir, 'package.json'))
		expect(pkg.packageManager).toMatch(/^bun@\d+\.\d+\.\d+$/)
	})

	it('writes the verify script and the pre-push hook with bun', async () => {
		const dir = await scaffold('library')
		const pkg = await fs.readJson(join(dir, 'package.json'))
		expect(pkg.scripts.verify).toContain('bun run typecheck')
		expect(pkg.scripts.verify).toContain('bunx --no-install vitest run')
		expect(pkg.scripts.verify).not.toMatch(/\bpnpm\b/)
		expect(await fs.readFile(join(dir, '.husky', 'pre-push'), 'utf-8')).toContain('bun run verify')
	})

	it('puts bun commands in the README and drops the pnpm store from .gitignore', async () => {
		const dir = await scaffold('library')
		const readme = await fs.readFile(join(dir, 'README.md'), 'utf-8')
		expect(readme).toContain('bun install')
		expect(readme).toContain('bun run build')
		expect(readme).not.toContain('npm install')
		const gitignore = await fs.readFile(join(dir, '.gitignore'), 'utf-8')
		expect(gitignore).toContain('node_modules/')
		expect(gitignore).not.toContain('pnpm')
	})

	it('records bun in .repo-tooling.json', async () => {
		const dir = await scaffold('library')
		const lock = await fs.readJson(join(dir, '.repo-tooling.json'))
		expect(lock.record.config.packageManager).toBe('bun')
	})

	it('replaces a pnpm pin already in package.json', async () => {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, 'package.json'), { name: 'demo', packageManager: 'pnpm@10.0.0' })
		const log = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await setupProject({
				directory: dir,
				preset: 'library',
				yes: true,
				skipInstall: true,
				packageManager: 'bun',
			} as Parameters<typeof setupProject>[0])
		} finally {
			log.mockRestore()
		}
		expect((await fs.readJson(join(dir, 'package.json'))).packageManager).toMatch(/^bun@/)
	})
})

describe('setup preflight for bun', () => {
	it('stops before writing when bun is not on PATH, without the corepack hint', async () => {
		const dir = newTmpDir()
		const error = vi.spyOn(console, 'error').mockImplementation(() => {})
		const log = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await setupProject({
				directory: dir,
				preset: 'library',
				yes: true,
				packageManager: 'bun',
			} as Parameters<typeof setupProject>[0])
			const printed = error.mock.calls.flat().join('\n')
			expect(process.exitCode).toBe(1)
			expect(printed).toContain('bun is not on PATH')
			expect(printed).not.toContain('corepack')
			expect(printed).not.toContain('pnpm')
			expect(await fs.readdir(dir)).toEqual([])
		} finally {
			error.mockRestore()
			log.mockRestore()
		}
	})
})

describe('workspaces for bun', () => {
	const exportsMap = { '.': './dist/index.js', './a': './dist/a.js', './b': './dist/b.js' }

	it('declares the root and apps/* in package.json for the treeshake check, with no pnpm-workspace.yaml', async () => {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, 'package.json'), { name: 'demo', exports: exportsMap })
		const written = await generateTreeshakeCheck(dir, {
			workspaceName: 'demo',
			allowedSubpath: 'a',
			forbiddenSubpaths: ['b'],
			packageManager: 'bun',
		})
		expect(written).toContain('package.json')
		expect(written).not.toContain('pnpm-workspace.yaml')
		expect(await fs.pathExists(join(dir, 'pnpm-workspace.yaml'))).toBe(false)
		expect((await fs.readJson(join(dir, 'package.json'))).workspaces).toEqual(['.', 'apps/*'])
	})

	it('keeps workspace globs the repo already declares', async () => {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, 'package.json'), { name: 'demo', workspaces: ['packages/*'] })
		await generateTreeshakeCheck(dir, {
			workspaceName: 'demo',
			allowedSubpath: 'a',
			forbiddenSubpaths: ['b'],
			packageManager: 'bun',
		})
		expect((await fs.readJson(join(dir, 'package.json'))).workspaces).toEqual([
			'.',
			'packages/*',
			'apps/*',
		])
	})

	it('still writes pnpm-workspace.yaml for pnpm', async () => {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, 'package.json'), { name: 'demo' })
		await generateTreeshakeCheck(dir, {
			workspaceName: 'demo',
			allowedSubpath: 'a',
			forbiddenSubpaths: ['b'],
		})
		expect(await fs.pathExists(join(dir, 'pnpm-workspace.yaml'))).toBe(true)
		expect((await fs.readJson(join(dir, 'package.json'))).workspaces).toBeUndefined()
	})

	it('builds the knip workspaces form from package.json#workspaces', async () => {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, 'package.json'), {
			name: 'demo',
			packageManager: 'bun@1.5.0',
			workspaces: ['apps/*', 'packages/*'],
		})
		await generateKnipConfig(dir)
		const knip = await fs.readJson(join(dir, 'knip.json'))
		expect(Object.keys(knip.workspaces)).toEqual(['.', 'apps/*', 'packages/*'])
	})

	it('leaves pnpm knip output alone when package.json has workspaces', async () => {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, 'package.json'), { name: 'demo', workspaces: ['apps/*'] })
		await generateKnipConfig(dir)
		expect((await fs.readJson(join(dir, 'knip.json'))).workspaces).toBeUndefined()
	})
})

describe('the verify script', () => {
	it('is the same text for pnpm as before and uses bun run / bunx --no-install for bun', () => {
		const config = buildPresetConfig('library', 'demo')
		const pnpm = composeVerifyScript(config, { includeTreeshake: true })
		expect(pnpm).toBe(
			'pnpm typecheck && pnpm check && pnpm exec vitest run && pnpm treeshake && pnpm build && pnpm publint && pnpm attw'
		)
		const bun = composeVerifyScript(
			{ ...config, packageManager: 'bun' },
			{ includeTreeshake: true }
		)
		expect(bun).toBe(
			'bun run typecheck && bun run check && bunx --no-install vitest run && bun run treeshake && bun run build && bun run publint && bun run attw'
		)
	})

	it('derives the chain from a package.json for either manager', () => {
		const pkg = {
			scripts: { typecheck: 'tsc', check: 'biome check .', build: 'tsup' },
			devDependencies: { vitest: '^4', publint: '^0.3' },
		}
		expect(composeVerifyScriptFromPkg(pkg)).toBe(
			'pnpm typecheck && pnpm check && pnpm exec vitest run && pnpm build && pnpm publint'
		)
		expect(composeVerifyScriptFromPkg(pkg, { packageManager: 'bun' })).toBe(
			'bun run typecheck && bun run check && bunx --no-install vitest run && bun run build && bun run publint'
		)
	})

	it('keeps attw, after the build it lints, when the package has the script', () => {
		const scripts = { typecheck: 'tsc', build: 'tsup', attw: 'attw --pack' }
		expect(composeVerifyScriptFromPkg({ scripts })).toBe(
			'pnpm typecheck && pnpm build && pnpm attw'
		)
		expect(
			composeVerifyScriptFromPkg({ scripts: { ...scripts, publint: 'publint --strict' } })
		).toBe('pnpm typecheck && pnpm build && pnpm publint && pnpm attw')
		expect(composeVerifyScriptFromPkg({ scripts, devDependencies: { 'vite-plus': '^1' } })).toBe(
			'pnpm exec vp test run && pnpm build && pnpm attw'
		)
	})
})

describe('forPackageManager', () => {
	it('returns pnpm text untouched', () => {
		const text = 'Run `pnpm install`, then `pnpm exec biome check .` and pnpm --filter=x run y.'
		expect(forPackageManager(text, 'pnpm')).toBe(text)
	})

	it('rewrites install, exec, filter and scripts for bun', () => {
		expect(
			forPackageManager(
				'pnpm install\npnpm exec biome check .\npnpm --filter=*treeshake-check run check\npnpm test:e2e',
				'bun'
			)
		).toBe(
			"bun install\nbunx --no-install biome check .\nbun run --filter '*treeshake-check' check\nbun run test:e2e"
		)
	})
})

describe('hooks and prose written by fixers', () => {
	it('detects bun from the directory for the pre-push hook', async () => {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, 'package.json'), { name: 'demo', packageManager: 'bun@1.5.0' })
		await generatePrePushHook(dir)
		expect(await fs.readFile(join(dir, '.husky', 'pre-push'), 'utf-8')).toContain('bun run verify')
	})

	it('keeps pnpm verify for a repo with no signal', async () => {
		const dir = newTmpDir()
		await generatePrePushHook(dir)
		const hook = await fs.readFile(join(dir, '.husky', 'pre-push'), 'utf-8')
		expect(hook).toContain('pnpm verify')
	})

	it('does not append a second verify line to a bun hook', async () => {
		const dir = newTmpDir()
		await fs.outputFile(join(dir, '.husky', 'pre-push'), 'bun run verify\n')
		await generatePrePushHook(dir, 'bun')
		expect(await fs.readFile(join(dir, '.husky', 'pre-push'), 'utf-8')).toBe('bun run verify\n')
	})

	it('writes CONTRIBUTING and the PR template with bun commands', async () => {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, 'package.json'), { name: 'demo', packageManager: 'bun@1.5.0' })
		await generateCommunityHealth(dir, { neutral: false })
		const contributing = await fs.readFile(join(dir, 'CONTRIBUTING.md'), 'utf-8')
		const template = await fs.readFile(join(dir, '.github', 'PULL_REQUEST_TEMPLATE.md'), 'utf-8')
		expect(contributing).toContain('bun install')
		expect(contributing).toContain('bun run test')
		expect(`${contributing}${template}`).not.toContain('pnpm')
	})
})

describe('fix engines on a bun repo', () => {
	beforeEach(() => {
		vi.spyOn(console, 'log').mockImplementation(() => {})
		vi.spyOn(console, 'error').mockImplementation(() => {})
	})
	afterEach(() => {
		vi.restoreAllMocks()
	})

	it('pins bun@x.y.z, not pnpm', async () => {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, 'package.json'), { name: 'demo', version: '0.0.0' })
		await fs.outputFile(join(dir, 'bun.lock'), '{}\n')
		await fixCommand('engines', { directory: dir, yes: true })
		expect((await fs.readJson(join(dir, 'package.json'))).packageManager).toMatch(
			/^bun@\d+\.\d+\.\d+$/
		)
	})
})

describe('lint presets', () => {
	it('ignore bun.lock next to pnpm-lock.yaml', async () => {
		const biome = await fs.readJson(join(__dirname, '../../../tooling/biome/preset.json'))
		expect(biome.files.includes).toContain('!**/bun.lock')
		const eslint = await fs.readFile(join(__dirname, '../../../tooling/eslint/base.mjs'), 'utf-8')
		expect(eslint).toContain("'bun.lock'")
	})
})
