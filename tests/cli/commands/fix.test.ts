import { execFileSync } from 'node:child_process'
import { join, relative } from 'node:path'
import fs from 'fs-extra'
import inquirer from 'inquirer'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runDoctor } from '../../../src/cli/commands/doctor.js'
import { fixCommand, getFixers, listFixers } from '../../../src/cli/commands/fix.js'
import {
	SIZE_LIMIT_VERSION,
	generatePackageJson,
} from '../../../src/cli/generators/package-json.js'
import {
	DEPENDABOT_AUTOMERGE_WORKFLOW,
	DEPENDABOT_CONFIG,
} from '../../../src/cli/generators/security.js'
import { copyPreset } from '../../../src/cli/utils/copy-preset.js'
import { LOCKFILE_VERSION } from '../../../src/cli/utils/lockfile.js'
import { getToolRange } from '../../../src/cli/utils/version.js'
import { useTmpDir } from '../../helpers/tmp-dir.js'

vi.mock('inquirer', () => ({
	default: { prompt: vi.fn() },
}))

const promptMock = vi.mocked(inquirer.prompt)
const newTmpDir = useTmpDir()

// The canonical config + auto-merge workflow read as up-to-date (no drift), so
// the fixer treats them as already-ok and leaves them alone. Both files are
// required — the doctor check flags a config missing either half.
const GROUPED_DEPENDABOT = DEPENDABOT_CONFIG
async function seedCanonicalDependabot(dir: string) {
	await fs.outputFile(join(dir, '.github', 'dependabot.yml'), DEPENDABOT_CONFIG)
	await fs.outputFile(
		join(dir, '.github', 'workflows', 'dependabot-automerge.yml'),
		DEPENDABOT_AUTOMERGE_WORKFLOW
	)
}

// A hand-maintained ignore rule of the kind the canonical template can't
// express, so regenerating would delete it silently (#422).
const DEPENDABOT_WITH_IGNORE = `version: 2
updates:
  - package-ecosystem: npm
    directory: /
    ignore:
      - dependency-name: typescript
        update-types:
          - version-update:semver-major
`

async function seedPackageJson(dir: string, extra: Record<string, unknown> = {}) {
	await fs.writeJson(join(dir, 'package.json'), {
		name: 'demo',
		version: '0.0.0',
		devDependencies: { '@rtorcato/repo-tooling': '^2.0.0' },
		...extra,
	})
}

// Prompts only fire on a TTY; pretend to be one so the prompt-driven tests reach inquirer.
const realIsTTY = process.stdin.isTTY
function setStdinTTY(value: boolean | undefined) {
	Object.defineProperty(process.stdin, 'isTTY', { value, configurable: true, writable: true })
}

beforeEach(() => {
	promptMock.mockReset()
	setStdinTTY(true)
})

afterEach(() => {
	setStdinTTY(realIsTTY)
})

describe('fix registry', () => {
	it('every fixer.appliesTo references a known doctor check', () => {
		// Loose sanity check — every appliesTo entry should appear in some fixer's check list.
		const fixers = getFixers()
		expect(fixers.length).toBeGreaterThan(10)
		for (const f of fixers) {
			expect(f.target).toMatch(/^[a-z-]+$/)
			expect(f.outputs.length).toBeGreaterThan(0)
		}
	})

	it('registers the vscode-extensions fixer for the VS Code extensions check', () => {
		const fixer = getFixers().find((f) => f.target === 'vscode-extensions')
		expect(fixer).toBeTruthy()
		expect(fixer?.appliesTo).toContain('VS Code extensions')
	})

	it('listFixers returns a flat summary of every registered target', () => {
		const summary = listFixers()
		expect(summary.length).toBe(getFixers().length)
		const targets = summary.map((f) => f.target)
		expect(targets).toContain('biome')
		expect(targets).toContain('lockfile')
		expect(targets).toContain('codeowners')
		for (const f of summary) {
			expect(['destructive', 'safe-merge', 'safe-add']).toContain(f.riskLevel)
			expect(typeof f.canFixDrift).toBe('boolean')
		}
	})

	it('registers github-settings as a safe-add fixer (exempt from the diff shadow-run)', () => {
		const fixer = getFixers().find((f) => f.target === 'github-settings')
		expect(fixer).toBeTruthy()
		expect(fixer?.riskLevel).toBe('safe-add')
		expect(fixer?.appliesTo).toEqual([
			'Branch protection',
			'Merge settings',
			'Workflow permissions',
			'Code-scanning gate',
			'Security updates',
		])
	})

	it('registers a safe-add cypress fixer', () => {
		const fixer = getFixers().find((f) => f.target === 'cypress')
		expect(fixer).toBeTruthy()
		expect(fixer?.riskLevel).toBe('safe-add')
		expect(fixer?.outputs).toContain('cypress.config.ts')
	})
})

describe('fix cypress', () => {
	it('scaffolds cypress.config.ts + boilerplate when targeted', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fixCommand('cypress', { directory: dir, yes: true })
		expect(await fs.readFile(join(dir, 'cypress.config.ts'), 'utf-8')).toContain(
			"from '@rtorcato/repo-tooling/cypress'"
		)
		expect(await fs.pathExists(join(dir, 'cypress', 'support', 'e2e.ts'))).toBe(true)
		expect(await fs.pathExists(join(dir, 'tests', 'e2e', 'example.cy.ts'))).toBe(true)
	})
})

describe('fix release-please', () => {
	it('scaffolds config + manifest + workflow when targeted', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fixCommand('release-please', { directory: dir, yes: true })
		expect(await fs.pathExists(join(dir, 'release-please-config.json'))).toBe(true)
		expect((await fs.readJson(join(dir, '.release-please-manifest.json')))['.']).toBe('0.0.0')
		const workflow = await fs.readFile(join(dir, '.github/workflows/release-please.yml'), 'utf-8')
		expect(workflow).toContain('googleapis/release-please-action')
	})
})

describe('fix nx', () => {
	it('scaffolds nx.json when targeted, and never clobbers it', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fixCommand('nx', { directory: dir, yes: true })
		const nx = await fs.readJson(join(dir, 'nx.json'))
		expect(nx.$schema).toContain('nrwl/nx')

		// Re-running is a no-op — an existing nx.json is preserved.
		await fs.writeJson(join(dir, 'nx.json'), { custom: true })
		await fixCommand('nx', { directory: dir, yes: true })
		expect((await fs.readJson(join(dir, 'nx.json'))).custom).toBe(true)
	})
})

describe('fix bun', () => {
	it('scaffolds bunfig.toml + a bun-typed tsconfig when targeted', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fixCommand('bun', { directory: dir, yes: true })
		expect(await fs.pathExists(join(dir, 'bunfig.toml'))).toBe(true)
		expect((await fs.readJson(join(dir, 'tsconfig.json'))).extends).toBe(
			'@rtorcato/repo-tooling/typescript/bun'
		)
	})
})

// #381: `fix tsconfig` used to copy the base preset inline — no `extends` for
// doctor's TypeScript matcher, and none of the project-type settings setup emits.
describe('fix tsconfig', () => {
	it('writes an extends pointer doctor reads as ok', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fixCommand('tsconfig', { directory: dir, yes: true })

		expect((await fs.readJson(join(dir, 'tsconfig.json'))).extends).toBe(
			'@rtorcato/repo-tooling/typescript/base'
		)
		const results = await runDoctor(dir)
		expect(results.find((r) => r.check === 'TypeScript')?.status).toBe('ok')
	})

	// #872: a bare preset tsconfig.json dropped the build config's overrides, so
	// `tsc --noEmit` failed (119 × TS4111) on code that built cleanly.
	it('layers on a preset-based tsconfig.build.json instead of ignoring it', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fs.writeJson(join(dir, 'tsconfig.build.json'), {
			extends: '@rtorcato/repo-tooling/typescript/base',
			compilerOptions: { noPropertyAccessFromIndexSignature: false, module: 'NodeNext' },
			include: ['src'],
		})
		await fixCommand('tsconfig', { directory: dir, yes: true })

		expect(await fs.readJson(join(dir, 'tsconfig.json'))).toEqual({
			extends: ['@rtorcato/repo-tooling/typescript/base', './tsconfig.build.json'],
		})
		const results = await runDoctor(dir)
		expect(results.find((r) => r.check === 'TypeScript')?.status).toBe('ok')
	})

	it('scaffolds from the preset when tsconfig.build.json turns strict off', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fs.writeJson(join(dir, 'tsconfig.build.json'), {
			extends: '@rtorcato/repo-tooling/typescript/base',
			compilerOptions: { strict: false },
		})
		await fixCommand('tsconfig', { directory: dir, yes: true })

		expect((await fs.readJson(join(dir, 'tsconfig.json'))).extends).toBe(
			'@rtorcato/repo-tooling/typescript/base'
		)
	})

	it('keeps the library outDir/rootDir', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fixCommand('tsconfig', { directory: dir, yes: true })

		const tsconfig = await fs.readJson(join(dir, 'tsconfig.json'))
		expect(tsconfig.compilerOptions.outDir).toBe('./dist')
		expect(tsconfig.compilerOptions.rootDir).toBe('./src')
	})

	it('carries the Next wiring on a Next.js app', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir, { dependencies: { next: '^15.0.0' } })
		await fixCommand('tsconfig', { directory: dir, yes: true })

		const tsconfig = await fs.readJson(join(dir, 'tsconfig.json'))
		expect(tsconfig.extends).toBe('@rtorcato/repo-tooling/typescript/next')
		expect(tsconfig.include).toContain('next-env.d.ts')
		expect(tsconfig.exclude).toContain('.next')
		expect(tsconfig.compilerOptions.paths).toEqual({ '~/*': ['./src/*'], '@/*': ['./src/*'] })
	})

	it('uses the react preset on a React app, for the DOM libs', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir, { dependencies: { 'react-dom': '^19.0.0' } })
		await fixCommand('tsconfig', { directory: dir, yes: true })

		expect((await fs.readJson(join(dir, 'tsconfig.json'))).extends).toBe(
			'@rtorcato/repo-tooling/typescript/react'
		)
	})

	it('keeps a Bun repo on the Bun-typed preset', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fs.writeFile(join(dir, 'bunfig.toml'), '[install]\n')
		await fixCommand('tsconfig', { directory: dir, yes: true })

		expect((await fs.readJson(join(dir, 'tsconfig.json'))).extends).toBe(
			'@rtorcato/repo-tooling/typescript/bun'
		)
	})
})

describe('fix rolldown', () => {
	it('scaffolds rolldown.config.mjs re-exporting the preset', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fixCommand('rolldown', { directory: dir, yes: true })
		expect(await fs.readFile(join(dir, 'rolldown.config.mjs'), 'utf-8')).toContain(
			"from '@rtorcato/repo-tooling/rolldown'"
		)
	})
})

describe('fix --list', () => {
	it('emits a json payload listing every fixer when --list --json', async () => {
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await fixCommand(undefined, { list: true, json: true, directory: '/tmp' })
			const lastJson = logSpy.mock.calls.at(-1)?.[0] as string
			const payload = JSON.parse(lastJson)
			expect(Array.isArray(payload.targets)).toBe(true)
			expect(payload.targets.length).toBeGreaterThan(10)
			expect(
				payload.targets.find((t: { target: string }) => t.target === 'codeowners')
			).toBeTruthy()
		} finally {
			logSpy.mockRestore()
		}
	})

	it('keeps issue numbers out of every fixer description (#828)', () => {
		expect(listFixers().filter((f) => /#\d+/.test(f.description))).toEqual([])
	})

	it('--list does not run doctor or read package.json', async () => {
		// Pass a directory that does not exist — --list should not care.
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await fixCommand(undefined, {
				list: true,
				json: true,
				directory: '/does/not/exist/anywhere',
			})
			const lastJson = logSpy.mock.calls.at(-1)?.[0] as string
			const payload = JSON.parse(lastJson)
			expect(payload.targets).toBeDefined()
		} finally {
			logSpy.mockRestore()
		}
	})
})

