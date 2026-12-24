import { join } from 'node:path'
import fs from 'fs-extra'
import inquirer from 'inquirer'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setupProject } from '../../../src/cli/commands/setup.js'
import {
	buildPresetConfig,
	computeFileList,
	CONFIG_SCHEMA,
	PRESET_NAMES,
	validateProjectConfig,
} from '../../../src/cli/commands/setup-presets.js'
import { generateConfigs } from '../../../src/cli/generators/index.js'
import { detectPnpmVersion } from '../../../src/cli/generators/misc.js'
import { installDependencies } from '../../../src/cli/utils/install.js'
import { DEFAULT_RULES } from '../../../src/cli/utils/lockfile.js'
import { fetchReferenceLockfile } from '../../../src/cli/utils/reference-rules.js'
import { useTmpDir } from '../../helpers/tmp-dir.js'

// `setup --from` is the only thing in this file that would reach the network.
// The fetch itself is covered in tests/cli/utils/reference-rules.test.ts; what
// matters here is that a reference config lands on the wizard's defaults.
vi.mock('../../../src/cli/utils/reference-rules.js', () => ({
	fetchReferenceLockfile: vi.fn(),
}))

// #825: setup's pnpm check and install are the only parts that shell out to
// pnpm. Both default to the real thing; a test swaps in a failure.
vi.mock('../../../src/cli/generators/misc.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../../src/cli/generators/misc.js')>()
	return { ...actual, detectPnpmVersion: vi.fn(actual.detectPnpmVersion) }
})
vi.mock('../../../src/cli/utils/install.js', () => ({ installDependencies: vi.fn() }))

const newTmpDir = useTmpDir()

const AI_FILES = [
	'AGENTS.md',
	'CLAUDE.md',
	'.claude',
	'.cursor',
	join('.github', 'copilot-instructions.md'),
	'.mcp.json.example',
]

/** Pretend both ends of the pipe are a terminal; returns the undo. */
function fakeTTY(): () => void {
	const saved = [process.stdin, process.stdout].map(
		(stream) => [stream, Object.getOwnPropertyDescriptor(stream, 'isTTY')] as const
	)
	for (const [stream] of saved) {
		Object.defineProperty(stream, 'isTTY', { value: true, configurable: true })
	}
	return () => {
		for (const [stream, descriptor] of saved) {
			if (descriptor) Object.defineProperty(stream, 'isTTY', descriptor)
			else delete (stream as unknown as { isTTY?: boolean }).isTTY
		}
	}
}

// #382: computeFileList is a promise about what generateConfigs writes — the
// budget has to actually land, or the `size-limit` script has nothing to run.
describe('generateConfigs size-limit budget', () => {
	it('writes the budget for a library and nothing for an app', async () => {
		const libDir = newTmpDir()
		await generateConfigs(
			{ ...buildPresetConfig('library', 'demo'), aiSetup: false, securityAutomation: false },
			libDir
		)
		expect(await fs.pathExists(join(libDir, '.size-limit.json'))).toBe(true)

		const appDir = newTmpDir()
		await generateConfigs(
			{ ...buildPresetConfig('react-app', 'demo'), aiSetup: false, securityAutomation: false },
			appDir
		)
		expect(await fs.pathExists(join(appDir, '.size-limit.json'))).toBe(false)
	})
})

// #821: a fresh scaffold needs an entry and a test to pass its own build and
// verify, but a repo that already has source must not get them mixed in.
describe('generateConfigs starter files', () => {
	const gen = (preset: Parameters<typeof buildPresetConfig>[0], dir: string) =>
		generateConfigs(
			{ ...buildPresetConfig(preset, 'demo'), aiSetup: false, securityAutomation: false },
			dir
		)

	it('writes an entry and a test into an empty directory', async () => {
		const dir = newTmpDir()
		await gen('library', dir)
		expect(await fs.pathExists(join(dir, 'src/index.ts'))).toBe(true)
		expect(await fs.pathExists(join(dir, 'src/index.test.ts'))).toBe(true)

		const react = newTmpDir()
		await gen('react-app', react)
		expect(await fs.pathExists(join(react, 'index.html'))).toBe(true)
		const pkg = await fs.readJson(join(react, 'package.json'))
		expect(pkg.dependencies.react).toBeDefined()
		// No release tool, so not published — doctor's semantic-release check agrees.
		expect(pkg.private).toBe(true)
		expect((await fs.readJson(join(dir, 'package.json'))).private).toBeUndefined()
	})

	it('writes nothing when src/ already exists', async () => {
		const dir = newTmpDir()
		await fs.outputFile(join(dir, 'src/lib.ts'), 'export {}\n')
		await gen('library', dir)
		expect(await fs.pathExists(join(dir, 'src/index.ts'))).toBe(false)
		expect(await fs.pathExists(join(dir, 'src/index.test.ts'))).toBe(false)
	})
})

// #573: under `--preset` the config's projectName is only the directory
// basename, so a repo whose package.json is already scoped used to get no
// minimumReleaseAgeExclude — leaving doctor at exit 1 on a tree setup just wrote.
describe('generateConfigs release-age exemption', () => {
	it('derives the scope from an existing package.json name, not the directory', async () => {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, 'package.json'), { name: '@acme/widget' })
		await generateConfigs(
			{ ...buildPresetConfig('library', 'widget'), aiSetup: false, securityAutomation: false },
			dir
		)
		const yaml = await fs.readFile(join(dir, 'pnpm-workspace.yaml'), 'utf-8')
		expect(yaml).toContain("- '@acme/*'")
	})

	it('writes no exemption for an unscoped package', async () => {
		const dir = newTmpDir()
		await generateConfigs(
			{ ...buildPresetConfig('library', 'widget'), aiSetup: false, securityAutomation: false },
			dir
		)
		const yaml = await fs.readFile(join(dir, 'pnpm-workspace.yaml'), 'utf-8')
		expect(yaml).not.toContain('minimumReleaseAgeExclude')
	})
})

