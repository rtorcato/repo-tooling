import { join } from 'node:path'
import fs from 'fs-extra'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runDoctor } from '../../../src/cli/commands/doctor.js'
import { fixCommand } from '../../../src/cli/commands/fix.js'
import { setupProject } from '../../../src/cli/commands/setup.js'
import {
	ensureBunInstallPolicy,
	ensureTrustedDependencies,
	missingBunSettings,
	missingTrustedDependencies,
	ownScopedPackages,
	upsertBunSettings,
} from '../../../src/cli/generators/bun-install-policy.js'
import { useTmpDir } from '../../helpers/tmp-dir.js'

// The Bun install policy (#1182): bunfig.toml [install] and trustedDependencies.
const newTmpDir = useTmpDir()

const OWN = ['@acme/lib', '@acme/ui']

describe('upsertBunSettings', () => {
	it('writes an [install] table into an empty file', () => {
		const out = upsertBunSettings('', OWN)
		expect(out).toContain('[install]')
		expect(out).toContain('linker = "isolated"')
		expect(out).toContain('minimumReleaseAge = 86400')
		expect(out).toContain('minimumReleaseAgeExcludes = ["@acme/lib", "@acme/ui"]')
		expect(missingBunSettings(out, OWN)).toEqual([])
	})

	it('adds no excludes when the repo has no scoped packages', () => {
		const out = upsertBunSettings('', [])
		expect(out).not.toContain('minimumReleaseAgeExcludes')
		expect(missingBunSettings(out, [])).toEqual([])
	})

	it('merges into the existing runtime preset without touching the rest', () => {
		const preset = fs.readFileSync(join(__dirname, '../../../tooling/bun/bunfig.toml'), 'utf-8')
		const out = upsertBunSettings(preset, OWN)
		// Every original line survives, in order, and nothing is written twice.
		let from = 0
		for (const line of preset.split('\n').filter((l) => l.trim() !== '')) {
			const at = out.indexOf(line, from)
			expect(at).toBeGreaterThanOrEqual(from)
			from = at
		}
		expect(out.match(/^\[install\]/gm)).toHaveLength(1)
		expect(out.match(/^linker\s*=/gm)).toHaveLength(1)
		// New keys land inside [install], before [test].
		expect(out.indexOf('linker = "isolated"')).toBeLessThan(out.indexOf('[test]'))
	})

	it('keeps an existing value for a managed key, whichever way it went', () => {
		const toml = '[install]\nlinker = "hoisted"\nminimumReleaseAge = 0\n'
		const out = upsertBunSettings(toml, [])
		expect(out).toBe(toml)
		expect(missingBunSettings(toml, [])).toEqual([])
	})

	it('adds only the missing names to an existing single-line list', () => {
		const toml =
			'[install]\nlinker = "isolated"\nminimumReleaseAge = 3600\nminimumReleaseAgeExcludes = ["typescript", "@acme/lib"]\n'
		expect(missingBunSettings(toml, OWN)).toEqual(['minimumReleaseAgeExcludes: @acme/ui'])
		const out = upsertBunSettings(toml, OWN)
		expect(out).toContain('minimumReleaseAgeExcludes = ["typescript", "@acme/lib", "@acme/ui"]')
		expect(missingBunSettings(out, OWN)).toEqual([])
	})

	it('adds names to a multi-line list, before the closing bracket', () => {
		const toml =
			'[install]\nlinker = "isolated"\nminimumReleaseAge = 1\nminimumReleaseAgeExcludes = [\n  "typescript",\n]\n\n[test]\ncoverage = false\n'
		const out = upsertBunSettings(toml, OWN)
		expect(out).toContain('  "typescript",\n  "@acme/lib",\n  "@acme/ui",\n]')
		expect(out).toContain('[test]\ncoverage = false')
	})

	it('is idempotent', () => {
		const once = upsertBunSettings('[test]\ncoverage = false\n', OWN)
		expect(upsertBunSettings(once, OWN)).toBe(once)
	})

	it('does not read a key in another table as the install setting', () => {
		const toml = '[run]\nlinker = "x"\n\n[install]\nexact = true\n'
		expect(missingBunSettings(toml, [])).toContain('linker = "isolated"')
		expect(upsertBunSettings(toml, [])).toContain('exact = true\n\n# Isolated installs')
	})
})