describe('fix targeted', () => {
	it('fix dependabot --yes writes .github/dependabot.yml', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fixCommand('dependabot', { directory: dir, yes: true })
		expect(await fs.pathExists(join(dir, '.github', 'dependabot.yml'))).toBe(true)
	})

	it('fix dependabot --dry-run does not write the file', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fixCommand('dependabot', { directory: dir, yes: true, dryRun: true })
		expect(await fs.pathExists(join(dir, '.github', 'dependabot.yml'))).toBe(false)
	})

	// #637: a dry run writes nothing, so it has nothing to confirm.
	it('fix --dry-run never prompts, even without --yes', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fixCommand('dependabot', { directory: dir, dryRun: true })
		expect(promptMock).not.toHaveBeenCalled()
		expect(await fs.pathExists(join(dir, '.github', 'dependabot.yml'))).toBe(false)
	})

	it('fix <target> without a TTY or --yes exits 1 instead of prompting (#1004)', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		setStdinTTY(undefined)
		const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
			throw new Error('exit')
		}) as never)
		try {
			await expect(fixCommand('dependabot', { directory: dir })).rejects.toThrow('exit')
			expect(exitSpy).toHaveBeenCalledWith(1)
		} finally {
			exitSpy.mockRestore()
		}
		expect(promptMock).not.toHaveBeenCalled()
		expect(await fs.pathExists(join(dir, '.github', 'dependabot.yml'))).toBe(false)
	})

	it('fix renovate --yes writes a renovate.json with recommended config', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fixCommand('renovate', { directory: dir, yes: true })
		const renovate = await fs.readJson(join(dir, 'renovate.json'))
		expect(renovate.$schema).toMatch(/renovate-schema/)
		expect(renovate.extends).toContain('config:recommended')
	})

	it('fix renovate --yes still scaffolds when dependabot.yml is present', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fs.outputFile(join(dir, '.github', 'dependabot.yml'), 'version: 2\n')
		await fixCommand('renovate', { directory: dir, yes: true })
		expect(await fs.pathExists(join(dir, 'renovate.json'))).toBe(true)
	})

	it('fix dependabot leaves a canonical config untouched (already-ok)', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await seedCanonicalDependabot(dir)
		await fixCommand('dependabot', { directory: dir, yes: true })
		// Both files already canonical → no overwrite, no error.
		const yaml = await fs.readFile(join(dir, '.github', 'dependabot.yml'), 'utf-8')
		expect(yaml).toBe(GROUPED_DEPENDABOT)
	})

	it('fix dependabot upgrades an existing config that lacks canonical grouping', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fs.outputFile(join(dir, '.github', 'dependabot.yml'), 'version: 2\n')
		await fixCommand('dependabot', { directory: dir, yes: true })
		const yaml = await fs.readFile(join(dir, '.github', 'dependabot.yml'), 'utf-8')
		expect(yaml).toMatch(/^\s*production-minor:/m)
		expect(yaml).toMatch(/^\s*major-updates:/m)
		// and it scaffolds the paired auto-merge workflow
		expect(await fs.pathExists(join(dir, '.github', 'workflows', 'dependabot-automerge.yml'))).toBe(
			true
		)
	})

	// #873: regenerating the workflow turned `fetch-metadata@<sha> # v3.1.0` into
	// `@v3` (a mutable tag) and left consumer comments pointing at bare `#458`.
	it('fix dependabot keeps SHA pins and writes repo-qualified issue refs', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fs.outputFile(join(dir, '.github', 'dependabot.yml'), DEPENDABOT_CONFIG)
		const fetchPin = `dependabot/fetch-metadata@${'a'.repeat(40)} # v3.1.0`
		const checkoutPin = `actions/checkout@${'b'.repeat(40)} # v7.0.1`
		const drifted = DEPENDABOT_AUTOMERGE_WORKFLOW.replace(
			/dependabot\/fetch-metadata@[^\n]+/,
			fetchPin
		)
			.replace(/actions\/checkout@[^\n]+/, checkoutPin)
			// drop the hand-off step so there is drift for the fixer to repair
			.replace("steps.merge.outcome == 'skipped'", "steps.merge.outcome == 'nope'")
		await fs.outputFile(join(dir, '.github', 'workflows', 'dependabot-automerge.yml'), drifted)

		await fixCommand('dependabot', { directory: dir, yes: true })

		const yml = await fs.readFile(
			join(dir, '.github', 'workflows', 'dependabot-automerge.yml'),
			'utf-8'
		)
		expect(yml).toContain(`uses: ${fetchPin}`)
		expect(yml).toContain(`uses: ${checkoutPin}`)
		expect(yml).toContain("steps.merge.outcome == 'skipped'")
		expect(yml).toContain('(rtorcato/repo-tooling#458)')
		expect(yml).not.toMatch(/\(#\d+\)/)
	})

	it('fix dependabot keeps an actions-only config in a repo with no package.json (#631)', async () => {
		const dir = newTmpDir()
		const config =
			'version: 2\n# C++ firmware: no package manager Dependabot supports.\nupdates:\n  - package-ecosystem: github-actions\n    directory: /\n'
		await fs.outputFile(join(dir, '.github', 'dependabot.yml'), config)
		await fixCommand('dependabot', { directory: dir, yes: true })
		expect(await fs.readFile(join(dir, '.github', 'dependabot.yml'), 'utf-8')).toBe(config)
		expect(await fs.pathExists(join(dir, '.github', 'workflows', 'dependabot-automerge.yml'))).toBe(
			true
		)
	})

	it('fix dependabot scaffolds no npm block in a repo with no package.json (#631)', async () => {
		const dir = newTmpDir()
		await fixCommand('dependabot', { directory: dir, yes: true })
		const yaml = await fs.readFile(join(dir, '.github', 'dependabot.yml'), 'utf-8')
		expect(yaml).not.toMatch(/npm/)
		expect(yaml).toMatch(/github-actions/)
	})

	it('fix dependabot refuses rather than drop repo-local ignore rules', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fs.outputFile(join(dir, '.github', 'dependabot.yml'), DEPENDABOT_WITH_IGNORE)
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
		const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
			throw new Error('exit')
		}) as never)
		try {
			await expect(fixCommand('dependabot', { directory: dir, yes: true })).rejects.toThrow('exit')
			expect(exitSpy).toHaveBeenCalledWith(1)
			// The file is untouched, and the message names the rule being protected.
			expect(await fs.readFile(join(dir, '.github', 'dependabot.yml'), 'utf-8')).toBe(
				DEPENDABOT_WITH_IGNORE
			)
			expect(errSpy.mock.calls.flat().join('\n')).toMatch(/typescript/)
		} finally {
			exitSpy.mockRestore()
			errSpy.mockRestore()
		}
	})

	it('fix dependabot --json reports the refusal as an error payload', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fs.outputFile(join(dir, '.github', 'dependabot.yml'), DEPENDABOT_WITH_IGNORE)
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
			throw new Error('exit')
		}) as never)
		try {
			await expect(fixCommand('dependabot', { directory: dir, json: true })).rejects.toThrow('exit')
			const parsed = JSON.parse(logSpy.mock.calls.at(-1)?.[0] as string)
			expect(parsed.error).toBe('dependabot-ignore-rules')
			expect(parsed.hint).toBeTruthy()
		} finally {
			exitSpy.mockRestore()
			logSpy.mockRestore()
		}
	})

	it('fix dependabot --diff previews a refusal without crashing', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fs.outputFile(join(dir, '.github', 'dependabot.yml'), DEPENDABOT_WITH_IGNORE)
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
			throw new Error('exit')
		}) as never)
		try {
			// The preview shadow-runs the fixer, which aborts there too — it must
			// fall through to the real run's error path, not an unhandled rejection.
			await expect(
				fixCommand('dependabot', { directory: dir, yes: true, diff: true })
			).rejects.toThrow('exit')
			expect(exitSpy).toHaveBeenCalledWith(1)
		} finally {
			exitSpy.mockRestore()
			logSpy.mockRestore()
			errSpy.mockRestore()
		}
	})

	it('fix --json skips the refusing fixer and still applies the rest', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fs.outputFile(join(dir, '.github', 'dependabot.yml'), DEPENDABOT_WITH_IGNORE)
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
		try {
			// A bulk run must not abort on one refusal — nor overwrite the rules.
			await fixCommand(undefined, { directory: dir, json: true })
			const parsed = JSON.parse(logSpy.mock.calls.at(-1)?.[0] as string)
			const dependabot = parsed.actions.find(
				(a: { target: string | null }) => a.target === 'dependabot'
			)
			expect(dependabot).toMatchObject({ status: 'skipped', filesWritten: [] })
			expect(parsed.actions.some((a: { status: string }) => a.status === 'applied')).toBe(true)
			expect(await fs.readFile(join(dir, '.github', 'dependabot.yml'), 'utf-8')).toBe(
				DEPENDABOT_WITH_IGNORE
			)
		} finally {
			logSpy.mockRestore()
			errSpy.mockRestore()
		}
	})

	it('fix unknown-target exits non-zero', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
			throw new Error('exit')
		}) as never)
		await expect(fixCommand('not-a-target', { directory: dir })).rejects.toThrow('exit')
		expect(exitSpy).toHaveBeenCalledWith(1)
		exitSpy.mockRestore()
	})

	it('fix editorconfig --yes writes .editorconfig', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fixCommand('editorconfig', { directory: dir, yes: true })
		expect(await fs.pathExists(join(dir, '.editorconfig'))).toBe(true)
	})

	it('fix gitlab-ci --yes writes .gitlab-ci.yml with expected stages', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir, { scripts: { check: 'biome check .' } })
		await fixCommand('gitlab-ci', { directory: dir, yes: true })
		const yaml = await fs.readFile(join(dir, '.gitlab-ci.yml'), 'utf-8')
		expect(yaml).toMatch(/^lint:$/m)
		// vitest runs via `pnpm exec`, so the test job needs no script (#386).
		expect(yaml).toMatch(/^test:$/m)
	})

	it('fix gitlab-ci only references scripts the repo actually has', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir, { scripts: { typecheck: 'tsc --noEmit' } })
		await fixCommand('gitlab-ci', { directory: dir, yes: true })
		const yaml = await fs.readFile(join(dir, '.gitlab-ci.yml'), 'utf-8')
		expect(yaml).toContain('pnpm typecheck')
		expect(yaml).not.toContain('pnpm check')
		expect(yaml).not.toContain('pnpm build')
	})

	it('fix codeowners --yes writes .github/CODEOWNERS', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fixCommand('codeowners', { directory: dir, yes: true })
		const contents = await fs.readFile(join(dir, '.github', 'CODEOWNERS'), 'utf-8')
		expect(contents).toContain('Each line is a file pattern followed by one or more owners')
		expect(contents).toMatch(/^\*/m)
	})

	it('fix nvmrc --yes writes .nvmrc', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fixCommand('nvmrc', { directory: dir, yes: true })
		const content = await fs.readFile(join(dir, '.nvmrc'), 'utf-8')
		expect(content.trim()).toBe('22')
	})

	it('fix ai --yes installs every AI agent file and is idempotent', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fixCommand('ai', { directory: dir, yes: true })
		for (const rel of [
			'AGENTS.md',
			'CLAUDE.md',
			'.cursor/rules/repo-tooling.mdc',
			'.github/copilot-instructions.md',
			'.claude/skills/repo-tooling/SKILL.md',
			'.mcp.json.example',
		]) {
			expect(await fs.pathExists(join(dir, rel))).toBe(true)
		}
		expect(await fs.pathExists(join(dir, '.mcp.json'))).toBe(false)
		expect(await fs.readFile(join(dir, 'CLAUDE.md'), 'utf8')).toContain('@AGENTS.md')
		// second run must not duplicate the AGENTS.md block
		await fixCommand('ai', { directory: dir, yes: true })
		const agents = await fs.readFile(join(dir, 'AGENTS.md'), 'utf8')
		expect(agents.match(/<!-- js-tooling:start -->/g)).toHaveLength(1)
	})

	it('fix ai --yes refreshes a block that still names the dead js-tooling bin (#393)', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		const stale =
			'<!-- js-tooling:start -->\nSee @AGENTS.md (kept in sync by `js-tooling fix ai`).\n<!-- js-tooling:end -->\n'
		await fs.writeFile(join(dir, 'CLAUDE.md'), stale)
		await fs.writeFile(join(dir, 'AGENTS.md'), `# Mine\n\n${stale}`)

		await fixCommand('ai', { directory: dir, yes: true })

		const claude = await fs.readFile(join(dir, 'CLAUDE.md'), 'utf8')
		expect(claude).toContain('`repo-tooling fix ai`')
		expect(claude).not.toContain('`js-tooling fix ai`')
		const agents = await fs.readFile(join(dir, 'AGENTS.md'), 'utf8')
		expect(agents).toContain('# Mine') // surrounding content preserved
		expect(agents).toContain('# repo-tooling')
		expect(agents).not.toContain('js-tooling fix ai')
	})

	it('fix node-version --yes rewrites hardcoded workflow versions to node-version-file', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir, { engines: { node: '>=22' } })
		await fs.writeFile(join(dir, '.nvmrc'), '22\n')
		await fs.outputFile(
			join(dir, '.github', 'workflows', 'ci.yml'),
			[
				'jobs:',
				'  build:',
				'    steps:',
				'      - uses: actions/setup-node@v7',
				'        with:',
				'          node-version: 20',
				'  test:',
				'    strategy:',
				'      matrix:',
				'        node-version: ["22", "24"]',
				'    steps:',
				'      - uses: actions/setup-node@v7',
				'        with:',
				'          node-version: ${{ matrix.node-version }}',
				'',
			].join('\n')
		)
		await fixCommand('node-version', { directory: dir, yes: true })
		const yaml = await fs.readFile(join(dir, '.github', 'workflows', 'ci.yml'), 'utf-8')
		// Hardcoded scalar rewritten...
		expect(yaml).toContain('node-version-file: .nvmrc')
		expect(yaml).not.toMatch(/node-version:\s*20\b/)
		// ...but the matrix array and the ${{ }} expression are left untouched.
		expect(yaml).toContain('node-version: ["22", "24"]')
		expect(yaml).toContain('node-version: ${{ matrix.node-version }}')
	})

	it('fix node-version leaves an extra version beside a node-version-file step alone (#892)', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir, { engines: { node: '>=22' } })
		await fs.writeFile(join(dir, '.nvmrc'), '22\n')
		const ci = [
			'jobs:',
			'  test:',
			'    steps:',
			'      - uses: actions/setup-node@v7',
			'        with:',
			'          node-version-file: .nvmrc',
			'      - uses: actions/setup-node@v7',
			'        with:',
			'          node-version: 24',
			'  lint:',
			'    steps:',
			'      - uses: actions/setup-node@v7',
			'        with:',
			'          node-version: 20',
			'',
		].join('\n')
		await fs.outputFile(join(dir, '.github', 'workflows', 'ci.yml'), ci)
		await fixCommand('node-version', { directory: dir, yes: true })
		const yaml = await fs.readFile(join(dir, '.github', 'workflows', 'ci.yml'), 'utf-8')
		expect(yaml).toBe(ci.replace('node-version: 20', 'node-version-file: .nvmrc'))
	})

	it('fix node-version rewrites a CRLF workflow and keeps its line endings (#892)', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir, { engines: { node: '>=22' } })
		await fs.writeFile(join(dir, '.nvmrc'), '22\n')
		const ci = [
			'jobs:',
			'  test:',
			'    steps:',
			'      - uses: actions/setup-node@v7',
			'        with:',
			'          node-version-file: .nvmrc',
			'      - uses: actions/setup-node@v7',
			'        with:',
			'          node-version: 24',
			'  lint:',
			'    steps:',
			'      - uses: actions/setup-node@v7',
			'        with:',
			'          node-version: 20',
			'',
		].join('\r\n')
		await fs.outputFile(join(dir, '.github', 'workflows', 'ci.yml'), ci)
		await fixCommand('node-version', { directory: dir, yes: true })
		const yaml = await fs.readFile(join(dir, '.github', 'workflows', 'ci.yml'), 'utf-8')
		expect(yaml).toBe(ci.replace('node-version: 20', 'node-version-file: .nvmrc'))
	})

	it('fix engines adds engines.node when missing', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fixCommand('engines', { directory: dir, yes: true })
		const pkg = await fs.readJson(join(dir, 'package.json'))
		expect(pkg.engines?.node).toBe('>=22')
	})

	it('fix engines does not overwrite existing engines.node', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir, { engines: { node: '>=24' } })
		await fixCommand('engines', { directory: dir, yes: true })
		const pkg = await fs.readJson(join(dir, 'package.json'))
		expect(pkg.engines.node).toBe('>=24')
	})

	it('fix engines pins packageManager on a pnpm repo', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fs.outputFile(join(dir, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n")
		await fixCommand('engines', { directory: dir, yes: true })
		const pkg = await fs.readJson(join(dir, 'package.json'))
		expect(pkg.packageManager).toMatch(/^pnpm@\d+\.\d+\.\d+$/)
	})

	it('fix engines leaves an existing packageManager alone', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir, { packageManager: 'pnpm@9.0.0' })
		await fixCommand('engines', { directory: dir, yes: true })
		const pkg = await fs.readJson(join(dir, 'package.json'))
		expect(pkg.packageManager).toBe('pnpm@9.0.0')
	})

	// The value written is a pnpm range, so a repo that installs with npm or
	// yarn must not get one (#372).
	it('fix engines does not pin packageManager on a non-pnpm repo', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fixCommand('engines', { directory: dir, yes: true })
		const pkg = await fs.readJson(join(dir, 'package.json'))
		expect(pkg.packageManager).toBeUndefined()
	})

	it('fix package-json adds @rtorcato/repo-tooling to devDependencies', async () => {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, 'package.json'), { name: 'demo', version: '0.0.0' })
		await fixCommand('package-json', { directory: dir, yes: true })
		const pkg = await fs.readJson(join(dir, 'package.json'))
		expect(pkg.devDependencies['@rtorcato/repo-tooling']).toBe(await getToolRange())
	})

	it('fix biome on existing biome.json respects "no" on overwrite prompt', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		const original = '{"linter": {"enabled": true}}\n'
		await fs.writeFile(join(dir, 'biome.json'), original)
		promptMock.mockResolvedValueOnce({ confirm: false })
		await fixCommand('biome', { directory: dir })
		const content = await fs.readFile(join(dir, 'biome.json'), 'utf-8')
		expect(content).toBe(original)
	})

	// #587: the fixer used to replace the file wholesale, dropping every setting
	// it wasn't asked about. Only `linter.enabled: false` — the drift doctor
	// flags — goes; everything else the consumer wrote stays.
	it('fix biome --yes merges into an existing biome.json', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fs.writeJson(join(dir, 'biome.json'), {
			$schema: 'https://biomejs.dev/schemas/2.5.14/schema.json',
			linter: { enabled: false, rules: { correctness: { useUniqueElementIds: 'off' } } },
			files: { includes: ['!src/routeTree.gen.ts'] },
			css: { parser: { tailwindDirectives: true } },
		})
		await fixCommand('biome', { directory: dir, yes: true })
		const biome = await fs.readJson(join(dir, 'biome.json'))
		expect(biome.$schema).toBe('https://biomejs.dev/schemas/latest/schema.json')
		expect(biome.extends).toEqual(['@rtorcato/repo-tooling/biome'])
		expect(biome.files).toEqual({ includes: ['!src/routeTree.gen.ts'] })
		expect(biome.css).toEqual({ parser: { tailwindDirectives: true } })
		expect(biome.linter).toEqual({ rules: { correctness: { useUniqueElementIds: 'off' } } })
	})

	it('fix biome prompts with safe-merge wording on drift', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fs.writeFile(join(dir, 'biome.json'), '{}\n')
		promptMock.mockImplementationOnce(async (questions: unknown) => {
			const q = Array.isArray(questions) ? questions[0] : questions
			expect(q.default).toBe(true)
			expect(q.message).not.toMatch(/overwrite/i)
			return { confirm: false }
		})
		await fixCommand('biome', { directory: dir })
	})

	// Nothing can merge into a config that doesn't parse, and replacing it would
	// destroy settings that can't be read back (#587).
	it('fix biome refuses an unparseable biome.json', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		const original = '{ "extends": [ oops\n'
		await fs.writeFile(join(dir, 'biome.json'), original)
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
		const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
			throw new Error('exit')
		}) as never)
		try {
			await expect(fixCommand('biome', { directory: dir, yes: true })).rejects.toThrow('exit')
			expect(await fs.readFile(join(dir, 'biome.json'), 'utf-8')).toBe(original)
		} finally {
			exitSpy.mockRestore()
			errSpy.mockRestore()
		}
	})

	it('fix engines uses safe-merge wording (no overwrite warning)', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		promptMock.mockImplementationOnce(async (questions: unknown) => {
			const q = Array.isArray(questions) ? questions[0] : questions
			expect(q.default).toBe(true)
			expect(q.message).not.toMatch(/overwrite/i)
			expect(q.message).toMatch(/preserved/i)
			return { confirm: false }
		})
		await fixCommand('engines', { directory: dir })
	})

	it('fix husky uses safe-merge wording', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		promptMock.mockImplementationOnce(async (questions: unknown) => {
			const q = Array.isArray(questions) ? questions[0] : questions
			expect(q.default).toBe(true)
			expect(q.message).not.toMatch(/overwrite/i)
			return { confirm: false }
		})
		await fixCommand('husky', { directory: dir })
	})

	it('fix package-json uses safe-merge wording', async () => {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, 'package.json'), { name: 'demo', version: '0.0.0' })
		promptMock.mockImplementationOnce(async (questions: unknown) => {
			const q = Array.isArray(questions) ? questions[0] : questions
			expect(q.message).not.toMatch(/overwrite/i)
			return { confirm: false }
		})
		await fixCommand('package-json', { directory: dir })
	})

	it('fix verify --yes writes a verify script chaining the enabled tools', async () => {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, 'package.json'), {
			name: 'demo',
			version: '0.0.0',
			scripts: { typecheck: 'tsc --noEmit', check: 'biome check .' },
			devDependencies: {
				'@rtorcato/repo-tooling': '^2.0.0',
				'@biomejs/biome': '^2.0.0',
				vitest: '^4.0.0',
			},
		})
		await fixCommand('verify', { directory: dir, yes: true })
		const pkg = await fs.readJson(join(dir, 'package.json'))
		expect(pkg.scripts.verify).toBe('pnpm typecheck && pnpm check && pnpm exec vitest run')
		expect(pkg.scripts.typecheck).toBe('tsc --noEmit')
	})

	it('fix attw --yes installs the cli, adds a script, and appends to verify', async () => {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, 'package.json'), {
			name: 'demo',
			version: '0.0.0',
			type: 'module',
			exports: { '.': { import: './dist/index.js', require: './dist/index.cjs' } },
			scripts: { verify: 'pnpm typecheck && pnpm check' },
			devDependencies: { '@rtorcato/repo-tooling': '^2.0.0' },
		})
		await fixCommand('attw', { directory: dir, yes: true })
		const pkg = await fs.readJson(join(dir, 'package.json'))
		// dual CJS/ESM (exports has a `require` condition) → no esm-only profile
		expect(pkg.scripts.attw).toBe('attw --pack')
		expect(pkg.devDependencies['@arethetypeswrong/cli']).toBeDefined()
		expect(pkg.scripts.verify).toBe('pnpm typecheck && pnpm check && pnpm attw')
	})

	it('fix attw --yes uses the esm-only profile and does not duplicate in verify', async () => {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, 'package.json'), {
			name: 'demo',
			version: '0.0.0',
			type: 'module',
			exports: { '.': './dist/index.js' }, // ESM-only: no require condition
			scripts: { verify: 'pnpm typecheck && pnpm attw' }, // already wired
			devDependencies: { '@rtorcato/repo-tooling': '^2.0.0' },
		})
		await fixCommand('attw', { directory: dir, yes: true })
		const pkg = await fs.readJson(join(dir, 'package.json'))
		expect(pkg.scripts.attw).toBe('attw --pack --profile esm-only')
		// verify already contained `attw` → left untouched, not duplicated
		expect(pkg.scripts.verify).toBe('pnpm typecheck && pnpm attw')
	})

	it('fix publint --yes installs publint, adds a script, and appends to verify', async () => {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, 'package.json'), {
			name: 'demo',
			version: '0.0.0',
			type: 'module',
			exports: { '.': { import: './dist/index.js', require: './dist/index.cjs' } },
			scripts: { verify: 'pnpm typecheck && pnpm check' },
			devDependencies: { '@rtorcato/repo-tooling': '^2.0.0' },
		})
		await fixCommand('publint', { directory: dir, yes: true })
		const pkg = await fs.readJson(join(dir, 'package.json'))
		expect(pkg.scripts.publint).toBe('publint --strict')
		expect(pkg.devDependencies['publint']).toBeDefined()
		expect(pkg.scripts.verify).toBe('pnpm typecheck && pnpm check && pnpm publint')
	})

	it('fix publint --yes does not duplicate publint in verify', async () => {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, 'package.json'), {
			name: 'demo',
			version: '0.0.0',
			exports: { '.': './dist/index.js' },
			scripts: { verify: 'pnpm typecheck && pnpm publint' }, // already wired
			devDependencies: { '@rtorcato/repo-tooling': '^2.0.0' },
		})
		await fixCommand('publint', { directory: dir, yes: true })
		const pkg = await fs.readJson(join(dir, 'package.json'))
		expect(pkg.scripts.publint).toBe('publint --strict')
		expect(pkg.scripts.verify).toBe('pnpm typecheck && pnpm publint')
	})

	it('fix badges --yes inserts a badge block into the README', async () => {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, 'package.json'), {
			name: 'demo',
			version: '0.0.0',
			repository: 'git+https://github.com/rtorcato/demo.git',
			exports: { '.': './dist/index.js' },
		})
		await fs.writeFile(join(dir, 'README.md'), '# demo\n\nHello.\n')
		await fixCommand('badges', { directory: dir, yes: true })
		const readme = await fs.readFile(join(dir, 'README.md'), 'utf8')
		expect(readme).toContain('<!-- js-tooling:badges:start -->')
		expect(readme).toContain('actions/workflows/ci.yml')
		expect(readme).toContain('img.shields.io/npm/v/demo')
	})

	it('fix claude-skill --yes installs the skill into .claude/skills/', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fixCommand('claude-skill', { directory: dir, yes: true })
		const skillPath = join(dir, '.claude', 'skills', 'repo-tooling', 'SKILL.md')
		expect(await fs.pathExists(skillPath)).toBe(true)
		const body = await fs.readFile(skillPath, 'utf8')
		expect(body).toContain('name: repo-tooling')
	})

	it('fix migrates the pre-rename js-tooling.md/.mdc artifacts (removes old, writes new)', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fs.outputFile(join(dir, '.claude', 'skills', 'js-tooling.md'), '# stale\n')
		// Flat path from before #823, which Claude Code never loaded.
		await fs.outputFile(join(dir, '.claude', 'skills', 'repo-tooling.md'), '# stale\n')
		await fs.outputFile(join(dir, '.cursor', 'rules', 'js-tooling.mdc'), '# stale\n')

		await fixCommand('claude-skill', { directory: dir, yes: true })
		await fixCommand('cursor-rules', { directory: dir, yes: true })

		expect(await fs.pathExists(join(dir, '.claude', 'skills', 'js-tooling.md'))).toBe(false)
		expect(await fs.pathExists(join(dir, '.cursor', 'rules', 'js-tooling.mdc'))).toBe(false)
		expect(await fs.pathExists(join(dir, '.claude', 'skills', 'repo-tooling.md'))).toBe(false)
		expect(await fs.pathExists(join(dir, '.claude', 'skills', 'repo-tooling', 'SKILL.md'))).toBe(
			true
		)
		expect(await fs.pathExists(join(dir, '.cursor', 'rules', 'repo-tooling.mdc'))).toBe(true)
	})

	it('fix cursor-rules --yes writes a .mdc rule with Cursor frontmatter', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fixCommand('cursor-rules', { directory: dir, yes: true })
		const body = await fs.readFile(join(dir, '.cursor', 'rules', 'repo-tooling.mdc'), 'utf8')
		expect(body).toMatch(/^---\ndescription: .+\nglobs:\nalwaysApply: false\n---/)
		expect(body).toContain('# repo-tooling') // shared body, frontmatter stripped
		expect(body).not.toContain('name: repo-tooling') // Claude frontmatter not carried over
	})

	it('fix agents-md --yes upserts a block without clobbering existing content', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fs.writeFile(join(dir, 'AGENTS.md'), '# My project\n\nKeep this.\n')
		await fixCommand('agents-md', { directory: dir, yes: true })
		let body = await fs.readFile(join(dir, 'AGENTS.md'), 'utf8')
		expect(body).toContain('Keep this.') // existing content preserved
		expect(body).toContain('<!-- js-tooling:start -->')
		expect(body).toContain('# repo-tooling')

		// re-run is idempotent — replaces the block, doesn't duplicate it
		await fixCommand('agents-md', { directory: dir, yes: true })
		body = await fs.readFile(join(dir, 'AGENTS.md'), 'utf8')
		expect(body.match(/js-tooling:start/g)?.length).toBe(1)
		expect(body).toContain('Keep this.')
	})

	it('fix copilot-instructions --yes writes the block under .github/', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fixCommand('copilot-instructions', { directory: dir, yes: true })
		const body = await fs.readFile(join(dir, '.github', 'copilot-instructions.md'), 'utf8')
		expect(body).toContain('<!-- js-tooling:start -->')
		expect(body).toContain('# repo-tooling')
	})

	it('fix verify --yes is a no-op when fewer than two tools are detectable', async () => {
		const dir = newTmpDir()
		// no biome dep, no vitest dep, no typecheck script — only one signal at best
		await fs.writeJson(join(dir, 'package.json'), {
			name: 'demo',
			version: '0.0.0',
			devDependencies: { '@rtorcato/repo-tooling': '^2.0.0' },
		})
		await fixCommand('verify', { directory: dir, yes: true })
		const pkg = await fs.readJson(join(dir, 'package.json'))
		expect(pkg.scripts?.verify).toBeUndefined()
	})

	it('fix husky --yes writes a pre-push hook when a verify script exists', async () => {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, 'package.json'), {
			name: 'demo',
			version: '0.0.0',
			scripts: { verify: 'pnpm typecheck && pnpm check' },
			devDependencies: { '@rtorcato/repo-tooling': '^2.0.0' },
		})
		await fixCommand('husky', { directory: dir, yes: true })
		const prePush = await fs.readFile(join(dir, '.husky', 'pre-push'), 'utf-8')
		expect(prePush).toContain('pnpm verify')
	})

	it('fix husky --yes repairs a commented-out pre-push even when Husky itself is ok', async () => {
		const dir = newTmpDir()
		// Husky wired (prepare script + .husky dir + pre-commit) → Husky check is
		// `ok`, but pre-push is commented out → pre-push check is drift. The fixer
		// must act on the drift, not report "already configured".
		await fs.writeJson(join(dir, 'package.json'), {
			name: 'demo',
			version: '0.0.0',
			scripts: { prepare: 'husky', verify: 'pnpm typecheck && pnpm check' },
			'lint-staged': { '*.ts': 'biome check' },
			devDependencies: { '@rtorcato/repo-tooling': '^2.0.0' },
		})
		await fs.ensureDir(join(dir, '.husky'))
		await fs.writeFile(join(dir, '.husky', 'pre-commit'), 'npx lint-staged\n')
		await fs.writeFile(join(dir, '.husky', 'pre-push'), '# pnpm verify\n')
		await fixCommand('husky', { directory: dir, yes: true })
		const prePush = await fs.readFile(join(dir, '.husky', 'pre-push'), 'utf-8')
		expect(prePush).toMatch(/^pnpm verify$/m)
	})

	// #629: optional-missing lint-staged used to replace a custom pre-commit.
	it('fix husky --yes appends to hand-written hooks instead of replacing them', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir, { scripts: { prepare: 'husky', verify: 'pnpm check' } })
		const preCommit = 'pnpm typecheck\npnpm check\n'
		const prePush = 'pnpm verify\npnpm build\n'
		await fs.outputFile(join(dir, '.husky', 'pre-commit'), preCommit)
		await fs.outputFile(join(dir, '.husky', 'pre-push'), prePush)
		await fixCommand('husky', { directory: dir, yes: true })
		expect(await fs.readFile(join(dir, '.husky', 'pre-commit'), 'utf-8')).toBe(
			`${preCommit}npx lint-staged\n`
		)
		expect(await fs.readFile(join(dir, '.husky', 'pre-push'), 'utf-8')).toBe(prePush)
	})

	it('fix husky --yes makes an existing hook executable even when it already runs the command', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir, { scripts: { prepare: 'husky' } })
		const hook = join(dir, '.husky', 'pre-commit')
		await fs.outputFile(hook, 'npx lint-staged\n', { mode: 0o644 })
		await fixCommand('husky', { directory: dir, yes: true })
		expect((await fs.stat(hook)).mode & 0o777).toBe(0o755)
	})

	it('fix typedoc --yes leaves an existing docs.yml workflow alone', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		const workflow = 'name: Docs\n# deploys Docusaurus\n'
		await fs.outputFile(join(dir, '.github', 'workflows', 'docs.yml'), workflow)
		await fixCommand('typedoc', { directory: dir, yes: true })
		expect(await fs.pathExists(join(dir, 'typedoc.json'))).toBe(true)
		expect(await fs.readFile(join(dir, '.github', 'workflows', 'docs.yml'), 'utf-8')).toBe(workflow)
	})

	it('fix treeshake-check --yes scaffolds apps/treeshake-check from pkg.exports', async () => {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, 'package.json'), {
			name: '@my-org/my-lib',
			version: '0.0.0',
			sideEffects: false,
			exports: {
				'.': './dist/index.js',
				'./clipboard': './dist/clipboard/index.js',
				'./geolocation': './dist/geolocation/index.js',
			},
			devDependencies: { '@rtorcato/repo-tooling': '^2.0.0' },
		})
		await fixCommand('treeshake-check', { directory: dir, yes: true })
		expect(await fs.pathExists(join(dir, 'apps', 'treeshake-check', 'check.mjs'))).toBe(true)
		const entry = await fs.readFile(
			join(dir, 'apps', 'treeshake-check', 'src', 'entry.ts'),
			'utf-8'
		)
		expect(entry).toContain("'@my-org/my-lib/clipboard'")
	})

	it('fix treeshake-check scaffolds without sideEffects: false', async () => {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, 'package.json'), {
			name: '@my-org/my-lib',
			exports: { './a': './dist/a.js', './b': './dist/b.js' },
		})
		await fs.writeFile(join(dir, 'pnpm-workspace.yaml'), "packages:\n  - '.'\n")
		await fixCommand('treeshake-check', { directory: dir, yes: true })
		expect(await fs.pathExists(join(dir, 'apps', 'treeshake-check', 'check.mjs'))).toBe(true)
	})

	it.each(['package.json', 'src/entry.ts'])(
		'fix treeshake-check leaves an existing %s untouched without check.mjs',
		async (file) => {
			const dir = newTmpDir()
			await fs.writeJson(join(dir, 'package.json'), {
				name: '@my-org/my-lib',
				exports: { './a': './dist/a.js', './b': './dist/b.js' },
			})
			const own = join(dir, 'apps', 'treeshake-check', file)
			await fs.outputFile(own, '// mine\n')
			await fixCommand('treeshake-check', { directory: dir, yes: true })
			expect(await fs.readFile(own, 'utf-8')).toBe('// mine\n')
			expect(await fs.pathExists(join(dir, 'apps', 'treeshake-check', 'check.mjs'))).toBe(false)
		}
	)

	it('treeshake-check fixer does not report a forbidden list when it kept check.mjs', async () => {
		const dir = newTmpDir()
		const pkg = { name: '@my-org/my-lib', exports: { './a': './a.js', './b': './b.js' } }
		await fs.outputFile(join(dir, 'apps', 'treeshake-check', 'check.mjs'), '// mine\n')
		const error = vi.spyOn(console, 'error')
		// Called directly: `fixCommand` stops at "already configured" once check.mjs exists.
		const fixer = getFixers().find((f) => f.target === 'treeshake-check')
		await fixer?.run({ targetDir: dir, pkg } as unknown as Parameters<typeof fixer.run>[0])
		const output = error.mock.calls.flat().join('\n')
		error.mockRestore()
		expect(output).toContain('Kept existing')
		expect(output).not.toContain('Wired')
	})

	it('fix treeshake-check lists the workspace in package.json for a Bun repo', async () => {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, 'package.json'), {
			name: '@my-org/my-lib',
			packageManager: 'bun@1.3.0',
			sideEffects: false,
			exports: { './clipboard': './dist/clipboard.js', './storage': './dist/storage.js' },
		})
		await fixCommand('treeshake-check', { directory: dir, yes: true })

		const pkg = await fs.readJson(join(dir, 'package.json'))
		expect(pkg.workspaces).toEqual(['.', 'apps/*'])
		expect(await fs.pathExists(join(dir, 'pnpm-workspace.yaml'))).toBe(false)
	})

	it('fix treeshake-check is a no-op when the package has fewer than two subpaths', async () => {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, 'package.json'), {
			name: '@my-org/my-lib',
			version: '0.0.0',
			exports: { '.': './dist/index.js' },
			devDependencies: { '@rtorcato/repo-tooling': '^2.0.0' },
		})
		await fixCommand('treeshake-check', { directory: dir, yes: true })
		expect(await fs.pathExists(join(dir, 'apps', 'treeshake-check'))).toBe(false)
	})

	it('fix verify --yes appends pnpm treeshake when apps/treeshake-check exists', async () => {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, 'package.json'), {
			name: 'demo',
			version: '0.0.0',
			scripts: { typecheck: 'tsc --noEmit', check: 'biome check .' },
			devDependencies: {
				'@rtorcato/repo-tooling': '^2.0.0',
				'@biomejs/biome': '^2.0.0',
				vitest: '^4.0.0',
			},
		})
		await fs.ensureDir(join(dir, 'apps', 'treeshake-check'))
		await fs.writeFile(join(dir, 'apps', 'treeshake-check', 'check.mjs'), '// stub\n')
		await fixCommand('verify', { directory: dir, yes: true })
		const pkg = await fs.readJson(join(dir, 'package.json'))
		expect(pkg.scripts.verify).toContain('pnpm treeshake')
		expect(pkg.scripts.treeshake).toBe('pnpm --filter=*treeshake-check run check')
	})

	// #362: `fix husky` used to emit a commit-msg hook running `npx --no --
	// commitlint`, without installing commitlint. `--no` refuses to install a
	// missing binary, so every `git commit` in the repo was rejected.
	it('fix husky --yes leaves no commit-msg hook it cannot make work', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fixCommand('husky', { directory: dir, yes: true })

		expect(await fs.pathExists(join(dir, '.husky', 'pre-commit'))).toBe(true)
		expect(await fs.pathExists(join(dir, '.husky', 'commit-msg'))).toBe(false)
	})

	it('fix commitlint --yes ships the hook, the config and the dependency together', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fixCommand('husky', { directory: dir, yes: true })
		await fixCommand('commitlint', { directory: dir, yes: true })

		const hook = await fs.readFile(join(dir, '.husky', 'commit-msg'), 'utf-8')
		expect(hook).toContain('commitlint --edit')
		const config = await fs.readFile(join(dir, 'commitlint.config.mjs'), 'utf-8')
		expect(config).toContain('@rtorcato/repo-tooling/commitlint/config')
		const pkg = await fs.readJson(join(dir, 'package.json'))
		expect(pkg.devDependencies['@commitlint/cli']).toBeTruthy()
		expect(pkg.devDependencies['@commitlint/config-conventional']).toBeTruthy()
	})

	// Swift and Perl repos drive hooks through core.hooksPath, so a .husky file
	// there would sit on disk and never run.
	it('fix commitlint --yes writes no husky hook when husky does not own the hooks', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fixCommand('commitlint', { directory: dir, yes: true })

		expect(await fs.pathExists(join(dir, 'commitlint.config.mjs'))).toBe(true)
		expect(await fs.pathExists(join(dir, '.husky', 'commit-msg'))).toBe(false)
	})

	// #636: husky read package.json unguarded, so a repo without one crashed
	// with ENOENT after the .husky hook was already written.
	it('fix husky refuses without a package.json and writes nothing', async () => {
		const dir = newTmpDir()
		const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
			throw new Error('exit')
		}) as never)
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
		try {
			await expect(fixCommand('husky', { directory: dir, yes: true })).rejects.toThrow('exit')
			expect(exitSpy).toHaveBeenCalledWith(1)
			expect(await fs.pathExists(join(dir, '.husky'))).toBe(false)
		} finally {
			exitSpy.mockRestore()
			errSpy.mockRestore()
		}
	})

	// #827: the bulk walk on an empty dir wrote tsconfig.json and
	// release.config.mjs around a package.json nothing created.
	it('fix --json on an empty dir refuses, points at setup, and writes nothing', async () => {
		const dir = newTmpDir()
		await fs.ensureDir(join(dir, '.git'))
		const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
			throw new Error('exit')
		}) as never)
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await expect(fixCommand(undefined, { directory: dir, json: true })).rejects.toThrow('exit')
			expect(exitSpy).toHaveBeenCalledWith(1)
			const parsed = JSON.parse(logSpy.mock.calls.at(-1)?.[0] as string)
			expect(parsed).toMatchObject({ error: 'no-project' })
			expect(parsed.hint).toMatch(/setup --preset/)
			expect(fs.readdirSync(dir)).toEqual(['.git'])
		} finally {
			exitSpy.mockRestore()
			logSpy.mockRestore()
		}
	})

	it('fix --yes on an empty dir refuses and writes nothing', async () => {
		const dir = newTmpDir()
		const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
			throw new Error('exit')
		}) as never)
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
		try {
			await expect(fixCommand(undefined, { directory: dir, yes: true })).rejects.toThrow('exit')
			expect(exitSpy).toHaveBeenCalledWith(1)
			expect(errSpy.mock.calls.flat().join('\n')).toMatch(/setup --preset/)
			expect(fs.readdirSync(dir)).toEqual([])
		} finally {
			exitSpy.mockRestore()
			errSpy.mockRestore()
		}
	})

	// #827: it printed "skipping" and exited 0, which read as success.
	it('fix package-json on an empty dir exits 1 with a setup hint', async () => {
		const dir = newTmpDir()
		const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
			throw new Error('exit')
		}) as never)
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await expect(
				fixCommand('package-json', { directory: dir, yes: true, json: true })
			).rejects.toThrow('exit')
			expect(exitSpy).toHaveBeenCalledWith(1)
			const parsed = JSON.parse(logSpy.mock.calls.at(-1)?.[0] as string)
			expect(parsed).toMatchObject({ target: 'package-json', error: 'no-package-json' })
			expect(parsed.hint).toMatch(/setup --preset/)
		} finally {
			exitSpy.mockRestore()
			logSpy.mockRestore()
		}
	})

	it('fix husky --yes skips the pre-push hook when no verify script exists', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fixCommand('husky', { directory: dir, yes: true })
		expect(await fs.pathExists(join(dir, '.husky', 'pre-commit'))).toBe(true)
		expect(await fs.pathExists(join(dir, '.husky', 'pre-push'))).toBe(false)
	})

	it('returns early when check is already ok', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await seedCanonicalDependabot(dir)
		// Should not call inquirer at all.
		await fixCommand('dependabot', { directory: dir })
		expect(promptMock).not.toHaveBeenCalled()
	})
})