describe('setup-presets', () => {
	it('builds a valid config for every preset', () => {
		for (const name of PRESET_NAMES) {
			const config = buildPresetConfig(name, 'demo')
			const { valid, errors } = validateProjectConfig(config)
			expect(valid, `${name}: ${errors.join('; ')}`).toBe(true)
		}
	})

	it('library preset enables semantic release and tsup', () => {
		const config = buildPresetConfig('library', 'demo')
		expect(config.semanticRelease).toBe(true)
		expect(config.bundler).toBe('tsup')
	})

	it('react-app preset uses vite + browser environment', () => {
		const config = buildPresetConfig('react-app', 'demo')
		expect(config.bundler).toBe('vite')
		expect(config.testing.environment).toBe('browser')
		// Not 'react': that preset is library-shaped, so `import.meta.env` wouldn't
		// compile and the tests would go unchecked (#592).
		expect(config.typescript.config).toBe('vite-app')
	})

	it('the vite-app tsconfig preset types vite/client and checks the tests', async () => {
		// Read as text, not JSON: the shipped presets are JSONC.
		const preset = await fs.readFile(
			join(process.cwd(), 'tooling/typescript/tsconfig.vite-app.json'),
			'utf8'
		)
		expect(preset).toContain('"vite/client"')
		expect(preset).toContain('"tests"')
		expect(preset).not.toContain('*.test.ts')
	})

	it('nextjs-app preset uses eslint + no bundler', () => {
		const config = buildPresetConfig('nextjs-app', 'demo')
		expect(config.linting.tool).toBe('eslint')
		expect(config.linting.eslintConfig).toBe('nextjs')
		expect(config.bundler).toBe('none')
	})

	it('enables aiSetup by default and lists AI files when on', () => {
		const config = buildPresetConfig('library', 'demo')
		expect(config.aiSetup).toBe(true)
		const files = computeFileList(config)
		expect(files).toContain('AGENTS.md')
		expect(files).toContain('CLAUDE.md')
		expect(files).toContain('.mcp.json.example')
	})

	it('omits AI files from the list when aiSetup is off', () => {
		const config = { ...buildPresetConfig('library', 'demo'), aiSetup: false }
		const files = computeFileList(config)
		expect(files).not.toContain('AGENTS.md')
		expect(files).not.toContain('.mcp.json.example')
	})

	it('swift-library preset records the language and picks no JS tools (#288)', () => {
		const config = buildPresetConfig('swift-library', 'demo')
		expect(config.language).toBe('swift')
		expect(config.projectType).toBe('library')
		expect(config.typescript.enabled).toBe(false)
		expect(config.bundler).toBe('none')
		// commitlint is an npm package, and every badge URL is derived from a
		// package.json this repo doesn't have. Git hooks are not — the Swift path
		// commits `.githooks/` and uses `core.hooksPath` (#309) — and
		// `semanticRelease` is the release-automation flag, which on Swift means a
		// tag-triggered workflow rather than an npm publish (#310).
		expect(config.gitHooks).toBe(true)
		expect(config.commitLint).toBe(false)
		expect(config.semanticRelease).toBe(true)
		expect(config.badges).toBe(false)
		// Security automation and the AI agent files are language-agnostic.
		expect(config.securityAutomation).toBe(true)
		expect(config.aiSetup).toBe(true)
	})
})

// #1010: a repo with no language stack can still declare rules.
describe('setup --preset none', () => {
	it('records language none and lists only the lockfile', () => {
		const config = buildPresetConfig('none', 'demo')
		expect(config.language).toBe('none')
		expect(validateProjectConfig(config).valid).toBe(true)
		expect(computeFileList(config)).toEqual(['.repo-tooling.json'])
	})

	it('writes the lockfile alone: no package.json, no install', async () => {
		const dir = newTmpDir()
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await setupProject({ directory: dir, preset: 'none' })
		} finally {
			logSpy.mockRestore()
		}
		expect(await fs.readdir(dir)).toEqual(['.repo-tooling.json'])
		const lock = await fs.readJson(join(dir, '.repo-tooling.json'))
		expect(lock.record.config.language).toBe('none')
		expect(installDependencies).not.toHaveBeenCalled()
	})
})

describe('validateProjectConfig', () => {
	it('rejects unknown fields', () => {
		const result = validateProjectConfig({
			...buildPresetConfig('library', 'demo'),
			somethingExtra: true,
		})
		expect(result.valid).toBe(false)
		expect(result.errors).toContain('Unknown field: somethingExtra')
	})

	it('rejects missing required fields', () => {
		const config = buildPresetConfig('library', 'demo') as Record<string, unknown>
		delete config.gitHooks
		const result = validateProjectConfig(config)
		expect(result.valid).toBe(false)
		expect(result.errors).toContain('Missing required field: gitHooks')
	})

	it('rejects non-objects', () => {
		expect(validateProjectConfig('hi').valid).toBe(false)
		expect(validateProjectConfig(null).valid).toBe(false)
		expect(validateProjectConfig([]).valid).toBe(false)
	})

	it('accepts a valid preset-built config', () => {
		const config = buildPresetConfig('node-api', 'demo')
		expect(validateProjectConfig(config).valid).toBe(true)
	})
})

describe('computeFileList', () => {
	it('includes baseline + bundler + security for a library', () => {
		const files = computeFileList(buildPresetConfig('library', 'demo'))
		expect(files).toContain('package.json')
		expect(files).toContain('.editorconfig')
		expect(files).toContain('tsup.config.ts')
		expect(files).toContain('release.config.mjs')
		expect(files).toContain('.github/dependabot.yml')
	})

	// #382: the `size-limit` script getScripts() emits needs a budget to run on.
	it('lists the size-limit budget for libraries only', () => {
		expect(computeFileList(buildPresetConfig('library', 'demo'))).toContain('.size-limit.json')
		expect(computeFileList(buildPresetConfig('react-app', 'demo'))).not.toContain(
			'.size-limit.json'
		)
	})

	it('omits release.config.mjs for non-library presets', () => {
		const files = computeFileList(buildPresetConfig('node-api', 'demo'))
		expect(files).not.toContain('release.config.mjs')
	})

	it('includes vite config for react-app', () => {
		const files = computeFileList(buildPresetConfig('react-app', 'demo'))
		expect(files).toContain('vite.config.ts')
		expect(files).not.toContain('tsup.config.ts')
	})

	it('lists Swift files and no JS toolchain for swift-library (#288)', () => {
		const files = computeFileList(buildPresetConfig('swift-library', 'my-swift-lib'))
		expect(files).toContain('Package.swift')
		expect(files).toContain('Sources/MySwiftLib/MySwiftLib.swift')
		expect(files).toContain('.swiftlint.yml')
		expect(files).toContain('.github/workflows/ci.yml')
		// The root package.json exists only to carry the version (#1032).
		expect(files).toContain('package.json')
		expect(files).toContain('.changeset/config.json')
		expect(files).not.toContain('tsconfig.json')
	})

	it('lists bunfig.toml when targeting Bun (#225)', () => {
		expect(computeFileList({ ...buildPresetConfig('library', 'demo'), bun: true })).toContain(
			'bunfig.toml'
		)
		// Off by default — no bunfig unless opted in.
		expect(computeFileList(buildPresetConfig('library', 'demo'))).not.toContain('bunfig.toml')
	})
})

describe('setup --config-schema', () => {
	it('prints the JSON Schema to stdout and exits', async () => {
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await setupProject({ directory: '.', configSchema: true })
			const printed = JSON.parse(logSpy.mock.calls.at(-1)?.[0] as string)
			expect(printed.title).toBe('ProjectConfig')
			expect(printed.$schema).toMatch(/json-schema/)
			expect(printed).toEqual(CONFIG_SCHEMA)
		} finally {
			logSpy.mockRestore()
		}
	})
})

