import { join } from 'node:path'
import fs from 'fs-extra'
import inquirer from 'inquirer'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setupProject } from '../../../src/cli/commands/setup.js'
import {
	buildPresetConfig,
	CONFIG_SCHEMA,
	PRESET_NAMES,
	validateProjectConfig,
} from '../../../src/cli/commands/setup-presets.js'
import { useTmpDir } from '../../helpers/tmp-dir.js'

// The scaffold itself is covered in setup.test.ts. These tests only dry-run, so
// nothing here installs or shells out.
const newTmpDir = useTmpDir()

/** Run `setup` with the console silenced; resolves to what it printed and the exit code. */
async function runSetup(options: Parameters<typeof setupProject>[0]) {
	const log = vi.spyOn(console, 'log').mockImplementation(() => {})
	const error = vi.spyOn(console, 'error').mockImplementation(() => {})
	try {
		await setupProject({ skipInstall: true, ...options })
		return {
			exitCode: process.exitCode,
			stdout: log.mock.calls.flat().join('\n'),
			stderr: error.mock.calls.flat().join('\n'),
		}
	} finally {
		log.mockRestore()
		error.mockRestore()
	}
}

afterEach(() => {
	process.exitCode = undefined
})

describe('packageManager in ProjectConfig', () => {
	const base = () => buildPresetConfig('library', 'demo')

	it('is in the JSON Schema, optional, with pnpm and bun', () => {
		expect(CONFIG_SCHEMA.properties.packageManager).toEqual({
			type: 'string',
			enum: ['pnpm', 'bun'],
		})
		expect(CONFIG_SCHEMA.required).not.toContain('packageManager')
	})

	it('is left off every preset, so a preset reads as pnpm', () => {
		for (const name of PRESET_NAMES) {
			expect(buildPresetConfig(name, 'demo')).not.toHaveProperty('packageManager')
		}
	})

	it.each(['pnpm', 'bun'])('accepts %s', (packageManager) => {
		expect(validateProjectConfig({ ...base(), packageManager })).toEqual({
			valid: true,
			errors: [],
		})
	})

	it('accepts a config with no packageManager', () => {
		expect(validateProjectConfig(base())).toEqual({ valid: true, errors: [] })
	})

	it('rejects any other value', () => {
		const { valid, errors } = validateProjectConfig({ ...base(), packageManager: 'yarn' })
		expect(valid).toBe(false)
		expect(errors).toEqual(['packageManager must be one of: pnpm, bun'])
	})

	it.each(['vitePlus', 'turborepo', 'nx'])('rejects bun with %s', (key) => {
		const { valid, errors } = validateProjectConfig({
			...base(),
			packageManager: 'bun',
			[key]: true,
		})
		expect(valid).toBe(false)
		expect(errors.join('\n')).toContain(key)
	})

	it.each(['vitePlus', 'turborepo', 'nx'])('still accepts pnpm with %s', (key) => {
		const config = { ...base(), packageManager: 'pnpm', [key]: true }
		expect(validateProjectConfig(config).errors.join('\n')).not.toContain('packageManager')
	})
})