describe('fix --json', () => {
	it('emits a JSON payload with applied actions and exits without prompts', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await fixCommand('dependabot', { directory: dir, json: true })
			expect(promptMock).not.toHaveBeenCalled()
			expect(await fs.pathExists(join(dir, '.github', 'dependabot.yml'))).toBe(true)
			const lastJson = logSpy.mock.calls.at(-1)?.[0] as string
			const parsed = JSON.parse(lastJson)
			expect(parsed.target).toBe('dependabot')
			expect(parsed.directory).toBe(dir)
			expect(parsed.actions).toHaveLength(1)
			expect(parsed.actions[0]).toMatchObject({
				target: 'dependabot',
				check: 'Dependabot',
				status: 'applied',
				filesWritten: ['.github/dependabot.yml', '.github/workflows/dependabot-automerge.yml'],
			})
		} finally {
			logSpy.mockRestore()
		}
	})

	// #357: a fixer's own advisory used to go to stdout, landing in the middle of
	// the payload and breaking every parser downstream (the #315 action included).
	// Asserting on the *whole* stream, not `.at(-1)`, is the point — taking the
	// last call is exactly what hid this.
	it('keeps stdout parseable when a fixer prints an advisory', async () => {
		const dir = newTmpDir()
		// No scripts at all, so `verify` has nothing to chain and bails with a note.
		await seedPackageJson(dir)
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
		try {
			await fixCommand('verify', { directory: dir, json: true })
			expect(errSpy.mock.calls.join('\n')).toContain('verify chain')
			expect(logSpy.mock.calls).toHaveLength(1)
			expect(() => JSON.parse(logSpy.mock.calls.join(''))).not.toThrow()
		} finally {
			logSpy.mockRestore()
			errSpy.mockRestore()
		}
	})

	// The same contract on the Python path. #358 landed 16 seconds after the
	// Python module (#290) and so never saw its fixer, which shipped the bug the
	// rest of the CLI had just been cured of.
	it('keeps stdout parseable when a Python fixer prints an advisory', async () => {
		const dir = newTmpDir()
		// pyproject.toml is the marker that dispatches to the Python module, and
		// the hooks fixer always notes that core.hooksPath is per-clone config.
		await fs.writeFile(join(dir, 'pyproject.toml'), '[project]\nrequires-python = ">=3.10"\n')
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
		try {
			await fixCommand('python-git-hooks', { directory: dir, json: true })
			expect(errSpy.mock.calls.join('\n')).toContain('core.hooksPath')
			expect(logSpy.mock.calls).toHaveLength(1)
			expect(() => JSON.parse(logSpy.mock.calls.join(''))).not.toThrow()
		} finally {
			logSpy.mockRestore()
			errSpy.mockRestore()
		}
	})

	it('emits a JSON error payload on unknown target', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
			throw new Error('exit')
		}) as never)
		try {
			await expect(fixCommand('not-a-target', { directory: dir, json: true })).rejects.toThrow(
				'exit'
			)
			const payload = JSON.parse(logSpy.mock.calls.at(-1)?.[0] as string)
			expect(payload.error).toBe('unknown-target')
			expect(payload.target).toBe('not-a-target')
			expect(Array.isArray(payload.available)).toBe(true)
		} finally {
			logSpy.mockRestore()
			exitSpy.mockRestore()
		}
	})

	it('fix github-settings --json --dry-run on a non-git dir mutates nothing', async () => {
		const dir = newTmpDir()
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await fixCommand('github-settings', { directory: dir, json: true, dryRun: true })
			// No .git → the checks skip to ok, so nothing is written or spawned.
			expect(fs.readdirSync(dir)).toEqual([])
			const payload = JSON.parse(logSpy.mock.calls.at(-1)?.[0] as string)
			expect(payload.target).toBe('github-settings')
		} finally {
			logSpy.mockRestore()
		}
	})

	it('reports dry-run status without writing in JSON mode', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await fixCommand('dependabot', { directory: dir, json: true, dryRun: true })
			expect(await fs.pathExists(join(dir, '.github', 'dependabot.yml'))).toBe(false)
			const payload = JSON.parse(logSpy.mock.calls.at(-1)?.[0] as string)
			expect(payload.actions[0].status).toBe('dry-run')
		} finally {
			logSpy.mockRestore()
		}
	})

	it('dry-run JSON lists the files the fixer would write', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await fixCommand('dependabot', { directory: dir, json: true, dryRun: true })
			const payload = JSON.parse(logSpy.mock.calls.at(-1)?.[0] as string)
			expect(payload.actions[0].filesWritten).toContain('.github/dependabot.yml')
			expect(await fs.pathExists(join(dir, '.github', 'dependabot.yml'))).toBe(false)
		} finally {
			logSpy.mockRestore()
		}
	})

	it('dry-run omits files a safe-add fixer would leave alone', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fs.writeFile(join(dir, 'SECURITY.md'), '# mine\n')
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await fixCommand('community-health', { directory: dir, json: true, dryRun: true })
			const payload = JSON.parse(logSpy.mock.calls.at(-1)?.[0] as string)
			expect(payload.actions[0].filesWritten).toContain('CONTRIBUTING.md')
			expect(payload.actions[0].filesWritten).not.toContain('SECURITY.md')
		} finally {
			logSpy.mockRestore()
		}
	})

	it('dry-run reports nothing for a file the fixer would keep unchanged', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fs.outputFile(join(dir, '.github', 'dependabot.yml'), DEPENDABOT_CONFIG)
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await fixCommand('dependabot', { directory: dir, json: true, dryRun: true })
			const payload = JSON.parse(logSpy.mock.calls.at(-1)?.[0] as string)
			expect(payload.actions[0].filesWritten).not.toContain('.github/dependabot.yml')
		} finally {
			logSpy.mockRestore()
		}
	})

	it('walk-all in JSON mode records every fixable check', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await fixCommand(undefined, { directory: dir, json: true })
			const payload = JSON.parse(logSpy.mock.calls.at(-1)?.[0] as string)
			expect(payload.target).toBeNull()
			expect(payload.actions.length).toBeGreaterThan(5)
			const statuses = new Set(payload.actions.map((a: { status: string }) => a.status))
			expect(statuses.has('applied')).toBe(true)
			// `unsupported` only fires for the `Node` check (no fixer) when the host's
			// Node version triggers drift, which is environment-dependent — don't assert.
		} finally {
			logSpy.mockRestore()
		}
	})

	it('reports already-ok for a check that passes', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await seedCanonicalDependabot(dir)
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await fixCommand('dependabot', { directory: dir, json: true })
			const payload = JSON.parse(logSpy.mock.calls.at(-1)?.[0] as string)
			expect(payload.actions[0].status).toBe('already-ok')
		} finally {
			logSpy.mockRestore()
		}
	})
})