describe('ownScopedPackages', () => {
	it('lists the root and workspace packages that are scoped', async () => {
		const dir = newTmpDir()
		await fs.outputJson(join(dir, 'apps', 'docs', 'package.json'), { name: '@acme/docs' })
		await fs.outputJson(join(dir, 'apps', 'plain', 'package.json'), { name: 'plain' })
		const pkg = { name: '@acme/lib', workspaces: ['apps/*', '../escape/*'] }
		expect(await ownScopedPackages(dir, pkg)).toEqual(['@acme/docs', '@acme/lib'])
	})

	it('skips a name that would break out of the quoted TOML string (#1191)', async () => {
		const dir = newTmpDir()
		const bad = [
			'@acme/x", "@evil/*',
			'@acme/x\ny = "z"',
			'@acme/x\\',
			'@acme/with space',
			'@acme/',
			'@acme/a/b',
			'@acme/x\n',
			`@acme/${'a'.repeat(220)}`,
		]
		for (const [i, name] of bad.entries()) {
			await fs.outputJson(join(dir, 'apps', `m${i}`, 'package.json'), { name })
		}
		await fs.outputJson(join(dir, 'apps', 'ok', 'package.json'), { name: '@acme/ok.pkg_1' })
		const names = await ownScopedPackages(dir, { name: '@acme/"root', workspaces: ['apps/*'] })
		expect(names).toEqual(['@acme/ok.pkg_1'])
		expect(upsertBunSettings('', names)).not.toMatch(/evil|\\|y = "z"/)
	})

	it('is empty for an unscoped repo', async () => {
		expect(await ownScopedPackages(newTmpDir(), { name: 'demo' })).toEqual([])
	})
})

describe('trustedDependencies', () => {
	it('adds esbuild to a package.json with no list', async () => {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, 'package.json'), { name: 'demo' })
		expect(await ensureTrustedDependencies(dir, true)).toBe(true)
		expect((await fs.readJson(join(dir, 'package.json'))).trustedDependencies).toEqual(['esbuild'])
		expect(await ensureTrustedDependencies(dir, true)).toBe(false)
	})

	it('keeps what is already listed, since a list replaces Bun’s built-in one', async () => {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, 'package.json'), { name: 'demo', trustedDependencies: ['sharp'] })
		await ensureTrustedDependencies(dir, true)
		expect((await fs.readJson(join(dir, 'package.json'))).trustedDependencies).toEqual([
			'sharp',
			'esbuild',
		])
	})

	it('writes nothing when no bundler needs esbuild', async () => {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, 'package.json'), { name: 'demo' })
		expect(await ensureTrustedDependencies(dir, false)).toBe(false)
		expect(missingTrustedDependencies({ name: 'demo' }, false)).toEqual([])
	})
})

describe('ensureBunInstallPolicy', () => {
	it('starts from the runtime preset when there is no bunfig.toml', async () => {
		const dir = newTmpDir()
		expect(await ensureBunInstallPolicy(dir, { name: '@acme/lib' })).toBe('bunfig.toml')
		const toml = await fs.readFile(join(dir, 'bunfig.toml'), 'utf-8')
		expect(toml).toContain('exact = true')
		expect(toml).toContain('linker = "isolated"')
		expect(toml).toContain('minimumReleaseAgeExcludes = ["@acme/lib"]')
		expect(await ensureBunInstallPolicy(dir, { name: '@acme/lib' })).toBeNull()
	})
})