describe('setup --dry-run', () => {
	it('with --preset prints the resolved config and file list, writes nothing', async () => {
		const dir = newTmpDir()
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await setupProject({
				directory: dir,
				preset: 'library',
				dryRun: true,
				skipInstall: true,
			})
			const payload = JSON.parse(logSpy.mock.calls.at(-1)?.[0] as string)
			expect(payload.directory).toBe(dir)
			expect(payload.config.projectType).toBe('library')
			expect(payload.files).toContain('tsup.config.ts')
		} finally {
			logSpy.mockRestore()
		}
		// Nothing should be written.
		const entries = await fs.readdir(dir)
		expect(entries).toEqual([])
	})

	it('with --config reads the file and prints it', async () => {
		const dir = newTmpDir()
		const config = buildPresetConfig('node-api', 'my-api')
		const configPath = join(dir, 'project.json')
		await fs.writeJson(configPath, config)
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await setupProject({
				directory: dir,
				config: configPath,
				dryRun: true,
				skipInstall: true,
			})
			const payload = JSON.parse(logSpy.mock.calls.at(-1)?.[0] as string)
			expect(payload.config.projectType).toBe('node-api')
		} finally {
			logSpy.mockRestore()
		}
	})

	// #1115: ensureDir ran before the dry-run return, so a preview left a directory behind.
	it('does not create a target directory that does not exist yet', async () => {
		const target = join(newTmpDir(), 'not-there-yet')
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await setupProject({ directory: target, preset: 'library', dryRun: true, skipInstall: true })
		} finally {
			logSpy.mockRestore()
		}
		expect(await fs.pathExists(target)).toBe(false)
	})
})

describe('setup python package names (#1115)', () => {
	afterEach(() => {
		process.exitCode = undefined
	})

	it.each(['class', 'logging', 'pytest'])('refuses ./%s and writes nothing', async (name) => {
		const target = join(newTmpDir(), name)
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await setupProject({ directory: target, preset: 'python-cli', skipInstall: true })
			expect(process.exitCode).toBe(1)
			expect(errSpy.mock.calls.flat().join('\n')).toContain(`"${name}"`)
		} finally {
			errSpy.mockRestore()
			logSpy.mockRestore()
		}
		expect(await fs.pathExists(target)).toBe(false)
	})

	it('refuses in a dry run too, without printing a file list', async () => {
		const target = join(newTmpDir(), 'logging')
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await setupProject({
				directory: target,
				preset: 'python-library',
				dryRun: true,
				skipInstall: true,
			})
			expect(process.exitCode).toBe(1)
			expect(logSpy).not.toHaveBeenCalled()
		} finally {
			errSpy.mockRestore()
			logSpy.mockRestore()
		}
		expect(await fs.pathExists(target)).toBe(false)
	})

	it('still previews a safe name', async () => {
		const target = join(newTmpDir(), 'my-py-lib')
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await setupProject({
				directory: target,
				preset: 'python-library',
				dryRun: true,
				skipInstall: true,
			})
			expect(process.exitCode).toBeUndefined()
			const payload = JSON.parse(logSpy.mock.calls.at(-1)?.[0] as string)
			expect(payload.config.language).toBe('python')
		} finally {
			logSpy.mockRestore()
		}
	})
})

describe('setup --preset', () => {
	it('scaffolds a library project without prompts', async () => {
		const dir = newTmpDir()
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await setupProject({
				directory: dir,
				preset: 'library',
				skipInstall: true,
			})
		} finally {
			logSpy.mockRestore()
		}
		expect(await fs.pathExists(join(dir, 'package.json'))).toBe(true)
		expect(await fs.pathExists(join(dir, 'tsup.config.ts'))).toBe(true)
		expect(await fs.pathExists(join(dir, '.editorconfig'))).toBe(true)
		expect(await fs.pathExists(join(dir, '.github', 'dependabot.yml'))).toBe(true)
	})

	it('scaffolds a Swift package and records the language in the lockfile (#288)', async () => {
		const dir = newTmpDir()
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await setupProject({ directory: dir, preset: 'swift-library', skipInstall: true })
		} finally {
			logSpy.mockRestore()
		}
		expect(await fs.pathExists(join(dir, 'Package.swift'))).toBe(true)
		expect(await fs.pathExists(join(dir, '.swiftlint.yml'))).toBe(true)
		expect(await fs.pathExists(join(dir, '.github', 'workflows', 'ci.yml'))).toBe(true)
		// Only the private version carrier (#1032), never a JS toolchain.
		const pkg = await fs.readJson(join(dir, 'package.json'))
		expect(pkg.private).toBe(true)
		expect(pkg.main).toBeUndefined()
		expect(await fs.pathExists(join(dir, 'tsconfig.json'))).toBe(false)

		const lock = await fs.readJson(join(dir, '.repo-tooling.json'))
		expect(lock.record.config.language).toBe('swift')
	})

	it('rejects unknown preset names', async () => {
		const dir = newTmpDir()
		const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
			throw new Error('exit')
		}) as never)
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
		try {
			await expect(
				setupProject({
					directory: dir,
					preset: 'not-a-preset',
					skipInstall: true,
				})
			).rejects.toThrow('exit')
		} finally {
			exitSpy.mockRestore()
			errSpy.mockRestore()
		}
	})
})