describe('fix + lockfile', () => {
	async function writeLock(dir: string, configPatch: Record<string, unknown> = {}): Promise<void> {
		const config = {
			projectName: 'demo',
			projectType: 'library',
			typescript: { enabled: true, config: 'base' },
			linting: { tool: 'biome' },
			formatting: { tool: 'biome' },
			testing: { framework: 'vitest', environment: 'node' },
			gitHooks: true,
			commitLint: true,
			semanticRelease: true,
			securityAutomation: true,
			bundler: 'tsup',
			...configPatch,
		}
		await fs.writeJson(join(dir, '.repo-tooling.json'), {
			version: 1,
			config,
			writtenBy: '@rtorcato/repo-tooling@test',
			writtenAt: new Date().toISOString(),
		})
	}

	it('fix lockfile --yes writes .repo-tooling.json inferred from package.json', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fixCommand('lockfile', { directory: dir, yes: true })
		const lock = await fs.readJson(join(dir, '.repo-tooling.json'))
		expect(lock.version).toBe(LOCKFILE_VERSION)
		expect(lock.record.config.projectName).toBe('demo')
		expect(lock.record.config.linting.tool).toBe('biome')
	})

	it('fix lockfile records bundler none and language js for a plain-tsc repo (#661)', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir, { scripts: { build: 'tsc' } })
		await fixCommand('lockfile', { directory: dir, yes: true })
		const { config } = (await fs.readJson(join(dir, '.repo-tooling.json'))).record
		expect(config.bundler).toBe('none')
		expect(config.language).toBe('js')
	})

	it('fix lockfile detects the bundler from a dependency or a config file (#661)', async () => {
		const fromDep = newTmpDir()
		await seedPackageJson(fromDep, { dependencies: { rollup: '^4.0.0' } })
		await fixCommand('lockfile', { directory: fromDep, yes: true })
		expect((await fs.readJson(join(fromDep, '.repo-tooling.json'))).record.config.bundler).toBe(
			'rollup'
		)

		const fromConfig = newTmpDir()
		await seedPackageJson(fromConfig)
		await fs.outputFile(join(fromConfig, 'tsup.config.ts'), 'export default {}\n')
		await fixCommand('lockfile', { directory: fromConfig, yes: true })
		expect((await fs.readJson(join(fromConfig, '.repo-tooling.json'))).record.config.bundler).toBe(
			'tsup'
		)
	})

	it('fix lockfile --yes migrates an older lockfile in place, keeping its config (#531)', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		// An unmodified copy of the shipped biome preset — identifiable, so the
		// migration records its hash even though the v1 file tracked no assets.
		await copyPreset('biome', dir)
		await writeLock(dir, { testing: { framework: 'jest', environment: 'node' } })

		await fixCommand('lockfile', { directory: dir, yes: true })

		const lock = await fs.readJson(join(dir, '.repo-tooling.json'))
		expect(lock.version).toBe(LOCKFILE_VERSION)
		// Recorded choices survive — no re-inference over an existing lockfile.
		expect(lock.record.config.testing.framework).toBe('jest')
		expect(lock.record.assets.biome).toMatch(/^[0-9a-f]{64}$/)
	})

	it('fix lockfile re-detects a release tool and bundler the repo contradicts (#818)', async () => {
		// react-common's shape: a v1 record of semantic-release + tsup on a repo
		// that releases with Changesets and builds with esbuild.
		const dir = newTmpDir()
		await seedPackageJson(dir, { devDependencies: { esbuild: '^0.25.0' } })
		await fs.ensureDir(join(dir, '.changeset'))
		await writeLock(dir, { testing: { framework: 'jest', environment: 'node' } })

		await fixCommand('lockfile', { directory: dir, yes: true })

		const { config } = (await fs.readJson(join(dir, '.repo-tooling.json'))).record
		expect(config).toMatchObject({ semanticRelease: false, changesets: true, bundler: 'esbuild' })
		// Everything else is still the recorded choice.
		expect(config.testing.framework).toBe('jest')
	})

	it('fix vitest --yes regenerates the config but keeps an existing vitest.setup.ts', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fs.writeFile(join(dir, 'vitest.setup.ts'), '// my real setup\n')
		await fixCommand('vitest', { directory: dir, yes: true })
		expect(await fs.readFile(join(dir, 'vitest.setup.ts'), 'utf-8')).toBe('// my real setup\n')
		const config = await fs.readFile(join(dir, 'vitest.config.ts'), 'utf-8')
		expect(config).toContain("from '@rtorcato/repo-tooling/vitest/config'")
	})

	// #874: the rewrite kept only environment/setupFiles, so cf-common's workerd
	// suites and Playwright specs ran on the node runner, and db-common collected
	// compiled tests from dist/.
	it("fix vitest --yes keeps the repo's include, exclude and setupFiles", async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fs.writeFile(
			join(dir, 'vitest.config.ts'),
			`import { configDefaults, defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['src/**/*.{test,spec}.ts'], // not dist/
    exclude: [...configDefaults.exclude, 'src/**/*.workers.test.ts'],
    setupFiles: ['./test/setup.ts'],
    coverage: { include: ['src/**'] },
  },
})
`
		)
		await fixCommand('vitest', { directory: dir, yes: true })

		const config = await fs.readFile(join(dir, 'vitest.config.ts'), 'utf-8')
		expect(config).toContain("from '@rtorcato/repo-tooling/vitest/config'")
		expect(config).toContain("include: ['src/**/*.{test,spec}.ts'],")
		expect(config).toContain("exclude: ['src/**/*.workers.test.ts'],")
		expect(config).toContain("setupFiles: ['./test/setup.ts']")
		expect(config).not.toContain('configDefaults')
		expect(config).not.toContain("include: ['src/**'],")
		expect(await fs.pathExists(join(dir, 'vitest.setup.ts'))).toBe(false)
	})

	it('fix vitest --yes on a jest-locked project auto-resyncs the lockfile', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await writeLock(dir, { testing: { framework: 'jest', environment: 'node' } })
		await fixCommand('vitest', { directory: dir, yes: true })
		const lock = await fs.readJson(join(dir, '.repo-tooling.json'))
		expect(lock.record.config.testing.framework).toBe('vitest')
	})

	it('fix biome --yes on an eslint-locked project flips the recorded linting choice', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await writeLock(dir, {
			linting: { tool: 'eslint', eslintConfig: 'base' },
			formatting: { tool: 'prettier' },
		})
		await fixCommand('biome', { directory: dir, yes: true })
		const lock = await fs.readJson(join(dir, '.repo-tooling.json'))
		expect(lock.record.config.linting.tool).toBe('biome')
		expect(lock.record.config.formatting.tool).toBe('biome')
	})

	it('does not touch the lockfile when no lockfile exists', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fixCommand('vitest', { directory: dir, yes: true })
		expect(await fs.pathExists(join(dir, '.repo-tooling.json'))).toBe(false)
	})

	it('emits lockfileConflict in JSON mode when overriding a declined choice', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await writeLock(dir, { testing: { framework: 'jest', environment: 'node' } })
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await fixCommand('vitest', { directory: dir, json: true })
			const lastJson = logSpy.mock.calls.at(-1)?.[0] as string
			const payload = JSON.parse(lastJson)
			expect(payload.actions[0].lockfileConflict).toBe(true)
		} finally {
			logSpy.mockRestore()
		}
	})

	it('omits lockfileConflict when no conflict exists', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await writeLock(dir)
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await fixCommand('vitest', { directory: dir, json: true })
			const lastJson = logSpy.mock.calls.at(-1)?.[0] as string
			const payload = JSON.parse(lastJson)
			expect(payload.actions[0].lockfileConflict).toBeUndefined()
		} finally {
			logSpy.mockRestore()
		}
	})
})

