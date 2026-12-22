import { join } from 'node:path'
import fs from 'fs-extra'
import { describe, expect, it } from 'vitest'
import {
	bunGitlabConflict,
	detectPackageManager,
	isPackageManager,
	packageManagerCommands,
	packageManagerConflicts,
	packageManagerOf,
} from '../../src/base/package-manager.js'
import { buildPresetConfig } from '../../src/cli/commands/setup-presets.js'
import { writeLockfile } from '../../src/cli/utils/lockfile.js'
import { useTmpDir } from '../helpers/tmp-dir.js'

const newTmpDir = useTmpDir()

describe('packageManagerOf', () => {
	it('reads a missing setting as pnpm', () => {
		expect(packageManagerOf({})).toBe('pnpm')
		expect(packageManagerOf({ packageManager: 'pnpm' })).toBe('pnpm')
		expect(packageManagerOf({ packageManager: 'bun' })).toBe('bun')
	})

	it('accepts only the two managers', () => {
		expect(isPackageManager('pnpm')).toBe(true)
		expect(isPackageManager('bun')).toBe(true)
		expect(isPackageManager('yarn')).toBe(false)
		expect(isPackageManager(undefined)).toBe(false)
	})
})

describe('packageManagerCommands', () => {
	it('spells the pnpm commands the generators emit today', () => {
		const pm = packageManagerCommands('pnpm')
		expect(pm.install).toBe('pnpm install')
		expect(pm.frozenInstall).toBe('pnpm install --frozen-lockfile')
		expect(pm.run('build')).toBe('pnpm run build')
		expect(pm.exec('publint --strict')).toBe('pnpm exec publint --strict')
		expect(pm.filter('*treeshake-check', 'check')).toBe('pnpm --filter=*treeshake-check run check')
		expect(pm.addDev('vitest')).toBe('pnpm add -D vitest')
		expect(pm.lockfile).toBe('pnpm-lock.yaml')
		expect(pm.cacheDir).toBe('~/.pnpm-store')
		expect(pm.setupStep.uses).toBe('pnpm/action-setup@v6')
	})

	it('has the Bun equivalent of every entry', () => {
		const pm = packageManagerCommands('bun')
		expect(pm.install).toBe('bun install')
		expect(pm.frozenInstall).toBe('bun install --frozen-lockfile')
		expect(pm.run('build')).toBe('bun run build')
		expect(pm.exec('publint --strict')).toBe('bunx --no-install publint --strict')
		expect(pm.filter('*treeshake-check', 'check')).toBe("bun run --filter '*treeshake-check' check")
		expect(pm.addDev('vitest')).toBe('bun add -d vitest')
		expect(pm.lockfile).toBe('bun.lock')
		expect(pm.cacheDir).toBe('~/.bun/install/cache')
		expect(pm.setupStep.uses).toBe('oven-sh/setup-bun@v2')
	})
})

describe('detectPackageManager', () => {
	async function repoWith(files: Record<string, string>): Promise<string> {
		const dir = newTmpDir()
		for (const [name, content] of Object.entries(files)) {
			await fs.outputFile(join(dir, name), content)
		}
		return dir
	}

	it('answers null when nothing says, so an npm or Yarn repo is not read as pnpm', async () => {
		expect(await detectPackageManager(await repoWith({ 'package-lock.json': '{}' }))).toBeNull()
		expect(
			await detectPackageManager(await repoWith({}), { packageManager: 'yarn@4.0.0' })
		).toBeNull()
	})

	it('reads the lockfile files: pnpm-lock.yaml, pnpm-workspace.yaml, bun.lock, bun.lockb', async () => {
		expect(await detectPackageManager(await repoWith({ 'pnpm-lock.yaml': '' }))).toBe('pnpm')
		expect(await detectPackageManager(await repoWith({ 'pnpm-workspace.yaml': '' }))).toBe('pnpm')
		expect(await detectPackageManager(await repoWith({ 'bun.lock': '' }))).toBe('bun')
		expect(await detectPackageManager(await repoWith({ 'bun.lockb': '' }))).toBe('bun')
	})

	it('prefers package.json#packageManager over the files', async () => {
		const dir = await repoWith({ 'pnpm-lock.yaml': '' })
		expect(await detectPackageManager(dir, { packageManager: 'bun@1.3.0' })).toBe('bun')
		expect(await detectPackageManager(dir, { packageManager: 'pnpm@11.1.3' })).toBe('pnpm')
	})

	it('falls through to the files when packageManager names something else', async () => {
		const dir = await repoWith({ 'pnpm-lock.yaml': '' })
		expect(await detectPackageManager(dir, { packageManager: 'yarn@4.0.0' })).toBe('pnpm')
	})

	it('prefers pnpm when both lockfiles exist, as usesPnpm always did', async () => {
		expect(
			await detectPackageManager(await repoWith({ 'pnpm-lock.yaml': '', 'bun.lock': '' }))
		).toBe('pnpm')
	})

	it('prefers the setting in .repo-tooling.json over everything else', async () => {
		const dir = await repoWith({ 'pnpm-lock.yaml': '' })
		await writeLockfile(dir, { ...buildPresetConfig('library', 'demo'), packageManager: 'bun' })
		expect(await detectPackageManager(dir, { packageManager: 'pnpm@11.1.3' })).toBe('bun')
	})

	it('ignores a lockfile with no setting and a corrupt one', async () => {
		const dir = await repoWith({ 'bun.lock': '' })
		await writeLockfile(dir, buildPresetConfig('library', 'demo'))
		expect(await detectPackageManager(dir)).toBe('bun')
		await fs.writeFile(join(dir, '.repo-tooling.json'), '{ not json')
		expect(await detectPackageManager(dir)).toBe('bun')
	})
})

describe('unsupported Bun combinations', () => {
	it('lets pnpm and an unset manager through', () => {
		expect(packageManagerConflicts({ vitePlus: true, turborepo: true, nx: true })).toEqual([])
		expect(packageManagerConflicts({ packageManager: 'pnpm', vitePlus: true })).toEqual([])
	})

	it.each([
		['vitePlus', /vitePlus/],
		['turborepo', /turborepo/],
		['nx', /nx/],
	] as const)('refuses Bun with %s', (key, message) => {
		const errors = packageManagerConflicts({ packageManager: 'bun', [key]: true })
		expect(errors).toHaveLength(1)
		expect(errors[0]).toMatch(message)
	})

	it('allows plain Bun', () => {
		expect(packageManagerConflicts({ packageManager: 'bun' })).toEqual([])
	})

	it('refuses Bun beside a .gitlab-ci.yml, and only then', async () => {
		const dir = newTmpDir()
		expect(await bunGitlabConflict(dir, { packageManager: 'bun' })).toBeNull()
		await fs.outputFile(join(dir, '.gitlab-ci.yml'), '')
		expect(await bunGitlabConflict(dir, { packageManager: 'bun' })).toMatch(/GitLab CI/)
		expect(await bunGitlabConflict(dir, { packageManager: 'pnpm' })).toBeNull()
		expect(await bunGitlabConflict(dir, {})).toBeNull()
	})
})