// #461: BASE hardcoded git hooks, commitlint, security automation, badges and
// the AI agent files, and every preset only ever added to it — so no preset
// could produce a small repo. `minimal` is built without spreading BASE.
describe('setup --preset minimal', () => {
	it('turns off every opinionated extra', () => {
		const config = buildPresetConfig('minimal', 'demo')
		expect(config.gitHooks).toBe(false)
		expect(config.commitLint).toBe(false)
		expect(config.semanticRelease).toBe(false)
		expect(config.securityAutomation).toBe(false)
		expect(config.badges).toBe(false)
		expect(config.aiSetup).toBe(false)
		expect(config.bundler).toBe('none')
		expect(validateProjectConfig(config).valid).toBe(true)
	})

	it('lists tsconfig + biome + vitest and nothing else', () => {
		const files = computeFileList(buildPresetConfig('minimal', 'demo'))
		expect(files).toContain('tsconfig.json')
		expect(files).toContain('biome.json')
		expect(files).toContain('vitest.config.ts')
		for (const unwanted of [
			'.husky/pre-commit',
			'.husky/commit-msg',
			'commitlint.config.mjs',
			'release.config.mjs',
			'.github/dependabot.yml',
			'.github/workflows/codeql.yml',
			'AGENTS.md',
			'CLAUDE.md',
			'tsup.config.ts',
			'.size-limit.json',
		]) {
			expect(files, unwanted).not.toContain(unwanted)
		}
	})

	it('scaffolds only those files', async () => {
		const dir = newTmpDir()
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await setupProject({ directory: dir, preset: 'minimal', skipInstall: true })
		} finally {
			logSpy.mockRestore()
		}
		expect(await fs.pathExists(join(dir, 'tsconfig.json'))).toBe(true)
		expect(await fs.pathExists(join(dir, 'biome.json'))).toBe(true)
		expect(await fs.pathExists(join(dir, 'vitest.config.ts'))).toBe(true)
		// A scaffold with no .gitignore commits node_modules on the first push.
		expect(await fs.pathExists(join(dir, '.gitignore'))).toBe(true)
		expect(await fs.pathExists(join(dir, '.husky'))).toBe(false)
		expect(await fs.pathExists(join(dir, 'AGENTS.md'))).toBe(false)
		expect(await fs.pathExists(join(dir, '.github', 'dependabot.yml'))).toBe(false)

		// The library shape would add publint/attw/size-limit scripts plus a
		// dist/-rooted exports map that `bundler: 'none'` never builds.
		const pkg = await fs.readJson(join(dir, 'package.json'))
		expect(Object.keys(pkg.scripts)).not.toContain('publint')
		expect(Object.keys(pkg.scripts)).not.toContain('attw')
		expect(Object.keys(pkg.scripts)).not.toContain('size')
		expect(Object.keys(pkg.scripts)).not.toContain('release')
		expect(Object.keys(pkg.scripts)).not.toContain('prepare')
		expect(pkg.exports).toBeUndefined()
		for (const dep of [
			'husky',
			'lint-staged',
			'@commitlint/cli',
			'semantic-release',
			'size-limit',
			'@arethetypeswrong/cli',
		]) {
			expect(Object.keys(pkg.devDependencies ?? {}), dep).not.toContain(dep)
		}
	})
})

// #461: in a terminal a preset now shows its file list and lets the user
// deselect. Non-TTY is CI — the case --preset was added for — and must keep the
// exact one-shot behaviour.
describe('setup --preset review prompt', () => {
	beforeEach(() => {
		vi.restoreAllMocks()
	})

	it('does not prompt when stdin/stdout are not a terminal', async () => {
		const dir = newTmpDir()
		const spy = vi.spyOn(inquirer, 'prompt')
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await setupProject({ directory: dir, preset: 'library', skipInstall: true })
		} finally {
			logSpy.mockRestore()
		}
		expect(spy).not.toHaveBeenCalled()
		// The one-shot scaffold is unchanged: everything BASE turns on still lands.
		expect(await fs.pathExists(join(dir, '.husky', 'pre-commit'))).toBe(true)
		expect(await fs.pathExists(join(dir, 'AGENTS.md'))).toBe(true)
		expect(await fs.pathExists(join(dir, '.github', 'dependabot.yml'))).toBe(true)
	})

	it('offers a checkbox of the preset extras, all pre-checked', async () => {
		const dir = newTmpDir()
		const restoreTTY = fakeTTY()
		const spy = vi
			.spyOn(inquirer, 'prompt')
			.mockImplementation((async () => ({ features: [] })) as never)
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await setupProject({ directory: dir, preset: 'library', skipInstall: true })
		} finally {
			logSpy.mockRestore()
			restoreTTY()
		}

		expect(spy).toHaveBeenCalledTimes(1)
		const [questions] = spy.mock.calls[0] as [Array<Record<string, unknown>>]
		expect(questions).toHaveLength(1)
		const question = questions[0]
		// inquirer v14 has no `list`; a multi-select is `checkbox` (#463).
		expect(Object.keys(inquirer.createPromptModule().prompts)).toContain(question.type)
		expect(question.type).toBe('checkbox')
		const choices = question.choices as Array<{ value: string; checked: boolean }>
		expect(choices.map((c) => c.value)).toEqual([
			'gitHooks',
			'commitLint',
			'semanticRelease',
			'securityAutomation',
			'badges',
			'aiSetup',
		])
		expect(choices.every((c) => c.checked)).toBe(true)
	})

	it('writes nothing for the features the user unchecks', async () => {
		const dir = newTmpDir()
		const restoreTTY = fakeTTY()
		vi.spyOn(inquirer, 'prompt').mockImplementation((async () => ({
			features: ['semanticRelease', 'badges'],
		})) as never)
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await setupProject({ directory: dir, preset: 'library', skipInstall: true })
		} finally {
			logSpy.mockRestore()
			restoreTTY()
		}
		expect(await fs.pathExists(join(dir, '.husky'))).toBe(false)
		expect(await fs.pathExists(join(dir, 'commitlint.config.mjs'))).toBe(false)
		expect(await fs.pathExists(join(dir, 'AGENTS.md'))).toBe(false)
		expect(await fs.pathExists(join(dir, '.github', 'dependabot.yml'))).toBe(false)
		// Kept, so still written.
		expect(await fs.pathExists(join(dir, 'release.config.mjs'))).toBe(true)

		const lock = await fs.readJson(join(dir, '.repo-tooling.json'))
		expect(lock.record.config.gitHooks).toBe(false)
		expect(lock.record.config.aiSetup).toBe(false)
		expect(lock.record.config.semanticRelease).toBe(true)
	})

	it('prints the resolved file list before asking', async () => {
		const dir = newTmpDir()
		const restoreTTY = fakeTTY()
		vi.spyOn(inquirer, 'prompt').mockImplementation((async () => ({ features: [] })) as never)
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		let output = ''
		try {
			await setupProject({ directory: dir, preset: 'library', skipInstall: true })
			output = logSpy.mock.calls.map((c) => String(c[0])).join('\n')
		} finally {
			logSpy.mockRestore()
			restoreTTY()
		}
		for (const file of computeFileList(buildPresetConfig('library', 'demo'))) {
			expect(output, file).toContain(file)
		}
	})

	it('skips the review with --yes even in a terminal', async () => {
		const dir = newTmpDir()
		const restoreTTY = fakeTTY()
		const spy = vi.spyOn(inquirer, 'prompt')
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await setupProject({ directory: dir, preset: 'library', skipInstall: true, yes: true })
		} finally {
			logSpy.mockRestore()
			restoreTTY()
		}
		expect(spy).not.toHaveBeenCalled()
		expect(await fs.pathExists(join(dir, 'AGENTS.md'))).toBe(true)
	})

	it('--no-ai-setup writes none of the AI files and records the opt-out (#830)', async () => {
		const dir = newTmpDir()
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await setupProject({ directory: dir, preset: 'library', skipInstall: true, aiSetup: false })
		} finally {
			logSpy.mockRestore()
		}
		for (const file of AI_FILES) expect(await fs.pathExists(join(dir, file)), file).toBe(false)
		expect(await fs.pathExists(join(dir, '.husky', 'pre-commit'))).toBe(true)
		const lock = await fs.readJson(join(dir, '.repo-tooling.json'))
		expect(lock.record.config.aiSetup).toBe(false)
	})

	it('--no-ai-setup drops the AI row from the review checkbox', async () => {
		const dir = newTmpDir()
		const restoreTTY = fakeTTY()
		const spy = vi
			.spyOn(inquirer, 'prompt')
			.mockImplementation((async () => ({ features: [] })) as never)
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await setupProject({ directory: dir, preset: 'library', skipInstall: true, aiSetup: false })
		} finally {
			logSpy.mockRestore()
			restoreTTY()
		}
		const [questions] = spy.mock.calls[0] as [Array<{ choices: Array<{ value: string }> }>]
		expect(questions[0].choices.map((c) => c.value)).not.toContain('aiSetup')
	})

	it('skips the review with --dry-run even in a terminal', async () => {
		const dir = newTmpDir()
		const restoreTTY = fakeTTY()
		const spy = vi.spyOn(inquirer, 'prompt')
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await setupProject({ directory: dir, preset: 'library', skipInstall: true, dryRun: true })
		} finally {
			logSpy.mockRestore()
			restoreTTY()
		}
		expect(spy).not.toHaveBeenCalled()
		expect(await fs.readdir(dir)).toEqual([])
	})
})