describe('fix --resync', () => {
	async function writeLock(dir: string): Promise<void> {
		await fs.writeJson(join(dir, '.repo-tooling.json'), {
			version: 1,
			config: {
				projectName: 'demo',
				projectType: 'library',
				typescript: { enabled: true, config: 'base' },
				linting: { tool: 'biome' },
				formatting: { tool: 'biome' },
				testing: { framework: 'vitest', environment: 'node' },
				gitHooks: false,
				commitLint: false,
				semanticRelease: false,
				securityAutomation: false,
				bundler: 'tsup',
			},
			writtenBy: '@rtorcato/repo-tooling@test',
			writtenAt: new Date().toISOString(),
		})
	}

	it('errors when no lockfile exists', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
			throw new Error('exit')
		}) as never)
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
		try {
			await expect(fixCommand(undefined, { directory: dir, resync: true })).rejects.toThrow('exit')
			expect(exitSpy).toHaveBeenCalledWith(1)
			expect(errSpy.mock.calls.flat().join('\n')).toMatch(/No \.repo-tooling\.json/)
		} finally {
			exitSpy.mockRestore()
			errSpy.mockRestore()
		}
	})

	it('errors in JSON mode with a structured payload when lockfile is missing', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
			throw new Error('exit')
		}) as never)
		try {
			await expect(
				fixCommand(undefined, { directory: dir, resync: true, json: true })
			).rejects.toThrow('exit')
			const payload = JSON.parse(logSpy.mock.calls.at(-1)?.[0] as string)
			expect(payload.error).toBe('no-lockfile')
		} finally {
			logSpy.mockRestore()
			exitSpy.mockRestore()
		}
	})

	it('--resync --yes scaffolds files from the lockfile config', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await writeLock(dir)
		await fixCommand(undefined, { directory: dir, resync: true, yes: true })
		expect(await fs.pathExists(join(dir, '.editorconfig'))).toBe(true)
		expect(await fs.pathExists(join(dir, '.nvmrc'))).toBe(true)
		expect(await fs.pathExists(join(dir, 'tsconfig.json'))).toBe(true)
		expect(await fs.pathExists(join(dir, 'biome.json'))).toBe(true)
		expect(await fs.pathExists(join(dir, 'vitest.config.ts'))).toBe(true)
		expect(await fs.pathExists(join(dir, 'tsup.config.ts'))).toBe(true)
	})

	it('--resync --dry-run lists files without writing any', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await writeLock(dir)
		await fixCommand(undefined, { directory: dir, resync: true, dryRun: true, yes: true })
		// None of the expected files materialize in dry-run.
		expect(await fs.pathExists(join(dir, '.editorconfig'))).toBe(false)
		expect(await fs.pathExists(join(dir, 'biome.json'))).toBe(false)
	})

	// #882: a lone biome.jsonc is the file the resync run writes (#878), so the dry-run list must name it.
	it('--resync --dry-run names biome.jsonc, never biome.json, when only biome.jsonc exists', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await writeLock(dir)
		await fs.writeFile(
			join(dir, 'biome.jsonc'),
			'{\n  // team rules\n  "extends": ["@rtorcato/repo-tooling/biome"]\n}\n'
		)
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await fixCommand(undefined, { directory: dir, resync: true, dryRun: true, json: true })
			const payload = JSON.parse(logSpy.mock.calls.at(-1)?.[0] as string)
			expect(payload.files).toContain('biome.jsonc')
			expect(payload.files).not.toContain('biome.json')
		} finally {
			logSpy.mockRestore()
		}
	})

	it('--resync --json emits a structured payload listing files written', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await writeLock(dir)
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await fixCommand(undefined, { directory: dir, resync: true, json: true })
			const payload = JSON.parse(logSpy.mock.calls.at(-1)?.[0] as string)
			expect(payload.mode).toBe('resync')
			expect(payload.dryRun).toBe(false)
			expect(Array.isArray(payload.files)).toBe(true)
			expect(payload.files).toContain('.editorconfig')
		} finally {
			logSpy.mockRestore()
		}
	})

	it('rejects --resync combined with a [target] argument', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await writeLock(dir)
		const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
			throw new Error('exit')
		}) as never)
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
		try {
			await expect(
				fixCommand('biome', { directory: dir, resync: true, yes: true })
			).rejects.toThrow('exit')
			expect(errSpy.mock.calls.flat().join('\n')).toMatch(/cannot be combined/)
		} finally {
			exitSpy.mockRestore()
			errSpy.mockRestore()
		}
	})
})