describe('setup --package-manager bun', () => {
	it('writes the settings for a bun library', async () => {
		const dir = newTmpDir()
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
		const toml = await fs.readFile(join(dir, 'bunfig.toml'), 'utf-8')
		expect(toml).toContain('linker = "isolated"')
		expect(toml).toContain('minimumReleaseAge = 86400')
		// The library preset bundles with tsup, which pulls in esbuild.
		expect((await fs.readJson(join(dir, 'package.json'))).trustedDependencies).toEqual(['esbuild'])
		expect(await fs.pathExists(join(dir, 'pnpm-workspace.yaml'))).toBe(false)
	})
})

describe('doctor and fix for a bun repo', () => {
	beforeEach(() => {
		vi.spyOn(console, 'log').mockImplementation(() => {})
		vi.spyOn(console, 'error').mockImplementation(() => {})
	})
	afterEach(() => {
		vi.restoreAllMocks()
	})

	async function bunRepo(extra: Record<string, unknown> = {}) {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, 'package.json'), {
			name: '@acme/lib',
			version: '0.0.0',
			packageManager: 'bun@1.5.0',
			devDependencies: { tsup: '^8' },
			...extra,
		})
		return dir
	}
	const find = async (dir: string, check: string) =>
		(await runDoctor(dir)).find((r) => r.check === check)

	it('reports missing settings, then merges them without overwriting', async () => {
		const dir = await bunRepo()
		await fs.writeFile(join(dir, 'bunfig.toml'), '[install]\nlinker = "hoisted"\n')

		const before = await find(dir, 'bun settings')
		expect(before?.status).toBe('drift')
		expect(before?.detail).toContain('minimumReleaseAge')
		expect(before?.detail).not.toContain('linker')
		expect((await find(dir, 'bun build approvals'))?.status).toBe('drift')

		await fixCommand('bun-install', { directory: dir, yes: true })

		const toml = await fs.readFile(join(dir, 'bunfig.toml'), 'utf-8')
		expect(toml).toContain('linker = "hoisted"')
		expect(toml).not.toContain('linker = "isolated"')
		expect(toml).toContain('minimumReleaseAgeExcludes = ["@acme/lib"]')
		expect((await fs.readJson(join(dir, 'package.json'))).trustedDependencies).toEqual(['esbuild'])
		expect((await find(dir, 'bun settings'))?.status).toBe('ok')
		expect((await find(dir, 'bun build approvals'))?.status).toBe('ok')
	})

	it('grades a repo with no bunfig.toml as optional-missing', async () => {
		const dir = await bunRepo()
		expect((await find(dir, 'bun settings'))?.status).toBe('optional-missing')
	})

	it('flags a missing packageManager pin and fix engines pins bun', async () => {
		const missing = await bunRepo({ packageManager: undefined })
		await fs.outputFile(join(missing, 'bun.lock'), '{}\n')
		expect(await find(missing, 'packageManager')).toMatchObject({
			status: 'drift',
			detail: 'packageManager not set in package.json',
		})
		await fixCommand('engines', { directory: missing, yes: true })
		expect((await find(missing, 'packageManager'))?.status).toBe('ok')
	})

	it('lists installed dependencies whose build scripts Bun will not run', async () => {
		const dir = await bunRepo({ trustedDependencies: ['esbuild'] })
		await fs.outputJson(join(dir, 'node_modules', 'tsup', 'package.json'), {
			name: 'tsup',
			scripts: { postinstall: 'node x.js' },
		})
		const result = await find(dir, 'bun build approvals')
		expect(result?.status).toBe('optional-missing')
		expect(result?.detail).toContain('tsup')
	})

	it('leaves a pnpm repo’s report without bun checks', async () => {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, 'package.json'), { name: 'demo', packageManager: 'pnpm@11.1.3' })
		const names = (await runDoctor(dir)).map((r) => r.check)
		expect(names).not.toContain('bun settings')
		expect(names).not.toContain('bun build approvals')
	})
})