describe('setup --config', () => {
	it('reads a JSON ProjectConfig and uses it instead of prompts', async () => {
		const dir = newTmpDir()
		const config = buildPresetConfig('node-api', 'my-api')
		const configPath = join(dir, 'project.json')
		await fs.writeJson(configPath, config)
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await setupProject({
				directory: dir,
				config: configPath,
				skipInstall: true,
			})
		} finally {
			logSpy.mockRestore()
		}
		expect(await fs.pathExists(join(dir, 'package.json'))).toBe(true)
		expect(await fs.pathExists(join(dir, 'build.mjs'))).toBe(true)
	})

	it('accepts a .repo-tooling.json lockfile and unwraps its config (#271)', async () => {
		const dir = newTmpDir()
		const config = buildPresetConfig('node-api', 'my-api')
		// A lockfile wraps the config alongside version/writtenBy/etc — those extra
		// keys would fail validation if not unwrapped.
		const lockfile = {
			$schema: 'https://docs.torcato.dev/repo-tooling/schemas/lockfile.json',
			version: 2,
			config,
			writtenBy: '@rtorcato/repo-tooling@0.0.0',
			writtenAt: '2026-01-01T00:00:00.000Z',
		}
		const configPath = join(dir, '.repo-tooling.json')
		await fs.writeJson(configPath, lockfile)
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await setupProject({ directory: dir, config: configPath, dryRun: true, skipInstall: true })
			const payload = JSON.parse(logSpy.mock.calls.at(-1)?.[0] as string)
			expect(payload.config.projectType).toBe('node-api')
			expect(payload.config.version).toBeUndefined()
		} finally {
			logSpy.mockRestore()
		}
	})

	it('rejects configs with unknown fields', async () => {
		const dir = newTmpDir()
		const configPath = join(dir, 'project.json')
		await fs.writeJson(configPath, {
			...buildPresetConfig('library', 'demo'),
			somethingExtra: true,
		})
		const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
			throw new Error('exit')
		}) as never)
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
		try {
			await expect(
				setupProject({
					directory: dir,
					config: configPath,
					skipInstall: true,
				})
			).rejects.toThrow('exit')
		} finally {
			exitSpy.mockRestore()
			errSpy.mockRestore()
		}
	})
})

// The interactive path (#284). `prompt` is called once for the language, then
// once for the JS question list — queue an answer per call.
// #1214: setup writes only `.` to `exports`, so it never creates the check app.
// A `treeshake` script with no package to filter exits 0 having checked nothing.
describe('setup with treeshakeCheck', () => {
	const config = {
		...buildPresetConfig('library', 'demo'),
		treeshakeCheck: true,
		aiSetup: false,
		securityAutomation: false,
	}

	async function runSetup(dir: string) {
		const configPath = join(dir, 'setup.json')
		await fs.writeJson(configPath, config)
		const log = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await setupProject({ directory: dir, config: configPath, skipInstall: true })
			return log.mock.calls.flat().join('\n')
		} finally {
			log.mockRestore()
		}
	}

	it('adds no treeshake script without a check app, and says so', async () => {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, 'package.json'), {
			name: 'demo',
			exports: { './a': './dist/a.js', './b': './dist/b.js' },
		})

		const output = await runSetup(dir)

		const { scripts } = await fs.readJson(join(dir, 'package.json'))
		expect(scripts.treeshake).toBeUndefined()
		expect(scripts.pretreeshake).toBeUndefined()
		expect(scripts.verify).not.toContain('treeshake')
		expect(await fs.pathExists(join(dir, 'apps'))).toBe(false)
		expect(output).toContain('Tree-shake check not added')
		expect(computeFileList(config)).not.toContain('apps/treeshake-check/check.mjs')
	})

	it('wires the script for a check app that is already there', async () => {
		const dir = newTmpDir()
		await fs.outputFile(join(dir, 'apps', 'treeshake-check', 'check.mjs'), '// stub\n')

		const output = await runSetup(dir)

		const { scripts } = await fs.readJson(join(dir, 'package.json'))
		expect(scripts.treeshake).toBe('pnpm --filter=*treeshake-check run check')
		expect(scripts.verify).toContain('pnpm treeshake')
		expect(output).not.toContain('Tree-shake check not added')
	})
})