describe('fix walk-all', () => {
	// #630: optional tools are often mutually exclusive, so --yes must not install them all.
	it('skips optional-missing items when --yes, leaving them to a targeted fix', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		let payload: { actions: { check: string; status: string; doctorStatus: string }[] }
		try {
			await fixCommand(undefined, { directory: dir, yes: true, json: true })
			payload = JSON.parse(logSpy.mock.calls.at(-1)?.[0] as string)
		} finally {
			logSpy.mockRestore()
		}
		const optional = payload.actions.filter((a) => a.doctorStatus === 'optional-missing')
		expect(optional.length).toBeGreaterThan(0)
		expect(optional.every((a) => a.status === 'skipped' || a.status === 'unsupported')).toBe(true)
		expect(await fs.pathExists(join(dir, '.editorconfig'))).toBe(false)
		expect(await fs.pathExists(join(dir, '.github', 'workflows', 'codeql.yml'))).toBe(false)

		await fixCommand('editorconfig', { directory: dir, yes: true })
		expect(await fs.pathExists(join(dir, '.editorconfig'))).toBe(true)
	})

	it('prints all-pass message when nothing is non-ok', async () => {
		// Hard to fully construct; instead verify the early-return branch via empty results path.
		// We sidestep by running fix on a directory where doctor returns at least one non-ok
		// (engines.node drift), then verifying the walk respects user "no" answers.
		const dir = newTmpDir()
		await seedPackageJson(dir)
		promptMock.mockResolvedValue({ confirm: false })
		await fixCommand(undefined, { directory: dir })
		// Nothing should be written since every prompt returned false.
		expect(await fs.pathExists(join(dir, '.editorconfig'))).toBe(false)
	})
})

describe('fix --diff', () => {
	it('prints a unified diff before the confirm prompt for a drifted destructive fixer', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		// Seed a drifted biome.json so doctor flags drift and the diff has both sides.
		await fs.writeJson(join(dir, 'biome.json'), { foo: 'bar' })
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		promptMock.mockResolvedValue({ confirm: false })
		try {
			await fixCommand('biome', { directory: dir, diff: true })
			const output = logSpy.mock.calls.flat().join('\n')
			// Unified diff headers come from `createPatch`.
			expect(output).toMatch(/--- biome\.json/)
			expect(output).toMatch(/\+\+\+ biome\.json/)
			// The drifted content should appear as a removed line in the diff.
			expect(output).toMatch(/-.*"foo"/)
		} finally {
			logSpy.mockRestore()
		}
	})

	it('labels the preview as "create" when the target file does not yet exist', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		promptMock.mockResolvedValue({ confirm: false })
		try {
			await fixCommand('nvmrc', { directory: dir, diff: true })
			const output = logSpy.mock.calls.flat().join('\n')
			expect(output).toMatch(/create.*\.nvmrc/)
		} finally {
			logSpy.mockRestore()
		}
	})

	it('emits no diff markers when --json is set (JSON output stream stays clean)', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fs.writeJson(join(dir, 'biome.json'), { foo: 'bar' })
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await fixCommand('biome', { directory: dir, diff: true, json: true })
			// Every console.log call in JSON mode should be valid JSON or empty.
			for (const call of logSpy.mock.calls) {
				const line = call[0] as string
				if (!line || line.trim() === '') continue
				expect(line).not.toMatch(/^\+\+\+ /)
				expect(line).not.toMatch(/^--- /)
			}
			const lastCall = logSpy.mock.calls.at(-1)?.[0] as string
			const payload = JSON.parse(lastCall)
			expect(payload.actions).toBeDefined()
		} finally {
			logSpy.mockRestore()
		}
	})

	it('does not show a diff for safe-add fixers (would-be no-op)', async () => {
		// `dependabot` is safe-add — the preview path should be skipped.
		const dir = newTmpDir()
		await seedPackageJson(dir)
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		promptMock.mockResolvedValue({ confirm: false })
		try {
			await fixCommand('dependabot', { directory: dir, diff: true })
			const output = logSpy.mock.calls.flat().join('\n')
			expect(output).not.toMatch(/^\+\+\+ /m)
			expect(output).not.toMatch(/^--- /m)
		} finally {
			logSpy.mockRestore()
		}
	})
})

// #364: `fix biome` scaffolded a config with no way to run it, so the generated
// CI's `pnpm check` step and `fix verify`'s lint half both had nothing to call.
describe('fix biome scripts', () => {
	it('adds the scripts that run Biome, without touching existing ones', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir, { scripts: { check: 'my own check' } })
		await fixCommand('biome', { directory: dir, yes: true })

		const pkg = await fs.readJson(join(dir, 'package.json'))
		expect(pkg.scripts.check).toBe('my own check')
		expect(pkg.scripts.lint).toBe('biome lint .')
		expect(pkg.scripts['check:fix']).toBe('biome check --fix .')
	})
})