describe('setup --package-manager', () => {
	it('previews bun in the resolved config', async () => {
		const dir = newTmpDir()
		const { exitCode, stdout } = await runSetup({
			directory: dir,
			preset: 'library',
			dryRun: true,
			packageManager: 'bun',
		})
		expect(exitCode).toBeUndefined()
		expect(JSON.parse(stdout).config.packageManager).toBe('bun')
		expect(await fs.readdir(dir)).toEqual([])
	})

	it('leaves pnpm as no setting at all, so the preview is what it was', async () => {
		const directory = newTmpDir()
		const withFlag = await runSetup({
			directory,
			preset: 'library',
			dryRun: true,
			packageManager: 'pnpm',
		})
		const without = await runSetup({ directory, preset: 'library', dryRun: true })
		const a = JSON.parse(withFlag.stdout)
		const b = JSON.parse(without.stdout)
		expect(a.config).not.toHaveProperty('packageManager')
		expect(a).toEqual(b)
	})

	it('lets pnpm override a config file that says bun', async () => {
		const dir = newTmpDir()
		const configPath = join(dir, 'project.json')
		await fs.writeJson(configPath, {
			...buildPresetConfig('library', 'demo'),
			packageManager: 'bun',
		})
		const { stdout } = await runSetup({
			directory: dir,
			config: configPath,
			dryRun: true,
			packageManager: 'pnpm',
		})
		expect(JSON.parse(stdout).config).not.toHaveProperty('packageManager')
	})

	it('reads bun from a --config file', async () => {
		const dir = newTmpDir()
		const configPath = join(dir, 'project.json')
		await fs.writeJson(configPath, {
			...buildPresetConfig('library', 'demo'),
			packageManager: 'bun',
		})
		const { stdout } = await runSetup({ directory: dir, config: configPath, dryRun: true })
		expect(JSON.parse(stdout).config.packageManager).toBe('bun')
	})

	it('rejects an unknown manager and writes nothing', async () => {
		const dir = newTmpDir()
		const { exitCode, stderr, stdout } = await runSetup({
			directory: dir,
			preset: 'library',
			dryRun: true,
			packageManager: 'yarn',
		})
		expect(exitCode).toBe(1)
		expect(stderr).toContain('Unknown package manager: yarn')
		expect(stdout).toBe('')
		expect(await fs.readdir(dir)).toEqual([])
	})

	it('refuses bun with Vite+, even in a dry run', async () => {
		const { exitCode, stderr, stdout } = await runSetup({
			directory: newTmpDir(),
			preset: 'vite-plus',
			dryRun: true,
			packageManager: 'bun',
		})
		expect(exitCode).toBe(1)
		expect(stderr).toContain('vitePlus')
		expect(stdout).toBe('')
	})

	it.each(['turborepo', 'nx'])('refuses bun with %s', async (key) => {
		const dir = newTmpDir()
		const configPath = join(dir, 'project.json')
		await fs.writeJson(configPath, { ...buildPresetConfig('library', 'demo'), [key]: true })
		const { exitCode, stderr } = await runSetup({
			directory: dir,
			config: configPath,
			dryRun: true,
			packageManager: 'bun',
		})
		expect(exitCode).toBe(1)
		expect(stderr).toContain(key)
	})

	it('refuses bun in a repo that already has a .gitlab-ci.yml', async () => {
		const dir = newTmpDir()
		await fs.outputFile(join(dir, '.gitlab-ci.yml'), 'stages: []\n')
		const { exitCode, stderr } = await runSetup({
			directory: dir,
			preset: 'library',
			dryRun: true,
			packageManager: 'bun',
		})
		expect(exitCode).toBe(1)
		expect(stderr).toContain('GitLab CI')
	})

	it('still allows pnpm beside a .gitlab-ci.yml', async () => {
		const dir = newTmpDir()
		await fs.outputFile(join(dir, '.gitlab-ci.yml'), 'stages: []\n')
		const { exitCode } = await runSetup({
			directory: dir,
			preset: 'library',
			dryRun: true,
			packageManager: 'pnpm',
		})
		expect(exitCode).toBeUndefined()
	})

	it('refuses bun on a native toolchain', async () => {
		const { exitCode, stderr } = await runSetup({
			directory: newTmpDir(),
			preset: 'python-library',
			dryRun: true,
			packageManager: 'bun',
		})
		expect(exitCode).toBe(1)
		expect(stderr).toContain('JavaScript/TypeScript')
	})

	// No generator reads the setting yet; a real run would write pnpm files next to
	// a recorded `bun`. Step 2 of #1179 removes this refusal.
	it('writes nothing for bun until the Bun scaffold exists', async () => {
		const dir = newTmpDir()
		const { exitCode, stderr } = await runSetup({
			directory: dir,
			preset: 'library',
			yes: true,
			packageManager: 'bun',
		})
		expect(exitCode).toBe(1)
		expect(stderr).toContain('--dry-run')
		expect(await fs.readdir(dir)).toEqual([])
	})
})