describe('setup language prompt', () => {
	function mockPrompt(...answers: Array<Record<string, unknown>>) {
		const spy = vi.spyOn(inquirer, 'prompt')
		for (const answer of answers) {
			spy.mockImplementationOnce((async () => answer) as never)
		}
		return spy
	}

	/** The language question, as it was actually handed to inquirer. */
	function languageQuestion(spy: ReturnType<typeof mockPrompt>): Record<string, unknown> {
		const [questions] = spy.mock.calls[0] as [Array<Record<string, unknown>>]
		return questions[0]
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

	// The wizard refuses to start without a terminal (#825), and vitest has none.
	let undoTTY: () => void
	beforeEach(() => {
		vi.restoreAllMocks()
		undoTTY = fakeTTY()
	})
	afterEach(() => undoTTY())

	// #475: the greeting was still "JS Tooling Setup" months after the rename
	// because nothing pinned it. It is the first thing a user ever sees.
	it('greets with the current product name, not the pre-rename one', async () => {
		const dir = newTmpDir()
		mockPrompt({ language: 'js' }, JS_ANSWERS)
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await setupProject({ directory: dir, skipInstall: true })
			const greeting = logSpy.mock.calls.map((c) => String(c[0])).join('\n')
			expect(greeting).toContain('Welcome to repo-tooling setup!')
			expect(greeting).not.toMatch(/JS Tooling/i)
		} finally {
			logSpy.mockRestore()
		}
	})

	it('defaults to the language detected in the target directory', async () => {
		const dir = newTmpDir()
		await fs.writeFile(join(dir, 'Package.swift'), '// swift-tools-version:6.0\n')
		const spy = mockPrompt({ language: 'swift' }, { projectName: 'demo' })
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await setupProject({ directory: dir, skipInstall: true })
			const question = languageQuestion(spy)
			expect(question.name).toBe('language')
			expect(question.default).toBe('swift')
		} finally {
			logSpy.mockRestore()
		}
	})

	it('falls back to js for a directory with no language marker', async () => {
		const dir = newTmpDir()
		const spy = mockPrompt({ language: 'perl' })
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await setupProject({ directory: dir, skipInstall: true })
			const question = languageQuestion(spy)
			expect(question.default).toBe('js')
		} finally {
			logSpy.mockRestore()
		}
	})

	it('offers every registered language, flagging the ones without a setup preset', async () => {
		const dir = newTmpDir()
		const spy = mockPrompt({ language: 'js' }, JS_ANSWERS)
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await setupProject({ directory: dir, skipInstall: true })
			const question = languageQuestion(spy)
			const choices = question.choices as Array<{ name: string; value: string }>
			expect(choices.map((c) => c.value)).toEqual([
				'js',
				'swift',
				'python',
				'go',
				'rust',
				'perl',
				'kotlin',
			])
			expect(choices.find((c) => c.value === 'kotlin')?.name).toMatch(/no setup preset yet/)
			expect(choices.find((c) => c.value === 'js')?.name).toBe('JavaScript/TypeScript')
			// Swift (#288), Python (#1089) and Go (#1093) scaffold, so they get a bare label like JS.
			expect(choices.find((c) => c.value === 'swift')?.name).toBe('Swift')
			expect(choices.find((c) => c.value === 'python')?.name).toBe('Python')
			expect(choices.find((c) => c.value === 'go')?.name).toBe('Go')
			// Perl (#289) audits and fixes, but doesn't scaffold yet.
			expect(choices.find((c) => c.value === 'perl')?.name).toMatch(/no setup preset yet/)
		} finally {
			logSpy.mockRestore()
		}
	})

	it('writes nothing and points at doctor when the language has no module yet', async () => {
		const dir = newTmpDir()
		mockPrompt({ language: 'perl' })
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await setupProject({ directory: dir, skipInstall: true })
			const output = logSpy.mock.calls.map((c) => String(c[0])).join('\n')
			expect(output).toMatch(/Perl scaffolding isn't available yet/)
			expect(output).toMatch(/doctor/)
		} finally {
			logSpy.mockRestore()
		}
		expect(await fs.readdir(dir)).toEqual([])
	})

	// Swift's only real choice is the package name — SwiftLint, Periphery and
	// `swift test` are the standard, not options (#288).
	it('asks Swift only for a name, then scaffolds the swift-library preset', async () => {
		const dir = newTmpDir()
		const spy = mockPrompt({ language: 'swift' }, { projectName: 'my-swift-lib' })
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await setupProject({ directory: dir, skipInstall: true })
		} finally {
			logSpy.mockRestore()
		}
		expect(spy).toHaveBeenCalledTimes(2)
		const [swiftQuestions] = spy.mock.calls[1] as [Array<Record<string, unknown>>]
		expect(swiftQuestions.map((q) => q.name)).toEqual(['projectName'])

		expect(await fs.pathExists(join(dir, 'Sources/MySwiftLib/MySwiftLib.swift'))).toBe(true)
		const lock = await fs.readJson(join(dir, '.repo-tooling.json'))
		expect(lock.record.config.language).toBe('swift')
	})

	// Python's one real choice, besides the name, is library versus CLI (#1089).
	it('asks Python for a name and a kind, then scaffolds that preset', async () => {
		const dir = newTmpDir()
		const spy = mockPrompt({ language: 'python' }, { projectName: 'my-tool', kind: 'python-cli' })
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await setupProject({ directory: dir, skipInstall: true })
		} finally {
			logSpy.mockRestore()
		}
		const [questions] = spy.mock.calls[1] as [Array<Record<string, unknown>>]
		expect(questions.map((q) => q.name)).toEqual(['projectName', 'kind'])
		expect(await fs.pathExists(join(dir, 'src/my_tool/cli.py'))).toBe(true)
		expect(await fs.pathExists(join(dir, 'package.json'))).toBe(false)
		const lock = await fs.readJson(join(dir, '.repo-tooling.json'))
		expect(lock.record.config).toMatchObject({ language: 'python', projectType: 'cli' })
	})

	it('scaffolds --preset python-library without pnpm or a package.json', async () => {
		const dir = newTmpDir()
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await setupProject({ directory: dir, preset: 'python-library', skipInstall: true, yes: true })
		} finally {
			logSpy.mockRestore()
		}
		expect(await fs.pathExists(join(dir, 'pyproject.toml'))).toBe(true)
		expect(await fs.pathExists(join(dir, 'package.json'))).toBe(false)
		expect(await fs.pathExists(join(dir, 'uv.lock'))).toBe(false)
	})

	// Go has one shape (#1093), so the wizard asks only for the name.
	it('asks Go only for a name, then scaffolds go-library', async () => {
		const dir = newTmpDir()
		const spy = mockPrompt({ language: 'go' }, { projectName: 'github.com/acme/widget' })
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await setupProject({ directory: dir, skipInstall: true })
		} finally {
			logSpy.mockRestore()
		}
		const [questions] = spy.mock.calls[1] as [Array<Record<string, unknown>>]
		expect(questions.map((q) => q.name)).toEqual(['projectName'])
		expect(await fs.readFile(join(dir, 'go.mod'), 'utf-8')).toContain(
			'module github.com/acme/widget'
		)
		expect(await fs.pathExists(join(dir, 'widget_test.go'))).toBe(true)
		const lock = await fs.readJson(join(dir, '.repo-tooling.json'))
		expect(lock.record.config).toMatchObject({ language: 'go', projectType: 'library' })
	})

	it('scaffolds --preset go-library without pnpm or a package.json', async () => {
		const dir = newTmpDir()
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await setupProject({ directory: dir, preset: 'go-library', yes: true })
		} finally {
			logSpy.mockRestore()
		}
		expect(await fs.pathExists(join(dir, 'go.mod'))).toBe(true)
		expect(await fs.pathExists(join(dir, '.golangci.yml'))).toBe(true)
		expect(await fs.pathExists(join(dir, 'package.json'))).toBe(false)
	})

	// Rust too (#1095).
	it('asks Rust only for a name, then scaffolds rust-library', async () => {
		const dir = newTmpDir()
		const spy = mockPrompt({ language: 'rust' }, { projectName: 'widget' })
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await setupProject({ directory: dir, skipInstall: true })
		} finally {
			logSpy.mockRestore()
		}
		const [questions] = spy.mock.calls[1] as [Array<Record<string, unknown>>]
		expect(questions.map((q) => q.name)).toEqual(['projectName'])
		expect(await fs.readFile(join(dir, 'Cargo.toml'), 'utf-8')).toContain('name = "widget"')
		expect(await fs.pathExists(join(dir, 'package.json'))).toBe(false)
		const lock = await fs.readJson(join(dir, '.repo-tooling.json'))
		expect(lock.record.config).toMatchObject({ language: 'rust', projectType: 'library' })
	})

	it('records the chosen language in the lockfile instead of a hardcoded js', async () => {
		const dir = newTmpDir()
		mockPrompt({ language: 'js' }, JS_ANSWERS)
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await setupProject({ directory: dir, skipInstall: true })
		} finally {
			logSpy.mockRestore()
		}
		const lock = await fs.readJson(join(dir, '.repo-tooling.json'))
		expect(lock.record.config.language).toBe('js')
	})

	// #563: rules are per-repo, so sharing a guideline means pointing at another
	// repo. `--from` seeds the wizard from one — seeded, never skipped, so nothing
	// is written that the user did not see and confirm.
	it('--no-ai-setup pre-answers the AI question with no (#830)', async () => {
		const dir = newTmpDir()
		const spy = mockPrompt({ language: 'js' }, { ...JS_ANSWERS, aiSetup: true })
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await setupProject({ directory: dir, skipInstall: true, aiSetup: false })
		} finally {
			logSpy.mockRestore()
		}
		const [questions] = spy.mock.calls[1] as [Array<{ name: string; when?: () => boolean }>]
		expect(questions.find((q) => q.name === 'aiSetup')?.when?.()).toBe(false)
		for (const file of AI_FILES) expect(await fs.pathExists(join(dir, file)), file).toBe(false)
	})

	it('seeds the wizard defaults from a reference repo without copying its record', async () => {
		const dir = newTmpDir()
		vi.mocked(fetchReferenceLockfile).mockResolvedValue({
			ok: true,
			lockfile: {
				version: 4,
				record: {
					config: {
						...buildPresetConfig('node-api', 'reference-repo'),
						linting: { tool: 'eslint', eslintConfig: 'base' },
						testing: { framework: 'jest', environment: 'both' },
						bundler: 'esbuild',
						gitHooks: false,
						semanticRelease: false,
						changesets: true,
					},
					assets: { biome: 'a'.repeat(64) },
					writtenBy: '@rtorcato/repo-tooling@1.2.3',
					writtenAt: '2026-01-01T00:00:00.000Z',
				},
				rules: { aiLoop: { agentUser: 'some-bot' } },
			},
		})
		const spy = mockPrompt({ language: 'js' }, JS_ANSWERS)
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await setupProject({ directory: dir, skipInstall: true, from: 'someone/theirs' })
		} finally {
			logSpy.mockRestore()
		}
		expect(fetchReferenceLockfile).toHaveBeenCalledWith('someone/theirs')

		const [questions] = spy.mock.calls[1] as [Array<{ name: string; default?: unknown }>]
		const defaults = Object.fromEntries(questions.map((q) => [q.name, q.default]))
		expect(defaults).toMatchObject({
			projectType: 'node-api',
			useTypeScript: true,
			lintingTool: 'eslint',
			eslintConfig: 'base',
			testingFramework: 'jest',
			testEnvironment: 'both',
			bundler: 'esbuild',
			gitHooks: false,
			// The config stores this as three booleans; the wizard asks it as one pick.
			releaseTool: 'changesets',
		})
		// A new repo is not the reference repo: its name is never seeded.
		expect(defaults.projectName).not.toBe('reference-repo')
		// Record-side fields never cross over — this repo stamps its own, and the
		// reference's rules stay with the repo that argued for them: the new repo
		// gets the empty scaffold to fill in, not someone else's agentUser (#571).
		const lock = await fs.readJson(join(dir, '.repo-tooling.json'))
		expect(lock.record.writtenBy).not.toBe('@rtorcato/repo-tooling@1.2.3')
		expect(lock.record.assets).toBeUndefined()
		expect(lock.rules).toEqual(DEFAULT_RULES)
	})

	// The reference is untrusted and remote, so "could not read it" is an ordinary
	// outcome, not a crash. Declining leaves the directory untouched rather than
	// scaffolding generic defaults the user never asked for.
	it('declines plainly when the reference cannot be read', async () => {
		const dir = newTmpDir()
		vi.mocked(fetchReferenceLockfile).mockResolvedValue({
			ok: false,
			reason: 'someone/theirs has no .repo-tooling.json (or is not visible to you)',
		})
		const spy = mockPrompt({ language: 'js' }, JS_ANSWERS)
		const errors: string[] = []
		const errSpy = vi.spyOn(console, 'error').mockImplementation((m) => errors.push(String(m)))
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never)
		try {
			await setupProject({ directory: dir, skipInstall: true, from: 'someone/theirs' })
		} finally {
			logSpy.mockRestore()
			errSpy.mockRestore()
			exitSpy.mockRestore()
		}
		expect(errors.join('\n')).toContain('Cannot seed from someone/theirs')
		expect(errors.join('\n')).toContain('is not visible to you')
		// Reported, not thrown: no `Setup failed:` dump and no non-zero exit.
		expect(errors.join('\n')).not.toContain('Setup failed')
		expect(exitSpy).not.toHaveBeenCalled()
		// Declined before the wizard ran, so nothing was asked and nothing written.
		expect(spy).not.toHaveBeenCalled()
		expect(await fs.pathExists(join(dir, '.repo-tooling.json'))).toBe(false)
	})

	it('ignores --from when --preset already skips the wizard', async () => {
		const dir = newTmpDir()
		// vi.restoreAllMocks() leaves a module-factory vi.fn's call log intact.
		vi.mocked(fetchReferenceLockfile).mockClear()
		const warnings: string[] = []
		const warnSpy = vi.spyOn(console, 'warn').mockImplementation((m) => warnings.push(String(m)))
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await setupProject({
				directory: dir,
				preset: 'library',
				skipInstall: true,
				// This suite fakes a terminal; --yes keeps the preset's review prompt out.
				yes: true,
				from: 'someone/theirs',
			})
		} finally {
			logSpy.mockRestore()
			warnSpy.mockRestore()
		}
		expect(fetchReferenceLockfile).not.toHaveBeenCalled()
		expect(warnings.join('\n')).toContain('ignoring --from')
	})

	// #463: every test above spies on `inquirer.prompt`, which replaces the
	// dispatcher wholesale — so they all passed against a wizard that could not
	// ask a single question. inquirer v10 renamed `list` to `select`, v14 shipped
	// in this repo, and `npx repo-tooling setup` died on its first prompt with
	// `UnknownPromptTypeError` while this suite stayed green.
	//
	// The fix is to check the questions against the *installed* inquirer's own
	// registry rather than a list written down here, so the next rename fails at
	// the dependency bump instead of in a user's terminal.
	it('only uses prompt types the installed inquirer registers', async () => {
		const registered = new Set(Object.keys(inquirer.createPromptModule().prompts))
		// Guard the oracle itself: an empty registry would pass everything.
		expect(registered.has('select')).toBe(true)

		const dir = newTmpDir()
		const spy = mockPrompt({ language: 'js' }, JS_ANSWERS)
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await setupProject({ directory: dir, skipInstall: true })
		} finally {
			logSpy.mockRestore()
		}

		const asked = spy.mock.calls.flatMap(
			([questions]) => questions as Array<{ type?: string; name?: string }>
		)
		// Without this the assertion below passes vacuously on zero questions.
		expect(asked.length).toBeGreaterThan(5)
		expect(
			asked.filter((q) => q.type && !registered.has(q.type)).map((q) => `${q.name}: ${q.type}`)
		).toEqual([])
	})

	// #902: the wizard offers Vite+ and, like validateProjectConfig, refuses the mixes.
	describe('Vite+ (#902)', () => {
		type Question = {
			name: string
			default?: unknown
			when?: (a: Record<string, unknown>) => boolean
		}

		async function runWizard(answers: Record<string, unknown>, extra: Partial<SetupOptions> = {}) {
			const dir = newTmpDir()
			const spy = mockPrompt({ language: 'js' }, answers)
			const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
			try {
				await setupProject({ directory: dir, skipInstall: true, ...extra })
			} finally {
				logSpy.mockRestore()
			}
			const [questions] = spy.mock.calls[1] as [Question[]]
			return { dir, questions }
		}

		it('only asks for library and web-app, and stands the conflicting questions down', async () => {
			const { questions } = await runWizard(JS_ANSWERS)
			const q = (name: string) => questions.find((x) => x.name === name)
			expect(q('vitePlus')?.when?.({ projectType: 'library' })).toBe(true)
			expect(q('vitePlus')?.when?.({ projectType: 'web-app' })).toBe(true)
			for (const type of ['node-api', 'nextjs-app', 'react-app']) {
				expect(q('vitePlus')?.when?.({ projectType: type }), type).toBe(false)
			}
			const yes = { projectType: 'library', vitePlus: true, lintingTool: 'biome' }
			for (const name of ['lintingTool', 'oxlint', 'testingFramework', 'bundler']) {
				expect(q(name)?.when?.(yes), name).toBe(false)
			}
			// ...and they stay on for everyone else.
			const no = { projectType: 'library', vitePlus: false, lintingTool: 'biome' }
			for (const name of ['lintingTool', 'oxlint', 'testingFramework', 'bundler']) {
				expect(q(name)?.when?.(no), name).toBe(true)
			}
		})

		it('seeds the default from a reference repo that already uses Vite+', async () => {
			vi.mocked(fetchReferenceLockfile).mockResolvedValue({
				ok: true,
				lockfile: {
					version: 4,
					record: { config: buildPresetConfig('vite-plus', 'reference-repo') },
					rules: {},
				},
			} as never)
			const { questions } = await runWizard(JS_ANSWERS, { from: 'someone/theirs' })
			expect(questions.find((x) => x.name === 'vitePlus')?.default).toBe(true)
		})

		it.each(['library', 'web-app'])(
			'records a valid %s config, even with stale answers',
			async (projectType) => {
				// Stale lint/test/bundler answers: a real run skips those questions, but
				// the config must not depend on that.
				const { dir } = await runWizard({
					...JS_ANSWERS,
					projectType,
					vitePlus: true,
					oxlint: true,
					testingFramework: 'jest',
					bundler: 'tsup',
				})
				const { config } = (await fs.readJson(join(dir, '.repo-tooling.json'))).record
				expect(validateProjectConfig(config)).toEqual({ valid: true, errors: [] })
				expect(config).toMatchObject({
					vitePlus: true,
					linting: { tool: 'none' },
					formatting: { tool: 'none' },
					testing: { framework: 'vitest' },
					bundler: 'vite',
				})
				expect(config.oxlint).toBeFalsy()
				expect(await fs.pathExists(join(dir, 'biome.json'))).toBe(false)
			}
		)

		it('leaves vitePlus off the config when declined', async () => {
			const { dir } = await runWizard({ ...JS_ANSWERS, vitePlus: false })
			const { config } = (await fs.readJson(join(dir, '.repo-tooling.json'))).record
			expect(config.vitePlus).toBeUndefined()
			expect(config.linting.tool).toBe('biome')
		})
	})
})