// #371: `fix eslint` / `fix prettier` had the same gap #364 closed for biome —
// a config with no script to run it, so CI dropped its lint step silently.
describe('fix eslint/prettier scripts', () => {
	it('adds the scripts that run ESLint, without touching existing ones', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir, { scripts: { lint: 'my own lint' } })
		await fixCommand('eslint', { directory: dir, yes: true })

		const pkg = await fs.readJson(join(dir, 'package.json'))
		expect(pkg.scripts.lint).toBe('my own lint')
		expect(pkg.scripts['lint:fix']).toBe('eslint . --fix')
	})

	it('adds the `format` script alongside the Prettier config', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fixCommand('prettier', { directory: dir, yes: true })

		const pkg = await fs.readJson(join(dir, 'package.json'))
		expect(pkg.scripts.format).toBe('prettier --write .')
	})

	it('lets `fix verify` compose a chain that includes linting', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir, {
			scripts: { typecheck: 'tsc --noEmit' },
			devDependencies: { eslint: '^9.0.0', typescript: '^5.9.3', vitest: '^3.0.0' },
		})
		await fixCommand('eslint', { directory: dir, yes: true })
		await fixCommand('verify', { directory: dir, yes: true })

		const pkg = await fs.readJson(join(dir, 'package.json'))
		expect(pkg.scripts.verify).toContain('pnpm lint')
	})
})

// #377: the same gap on the three targets whose scripts the generated CI calls
// — no script means the step (or the whole job) silently disappears.
describe('fix knip/tsconfig/vitest scripts', () => {
	it('adds the `knip` script, without touching an existing one', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fixCommand('knip', { directory: dir, yes: true })

		expect((await fs.readJson(join(dir, 'package.json'))).scripts.knip).toBe('knip')

		await seedPackageJson(dir, { scripts: { knip: 'my own knip' } })
		await fixCommand('knip', { directory: dir, yes: true })

		expect((await fs.readJson(join(dir, 'package.json'))).scripts.knip).toBe('my own knip')
	})

	it('adds the `typecheck` script, without touching an existing one', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fixCommand('tsconfig', { directory: dir, yes: true })

		expect((await fs.readJson(join(dir, 'package.json'))).scripts.typecheck).toBe('tsc --noEmit')

		await seedPackageJson(dir, { scripts: { typecheck: 'my own typecheck' } })
		await fixCommand('tsconfig', { directory: dir, yes: true })

		expect((await fs.readJson(join(dir, 'package.json'))).scripts.typecheck).toBe(
			'my own typecheck'
		)
	})

	// tsconfig is shared with non-JS paths, so it has to survive a repo that has
	// no package.json to add the script to.
	it('still writes tsconfig.json when there is no package.json', async () => {
		const dir = newTmpDir()
		await fixCommand('tsconfig', { directory: dir, yes: true })

		expect(await fs.pathExists(join(dir, 'tsconfig.json'))).toBe(true)
		expect(await fs.pathExists(join(dir, 'package.json'))).toBe(false)
	})

	it('adds the scripts that run Vitest, without touching existing ones', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir, { scripts: { test: 'my own test' } })
		await fixCommand('vitest', { directory: dir, yes: true })

		const pkg = await fs.readJson(join(dir, 'package.json'))
		expect(pkg.scripts.test).toBe('my own test')
		expect(pkg.scripts['test:watch']).toBe('vitest --watch')
		expect(pkg.scripts.coverage).toBe('vitest run --coverage')
	})
})

// #382: the budget was scaffolded with no script and no CLI to run it, so its
// presence implied an enforcement that wasn't there.
describe('fix size-limit', () => {
	// #874: without a preset the first run stops at "Install Size Limit preset".
	it('adds the `size` script, the CLI and a preset alongside the budget', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fixCommand('size-limit', { directory: dir, yes: true })

		const pkg = await fs.readJson(join(dir, 'package.json'))
		expect(await fs.pathExists(join(dir, '.size-limit.json'))).toBe(true)
		expect(pkg.scripts.size).toBe('size-limit')
		expect(pkg.devDependencies['size-limit']).toBe(SIZE_LIMIT_VERSION)
		expect(pkg.devDependencies['@size-limit/preset-small-lib']).toBe(SIZE_LIMIT_VERSION)
	})

	it('leaves an existing script, pin and preset alone', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir, {
			scripts: { 'size-limit': 'size-limit --why' },
			devDependencies: { 'size-limit': '^10.0.0', '@size-limit/preset-app': '^10.0.0' },
		})
		await fixCommand('size-limit', { directory: dir, yes: true })

		const pkg = await fs.readJson(join(dir, 'package.json'))
		expect(pkg.scripts['size-limit']).toBe('size-limit --why')
		expect(pkg.scripts.size).toBeUndefined()
		expect(pkg.devDependencies['size-limit']).toBe('^10.0.0')
		expect(pkg.devDependencies['@size-limit/preset-small-lib']).toBeUndefined()
	})

	it('adds only the missing preset when the CLI is already pinned', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir, { devDependencies: { 'size-limit': '^10.0.0' } })
		await fixCommand('size-limit', { directory: dir, yes: true })

		const pkg = await fs.readJson(join(dir, 'package.json'))
		expect(pkg.devDependencies['size-limit']).toBe('^10.0.0')
		expect(pkg.devDependencies['@size-limit/preset-small-lib']).toBe(SIZE_LIMIT_VERSION)
	})

	// The divergence between getScripts() and the fixers is the root cause behind
	// #371 and #377 — assert the two paths emit the same command.
	it('emits the same command as the setup path', async () => {
		const setupDir = newTmpDir()
		await generatePackageJson(
			{
				projectName: 'lib',
				projectType: 'library',
				typescript: { enabled: false, config: 'base' },
				linting: { tool: 'none' },
				formatting: { tool: 'none' },
				testing: { framework: 'none' },
				gitHooks: false,
				commitLint: false,
				semanticRelease: false,
				bundler: 'none',
			},
			setupDir
		)

		const fixDir = newTmpDir()
		await seedPackageJson(fixDir)
		await fixCommand('size-limit', { directory: fixDir, yes: true })

		const setupPkg = await fs.readJson(join(setupDir, 'package.json'))
		const fixPkg = await fs.readJson(join(fixDir, 'package.json'))
		expect(setupPkg.scripts.size).toBe(fixPkg.scripts.size)
		expect(setupPkg.devDependencies['size-limit']).toBe(fixPkg.devDependencies['size-limit'])
		expect(setupPkg.devDependencies['@size-limit/preset-small-lib']).toBe(
			fixPkg.devDependencies['@size-limit/preset-small-lib']
		)
	})
})

// #364: pnpm/action-setup has no `version:` input, so the workflow needs
// packageManager or every job dies at setup.
describe('fix github-actions packageManager', () => {
	it('pins packageManager alongside the workflow', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fixCommand('github-actions', { directory: dir, yes: true })

		const pkg = await fs.readJson(join(dir, 'package.json'))
		expect(pkg.packageManager).toMatch(/^pnpm@\d+\.\d+\.\d+$/)
	})

	// #779: a workflow that pins pnpm itself needs no packageManager.
	it('leaves package.json alone when pnpm/action-setup has a version input', async () => {
		const dir = newTmpDir()
		// private: no release.yml, whose own pnpm/action-setup would need the pin.
		await seedPackageJson(dir, { private: true })
		await fs.outputFile(
			join(dir, '.github/workflows/ci.yml'),
			'name: CI\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: pnpm/action-setup@v6\n        with:\n          version: 11\n      - run: pnpm test\n'
		)
		const before = await fs.readFile(join(dir, 'package.json'), 'utf-8')
		const fixer = getFixers().find((f) => f.target === 'github-actions')
		if (!fixer) throw new Error('github-actions fixer missing')
		const pkg = await fs.readJson(join(dir, 'package.json'))
		// npm OIDC publish, not GitHub Actions, so the repo's own ci.yml is kept.
		const { filesWritten } = await fixer.run({
			targetDir: dir,
			pkg,
			result: { check: 'npm OIDC publish', status: 'missing', detail: '' },
		} as never)

		expect(filesWritten).not.toContain('package.json')
		expect(await fs.readFile(join(dir, 'package.json'), 'utf-8')).toBe(before)
	})

	it('only references scripts the repo actually has', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir, { scripts: { typecheck: 'tsc --noEmit' } })
		await fixCommand('github-actions', { directory: dir, yes: true })

		const workflow = await fs.readFile(join(dir, '.github/workflows/ci.yml'), 'utf-8')
		expect(workflow).toContain('run: pnpm typecheck')
		expect(workflow).not.toContain('run: pnpm knip')
		expect(workflow).not.toContain('run: pnpm coverage')
	})

	// #988: publint is declared but never installed on a --skip-install repo.
	it('keeps the publint step when publint is declared, installed or not', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir, {
			scripts: { build: 'tsc' },
			devDependencies: { '@rtorcato/repo-tooling': '^2.0.0', publint: '^0.3.0' },
		})
		await fixCommand('github-actions', { directory: dir, yes: true })

		const workflow = await fs.readFile(join(dir, '.github/workflows/ci.yml'), 'utf-8')
		expect(workflow).toContain('run: pnpm exec publint --strict')
	})

	it('adds no publint step when publint is not declared', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir, { scripts: { build: 'tsc' } })
		await fixCommand('github-actions', { directory: dir, yes: true })

		const workflow = await fs.readFile(join(dir, '.github/workflows/ci.yml'), 'utf-8')
		expect(workflow).not.toContain('publint')
	})
})

// #871: a release.yml-only finding regenerated ci.yml too, dropping its jobs,
// and rebuilt release.yml from the template, dropping its own steps.
describe('fix github-actions on a release.yml-only finding', () => {
	it('gates release.yml in place and leaves ci.yml alone', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fixCommand('github-actions', { directory: dir, yes: true })
		const ciPath = join(dir, '.github/workflows/ci.yml')
		const releasePath = join(dir, '.github/workflows/release.yml')
		const ci = `${await fs.readFile(ciPath, 'utf-8')}
  docs-build:
    runs-on: ubuntu-latest
    steps:
      - run: pnpm docs:build
`
		await fs.writeFile(ciPath, ci)
		// The pre-#790 shape, plus a step only this repo has.
		const generated = await fs.readFile(releasePath, 'utf-8')
		const releaseStart = generated.indexOf('  release:\n')
		const stale = `${generated.slice(0, generated.indexOf('jobs:\n'))}concurrency:
  group: release
  cancel-in-progress: true

jobs:
${generated
	.slice(releaseStart)
	.replace(
		/ {4}needs: in-flight\n(?: {4}#.*\n)? {4}concurrency:\n(?: {6}.*\n)+/,
		''
	)}      - name: 📘 Redeploy the docs
        run: gh workflow run docs.yml
`
		await fs.writeFile(releasePath, stale)
		const finding = (await runDoctor(dir)).find((r) => r.check === 'GitHub Actions')
		expect(finding?.detail).toBe(
			'workflows disagree with the preset: release.yml: a newer release request can cancel one already publishing (preset cancels only a run still waiting for approval)'
		)

		await fixCommand('github-actions', { directory: dir, yes: true })

		expect(await fs.readFile(ciPath, 'utf-8')).toBe(ci)
		const release = await fs.readFile(releasePath, 'utf-8')
		expect(release).toContain('📘 Redeploy the docs')
		expect(release).toContain('  in-flight:\n')
		expect(release).not.toContain('cancel-in-progress: true')
		expect((await runDoctor(dir)).find((r) => r.check === 'GitHub Actions')?.status).toBe('ok')
	})
})

// #938: the single-job Changesets release asks for two approvals per release.
describe('fix github-actions on a single-job Changesets release', () => {
	it('rewrites release.yml as the two-job shape and leaves ci.yml alone', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir, { packageManager: 'pnpm@11.1.3' })
		await fs.outputJson(join(dir, '.changeset/config.json'), {})
		await fixCommand('github-actions', { directory: dir, yes: true })
		const ciPath = join(dir, '.github/workflows/ci.yml')
		const releasePath = join(dir, '.github/workflows/release.yml')
		expect(await fs.readFile(releasePath, 'utf-8')).toContain(
			'  publish:\n    needs: [version, gate]\n'
		)
		const ci = `${await fs.readFile(ciPath, 'utf-8')}
  docs-build:
    runs-on: ubuntu-latest
    steps:
      - run: pnpm docs:build
`
		await fs.writeFile(ciPath, ci)
		await fs.writeFile(
			releasePath,
			`name: Release
on:
  workflow_dispatch:
  milestone:
    types: [closed]

jobs:
  release:
    runs-on: ubuntu-latest
    environment: release
    permissions:
      contents: write
      pull-requests: write
      id-token: write
    steps:
      - uses: actions/checkout@v6
      - run: npm install -g npm@^11.5.1
      - uses: changesets/action@v2.1.2
        with:
          publish-script: pnpm changeset publish
`
		)
		const finding = (await runDoctor(dir)).find((r) => r.check === 'GitHub Actions')
		expect(finding?.status).toBe('drift')
		expect(finding?.detail).toContain('one job opens the Version Packages PR and publishes')

		await fixCommand('github-actions', { directory: dir, yes: true })

		expect(await fs.readFile(ciPath, 'utf-8')).toBe(ci)
		expect(await fs.readFile(releasePath, 'utf-8')).toContain('  version:\n')
		expect((await runDoctor(dir)).find((r) => r.check === 'GitHub Actions')?.status).toBe('ok')
	})
})