describe('setup wizard: package manager', () => {
	type Question = {
		name: string
		default?: unknown
		choices?: Array<{ value: string }>
		when?: (answers: Record<string, unknown>) => boolean
	}

	const JS_ANSWERS = {
		projectName: 'demo',
		projectType: 'library',
		useTypeScript: true,
		tsConfig: 'base',
		lintingTool: 'biome',
		testingFramework: 'vitest',
		gitHooks: false,
		commitLint: false,
		releaseTool: 'none',
		securityAutomation: false,
		aiSetup: false,
		badges: false,
		bundler: 'none',
	}

	let stdinTTY: PropertyDescriptor | undefined
	let stdoutTTY: PropertyDescriptor | undefined
	beforeEach(() => {
		vi.restoreAllMocks()
		stdinTTY = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY')
		stdoutTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY')
		for (const stream of [process.stdin, process.stdout]) {
			Object.defineProperty(stream, 'isTTY', { value: true, configurable: true })
		}
	})
	afterEach(() => {
		if (stdinTTY) Object.defineProperty(process.stdin, 'isTTY', stdinTTY)
		else delete (process.stdin as unknown as { isTTY?: boolean }).isTTY
		if (stdoutTTY) Object.defineProperty(process.stdout, 'isTTY', stdoutTTY)
		else delete (process.stdout as unknown as { isTTY?: boolean }).isTTY
	})

	async function runWizard(
		answers: Record<string, unknown>,
		extra: Partial<Parameters<typeof setupProject>[0]> = {}
	) {
		const spy = vi.spyOn(inquirer, 'prompt')
		spy.mockImplementationOnce((async () => ({ language: 'js' })) as never)
		spy.mockImplementationOnce((async () => answers) as never)
		const { stdout } = await runSetup({ directory: newTmpDir(), dryRun: true, ...extra })
		const [questions] = spy.mock.calls[1] as [Question[]]
		return { questions, config: JSON.parse(stdout.slice(stdout.indexOf('{'))).config }
	}

	it('asks pnpm or bun, defaulting to pnpm', async () => {
		const { questions } = await runWizard(JS_ANSWERS)
		const question = questions.find((q) => q.name === 'packageManager')
		expect(question?.choices?.map((c) => c.value)).toEqual(['pnpm', 'bun'])
		expect(question?.default).toBe('pnpm')
		expect(question?.when?.({})).toBe(true)
	})

	it('writes nothing to the config when pnpm is chosen', async () => {
		const { config } = await runWizard({ ...JS_ANSWERS, packageManager: 'pnpm' })
		expect(config).not.toHaveProperty('packageManager')
	})

	it('writes bun to the config when chosen, and defaults the runtime question to yes', async () => {
		const { questions, config } = await runWizard({ ...JS_ANSWERS, packageManager: 'bun' })
		expect(config.packageManager).toBe('bun')
		const bun = questions.find((q) => q.name === 'bun')
		expect(typeof bun?.default).toBe('function')
		const defaultFor = bun?.default as unknown as (a: Record<string, unknown>) => unknown
		expect(defaultFor({ packageManager: 'bun' })).toBe(true)
		expect(defaultFor({ packageManager: 'pnpm' })).toBe(false)
	})

	it('stands Vite+ and the orchestrator question down for bun', async () => {
		const { questions } = await runWizard({ ...JS_ANSWERS, packageManager: 'bun' })
		const q = (name: string) => questions.find((x) => x.name === name)
		expect(q('vitePlus')?.when?.({ projectType: 'library', packageManager: 'bun' })).toBe(false)
		expect(q('vitePlus')?.when?.({ projectType: 'library', packageManager: 'pnpm' })).toBe(true)
		// hasWorkspace is false in an empty dir, so the question is off either way; bun must not turn it on.
		expect(q('orchestrator')?.when?.({ packageManager: 'bun' })).toBe(false)
	})

	it('skips the question when --package-manager already answered it', async () => {
		const { questions, config } = await runWizard(JS_ANSWERS, { packageManager: 'bun' })
		expect(questions.find((q) => q.name === 'packageManager')?.when?.({})).toBe(false)
		expect(config.packageManager).toBe('bun')
		expect(questions.find((q) => q.name === 'vitePlus')?.when?.({ projectType: 'library' })).toBe(
			false
		)
	})
})