// #825: three first-run failures that used to end in a success message, a
// stack trace, or a prompt nobody could answer.
describe('setup first-run failures', () => {
	let errors: string
	beforeEach(() => {
		vi.restoreAllMocks()
		errors = ''
		vi.spyOn(console, 'log').mockImplementation(() => {})
		vi.spyOn(console, 'error').mockImplementation((...args) => {
			errors += `${args.join(' ')}\n`
		})
	})
	afterEach(() => {
		process.exitCode = undefined
	})

	it('points at --preset instead of prompting when there is no terminal', async () => {
		const dir = newTmpDir()
		const prompt = vi.spyOn(inquirer, 'prompt')
		await setupProject({ directory: dir, skipInstall: true })
		expect(prompt).not.toHaveBeenCalled()
		expect(errors).toMatch(/--preset <name>/)
		expect(process.exitCode).toBe(1)
		expect(await fs.readdir(dir)).toEqual([])
	})

	it('refuses before writing anything when pnpm is missing', async () => {
		const dir = newTmpDir()
		vi.mocked(detectPnpmVersion).mockReturnValueOnce(null)
		await setupProject({ directory: dir, preset: 'library' })
		expect(errors).toMatch(/corepack enable/)
		expect(process.exitCode).toBe(1)
		expect(installDependencies).not.toHaveBeenCalled()
		expect(await fs.readdir(dir)).toEqual([])
	})

	it('never reports success after a failed install', async () => {
		const dir = newTmpDir()
		vi.mocked(detectPnpmVersion).mockReturnValueOnce('10.0.0')
		vi.mocked(installDependencies).mockResolvedValueOnce(false)
		await setupProject({ directory: dir, preset: 'library' })
		const logged = vi
			.mocked(console.log)
			.mock.calls.map((c) => String(c[0]))
			.join('\n')
		expect(logged).not.toMatch(/Setup completed successfully/)
		expect(errors).toMatch(/Setup incomplete/)
		expect(process.exitCode).toBe(1)
	})
})