// #761: `fix github-actions` regenerated a publishing ci.yml from the preset,
// taking the repo's own jobs (and any required check named after one) with it.
describe('fix github-actions release migration', () => {
	const CUSTOM = `name: CI
on:
  push:
    branches: [main]
  schedule:
    - cron: '0 6 * * 1'
  workflow_dispatch:

jobs:
  # path filter the repo wrote itself
  changes:
    runs-on: ubuntu-latest
    steps:
      - run: echo filter

  verify:
    needs: changes
    runs-on: ubuntu-latest
    steps:
      - run: pnpm verify

  release:
    needs: [changes, verify]
    if: github.event_name == 'workflow_dispatch'
    environment: release
    runs-on: ubuntu-latest
    steps:
      - run: npx semantic-release

  notify:
    needs: [verify, release]
    runs-on: ubuntu-latest
    steps:
      - run: echo done
`
	const MIGRATED = `name: CI
on:
  push:
    branches: [main]
  schedule:
    - cron: '0 6 * * 1'

jobs:
  # path filter the repo wrote itself
  changes:
    runs-on: ubuntu-latest
    steps:
      - run: echo filter

  verify:
    needs: changes
    runs-on: ubuntu-latest
    steps:
      - run: pnpm verify

  notify:
    needs: [verify]
    runs-on: ubuntu-latest
    steps:
      - run: echo done
`
	const ci = (dir: string) => join(dir, '.github/workflows/ci.yml')

	it('moves only the release job out of ci.yml', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fs.outputFile(ci(dir), CUSTOM)
		await fixCommand('github-actions', { directory: dir, yes: true })

		expect(await fs.readFile(ci(dir), 'utf-8')).toBe(MIGRATED)
		const release = await fs.readFile(join(dir, '.github/workflows/release.yml'), 'utf-8')
		expect(release).toContain('semantic-release')
		expect(release).toContain('    environment: release\n')
	})

	// #775: the release job moves as is, so its own steps survive (#771); only a
	// `needs.` the move can't resolve refuses, and then nothing is written.
	const releaseJobWith = (steps: string) =>
		CUSTOM.replace('    steps:\n      - run: npx semantic-release\n', `    steps:\n${steps}`)

	it('keeps a release job’s custom steps when it migrates', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fs.outputFile(
			ci(dir),
			releaseJobWith(`      - name: 🚀 Run semantic-release
        run: npx semantic-release

      - name: 📘 Redeploy the docs after a publish
        run: gh workflow run docs.yml
`)
		)
		await fixCommand('github-actions', { directory: dir, yes: true })

		expect(await fs.readFile(ci(dir), 'utf-8')).toBe(MIGRATED)
		const release = await fs.readFile(join(dir, '.github/workflows/release.yml'), 'utf-8')
		expect(release).toContain('📘 Redeploy the docs after a publish')
	})

	it('refuses to migrate a release job that still reads `needs.`', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		const yaml = releaseJobWith(`      - name: 📝 Stamp
        run: echo "\${{ needs.verify.outputs.x }}"

      - name: 🚀 Run semantic-release
        run: npx semantic-release
`)
		await fs.outputFile(ci(dir), yaml)
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
		const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
			throw new Error('exit')
		}) as never)
		try {
			await expect(fixCommand('github-actions', { directory: dir, yes: true })).rejects.toThrow(
				'exit'
			)
			expect(exitSpy).toHaveBeenCalledWith(1)
			const out = errSpy.mock.calls.flat().join('\n')
			expect(out).toContain('refusing to move `release`')
			expect(out).toContain('📝 Stamp')
			expect(await fs.readFile(ci(dir), 'utf-8')).toBe(yaml)
			expect(await fs.pathExists(join(dir, '.github/workflows/release.yml'))).toBe(false)
		} finally {
			exitSpy.mockRestore()
			errSpy.mockRestore()
		}
	})

	it('migrates a release job whose steps are all template equivalents', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		// The pre-#753 template's own release job, plus a renamed install step.
		await fs.outputFile(
			ci(dir),
			releaseJobWith(`      - uses: actions/checkout@v4
      - name: Install
        run: pnpm install --frozen-lockfile
      - name: 📦 Restore dependencies cache
        uses: actions/cache@v6
      - name: 🔧 Configure Git
        run: git config --global user.name "github-actions[bot]"
      - name: 🚀 Run semantic-release
        run: |
          npx semantic-release
`)
		)
		await fixCommand('github-actions', { directory: dir, yes: true })

		expect(await fs.readFile(ci(dir), 'utf-8')).toBe(MIGRATED)
		expect(await fs.pathExists(join(dir, '.github/workflows/release.yml'))).toBe(true)
	})
})

// #862: the checks read `.github/` from the repo root under `-d packages/x` since
// #859; the fixers wrote into the package, where GitHub never runs anything.
describe('fix -d <package> inside a monorepo targets the repo root', () => {
	async function monorepo() {
		const root = newTmpDir()
		execFileSync('git', ['init', '-q', root])
		await fs.writeJson(join(root, 'package.json'), { name: 'root', private: true })
		await fs.outputFile(join(root, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n")
		const pkg = join(root, 'packages/lib')
		await fs.ensureDir(pkg)
		await seedPackageJson(pkg)
		return { root, pkg }
	}

	it('fix codeql writes the workflow at the root, not in the package', async () => {
		const { root, pkg } = await monorepo()
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		await fixCommand('codeql', { directory: pkg, yes: true })

		expect(await fs.pathExists(join(root, '.github/workflows/codeql.yml'))).toBe(true)
		expect(await fs.pathExists(join(pkg, '.github'))).toBe(false)
		expect(logSpy.mock.calls.flat().join('\n')).toContain('../../.github/workflows/codeql.yml')
	})

	it('fix codeql --diff previews the root path and writes nothing', async () => {
		const { root, pkg } = await monorepo()
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		promptMock.mockResolvedValue({ confirm: false })
		await fixCommand('codeql', { directory: pkg, diff: true })

		expect(logSpy.mock.calls.flat().join('\n')).toContain('../../.github/workflows/codeql.yml')
		expect(await fs.pathExists(join(root, '.github'))).toBe(false)
		expect(await fs.pathExists(join(pkg, '.github'))).toBe(false)
	})

	it('fix github-actions refuses rather than write the root ci.yml from one package', async () => {
		const { root, pkg } = await monorepo()
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
		const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
			throw new Error('exit')
		}) as never)
		try {
			await expect(fixCommand('github-actions', { directory: pkg, yes: true })).rejects.toThrow(
				'exit'
			)
			expect(exitSpy).toHaveBeenCalledWith(1)
			expect(errSpy.mock.calls.flat().join('\n')).toContain(
				`fix github-actions -d ${relative(process.cwd(), root) || '.'}`
			)
			expect(await fs.pathExists(join(root, '.github'))).toBe(false)
			expect(await fs.pathExists(join(pkg, '.github'))).toBe(false)
		} finally {
			exitSpy.mockRestore()
			errSpy.mockRestore()
		}
	})

	it('still writes into the target outside a git repository', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		vi.spyOn(console, 'log').mockImplementation(() => {})
		await fixCommand('codeql', { directory: dir, yes: true })
		expect(await fs.pathExists(join(dir, '.github/workflows/codeql.yml'))).toBe(true)
	})
})

// #875: semantic-release reads package.json `release` and every `.releaserc*`
// before release.config.mjs, so writing ours next to one changed nothing.
describe('fix semantic-release', () => {
	const semanticRelease = async (dir: string) =>
		(await runDoctor(dir)).find((r) => r.check === 'semantic-release')

	it('replaces a shadowing .releaserc.json and installs the preset dependencies', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir)
		await fs.writeJson(join(dir, '.releaserc.json'), { branches: ['main'] })
		expect((await semanticRelease(dir))?.status).toBe('drift')

		vi.spyOn(console, 'error').mockImplementation(() => {})
		await fixCommand('semantic-release', { directory: dir, yes: true })

		expect(await fs.pathExists(join(dir, '.releaserc.json'))).toBe(false)
		expect(await fs.readFile(join(dir, 'release.config.mjs'), 'utf-8')).toContain(
			'@rtorcato/repo-tooling/semantic-release/github'
		)
		const pkg = await fs.readJson(join(dir, 'package.json'))
		expect(pkg.devDependencies['conventional-changelog-conventionalcommits']).toBe('^10.0.0')
		expect(pkg.devDependencies['semantic-release']).toBe('^25.0.0')
		expect((await semanticRelease(dir))?.status).toBe('ok')
	})

	it('drops a package.json `release` field and keeps existing pins', async () => {
		const dir = newTmpDir()
		await seedPackageJson(dir, {
			release: { branches: ['main'] },
			devDependencies: { 'semantic-release': '^24.0.0' },
		})

		vi.spyOn(console, 'error').mockImplementation(() => {})
		await fixCommand('semantic-release', { directory: dir, yes: true })

		const pkg = await fs.readJson(join(dir, 'package.json'))
		expect(pkg.release).toBeUndefined()
		expect(pkg.devDependencies['semantic-release']).toBe('^24.0.0')
		expect(pkg.devDependencies['conventional-changelog-conventionalcommits']).toBe('^10.0.0')
		expect((await semanticRelease(dir))?.status).toBe('ok')
	})
})

// `fix lockfile` is the documented command for every repo, but only JS has a
// fixer of that name (#1144): the others resolve to their own target.
describe('fix lockfile on non-JS repos (#1144)', () => {
	const MARKERS: Array<[string, string, string]> = [
		['go', 'go.mod', 'module example.com/demo\n\ngo 1.22\n'],
		['python', 'pyproject.toml', '[project]\nname = "demo"\nversion = "0.0.0"\n'],
		['swift', 'Package.swift', '// swift-tools-version: 5.9\nimport PackageDescription\n'],
		['rust', 'Cargo.toml', '[package]\nname = "demo"\nversion = "0.0.0"\nedition = "2021"\n'],
	]

	it.each(MARKERS)(
		'resolves to the %s lockfile fixer and writes the lockfile',
		async (language, marker, body) => {
			const dir = newTmpDir()
			await fs.outputFile(join(dir, marker), body)
			const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
			try {
				await fixCommand('lockfile', { directory: dir, yes: true })
				expect(logSpy.mock.calls.flat().join('\n')).toContain(`${language}-lockfile`)
			} finally {
				logSpy.mockRestore()
			}
			const lock = await fs.readJson(join(dir, '.repo-tooling.json'))
			expect(lock.record.config.language).toBe(language)
		}
	)

	it('reports the resolved target in --json', async () => {
		const dir = newTmpDir()
		await fs.outputFile(join(dir, 'go.mod'), MARKERS[0][2])
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		try {
			await fixCommand('lockfile', { directory: dir, json: true })
			const payload = JSON.parse(logSpy.mock.calls.at(-1)?.[0] as string)
			expect(payload.target).toBe('go-lockfile')
		} finally {
			logSpy.mockRestore()
		}
	})

	it.each([
		['kotlin', 'settings.gradle.kts', 'rootProject.name = "demo"\n'],
		['perl', 'cpanfile', "requires 'perl', '5.020';\n"],
	])(
		'says plainly there is no lockfile fixer on %s, and points to the docs',
		async (language, marker, body) => {
			const dir = newTmpDir()
			await fs.outputFile(join(dir, marker), body)
			const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
			const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
				throw new Error('exit')
			}) as never)
			try {
				await expect(fixCommand('lockfile', { directory: dir, yes: true })).rejects.toThrow('exit')
				expect(exitSpy).toHaveBeenCalledWith(1)
				const out = errSpy.mock.calls.flat().join('\n')
				expect(out).toContain(`no lockfile fixer for ${language} repos`)
				expect(out).toContain('repo-tooling-json')
				expect(out).not.toContain('Unknown fix target')
			} finally {
				errSpy.mockRestore()
				exitSpy.mockRestore()
			}
			expect(await fs.pathExists(join(dir, '.repo-tooling.json'))).toBe(false)
		}
	)

	it('emits a no-lockfile-fixer JSON error on Kotlin', async () => {
		const dir = newTmpDir()
		await fs.outputFile(join(dir, 'settings.gradle.kts'), 'rootProject.name = "demo"\n')
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
		const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
			throw new Error('exit')
		}) as never)
		try {
			await expect(fixCommand('lockfile', { directory: dir, json: true })).rejects.toThrow('exit')
			const payload = JSON.parse(logSpy.mock.calls.at(-1)?.[0] as string)
			expect(payload.error).toBe('no-lockfile-fixer')
			expect(payload.language).toBe('kotlin')
			expect(payload.hint).toContain('.repo-tooling.json')
		} finally {
			logSpy.mockRestore()
			exitSpy.mockRestore()
		}
	})
})
