import path from 'node:path'
import fs from 'fs-extra'
import { describe, expect, it } from 'vitest'
import { PINS, pinActions } from '../../src/base/action-pins.js'
import { checkActionPins } from '../../src/base/checks.js'
import { BASE_FIXERS } from '../../src/base/fixers.js'
import { fixCommand } from '../../src/cli/commands/fix.js'
import { runDoctor } from '../../src/cli/commands/doctor.js'
import { getFixTargetForCheck } from '../../src/cli/commands/fix-targets.js'
import { PRESET_NAMES, buildPresetConfig } from '../../src/cli/commands/setup-presets.js'
import { generateConfigs } from '../../src/cli/generators/index.js'
import { useTmpDir } from '../helpers/tmp-dir.js'

const newTmpDir = useTmpDir()
const fixer = BASE_FIXERS.find((f) => f.target === 'action-pins') as (typeof BASE_FIXERS)[number]

const [CHECKOUT_SHA] = (PINS['actions/checkout@v7'] as string).split(' # ')
const workflow = (dir: string, name: string) => path.join(dir, '.github', 'workflows', name)
const step = (ref: string) => `jobs:\n  a:\n    steps:\n      - uses: ${ref}\n`
const fix = async (targetDir: string, root?: string) =>
	fixer.run({
		targetDir,
		root,
		pkg: null,
		result: await checkActionPins(root ?? targetDir),
		lock: null,
		assumeYes: true,
	})

describe('pinActions on a hand-written workflow (#1243)', () => {
	const pinned = `actions/checkout@${CHECKOUT_SHA}`

	it('replaces a comment that only names the version', () => {
		for (const comment of ['# v7', '# v7.0.0', '# tag=v7']) {
			expect(pinActions(`- uses: actions/checkout@v7 ${comment}\n`)).toMatch(
				new RegExp(`^- uses: ${pinned} # v7\\.\\d+\\.\\d+\\n$`)
			)
		}
	})

	it('keeps any other comment, after the version', () => {
		expect(pinActions('- uses: actions/checkout@v7  # keep: full history\n')).toMatch(
			/# v7\.\d+\.\d+ {2}# keep: full history\n$/
		)
	})

	it('keeps single quotes around the ref, and CRLF line endings', () => {
		expect(pinActions("  uses: 'actions/checkout@v7'\r\n  with: {}\r\n")).toMatch(
			new RegExp(`^  uses: '${pinned}' # v[\\d.]+\\r\\n  with: \\{\\}\\r\\n$`)
		)
	})

	it('leaves comment lines, prose and unknown versions alone', () => {
		const text = [
			'# uses: actions/checkout@v7',
			'      # - uses: actions/checkout@v7',
			'      - run: echo "uses: actions/checkout@v7"',
			'      - uses: actions/checkout@v3',
			'      - uses: actions/checkout@v7.99.0',
			'      - uses: actions/checkout@main',
			'      - uses: "actions/checkout@v7\'',
		].join('\n')
		expect(pinActions(text)).toBe(text)
	})

	it('pins an exact release tag the table records', () => {
		const version = (PINS['pnpm/action-setup@v6'] as string).split(' # ')[1]
		expect(pinActions(`- uses: pnpm/action-setup@${version}\n`)).toBe(
			`- uses: pnpm/action-setup@${PINS['pnpm/action-setup@v6'] as string}\n`
		)
	})

	it('changes nothing the second time', () => {
		const once = pinActions(step('actions/checkout@v7'))
		expect(pinActions(once)).toBe(once)
	})
})

describe('fix action-pins (#1243)', () => {
	it('re-pins every workflow and touches only the uses: lines', async () => {
		const dir = newTmpDir()
		await fs.outputFile(workflow(dir, 'ci.yml'), step('actions/checkout@v7'))
		await fs.outputFile(workflow(dir, 'release.yaml'), step('actions/setup-node@v7'))
		await fs.outputFile(workflow(dir, 'local.yml'), step('./.github/actions/x'))
		const { filesWritten } = await fix(dir)
		expect(filesWritten).toEqual(['.github/workflows/ci.yml', '.github/workflows/release.yaml'])
		expect((await checkActionPins(dir)).status).toBe('ok')
		const ci = await fs.readFile(workflow(dir, 'ci.yml'), 'utf-8')
		expect(ci).toBe(step(`actions/checkout@${PINS['actions/checkout@v7']}`))
	})

	it('pins what it can and leaves an unlisted action for a hand pin', async () => {
		const dir = newTmpDir()
		await fs.outputFile(workflow(dir, 'ci.yml'), step('actions/checkout@v7'))
		await fs.outputFile(workflow(dir, 'x.yml'), step('acme/unknown@v1'))
		expect((await fix(dir)).filesWritten).toEqual(['.github/workflows/ci.yml'])
		expect((await checkActionPins(dir)).detail).toBe(
			'actions not pinned to a commit SHA: x.yml:4 (acme/unknown@v1)'
		)
	})

	it('refuses, rather than report a fix, when it has no SHA for any of them', async () => {
		const dir = newTmpDir()
		await fs.outputFile(workflow(dir, 'x.yml'), step('acme/unknown@v1'))
		await expect(fix(dir)).rejects.toMatchObject({ code: 'action-pins-unknown' })
	})

	it('writes at the repo root for a package below it', async () => {
		const root = newTmpDir()
		const dir = path.join(root, 'packages', 'x')
		await fs.ensureDir(dir)
		await fs.outputFile(workflow(root, 'ci.yml'), step('actions/checkout@v7'))
		expect((await fix(dir, root)).filesWritten).toEqual(['../../.github/workflows/ci.yml'])
		expect((await checkActionPins(root)).status).toBe('ok')
	})

	it('runs through `fix action-pins`, and --dry-run writes nothing', async () => {
		const dir = newTmpDir()
		await fs.writeJson(path.join(dir, 'package.json'), { name: 'x', version: '1.0.0' })
		await fs.outputFile(workflow(dir, 'ci.yml'), step('actions/checkout@v7'))
		await fixCommand('action-pins', { directory: dir, dryRun: true, yes: true })
		expect(await fs.readFile(workflow(dir, 'ci.yml'), 'utf-8')).toBe(step('actions/checkout@v7'))
		await fixCommand('action-pins', { directory: dir, yes: true })
		expect((await checkActionPins(dir)).status).toBe('ok')
	})
})

describe('doctor runs Action pins for JS and Swift repos (#1243)', () => {
	const repos = {
		js: ['package.json', '{"name":"x","version":"1.0.0"}'],
		swift: ['Package.swift', '// swift-tools-version: 5.9\n'],
	} as const

	for (const [language, [marker, content]] of Object.entries(repos)) {
		it(`flags a tag ref in any workflow of a ${language} repo`, async () => {
			const dir = newTmpDir()
			await fs.writeFile(path.join(dir, marker), content)
			await fs.outputFile(workflow(dir, 'release.yml'), step('actions/checkout@v7'))
			const results = (await runDoctor(dir)).filter((r) => r.check === 'Action pins')
			expect(results).toHaveLength(1)
			expect(results[0]?.status).toBe('drift')
			expect(getFixTargetForCheck('Action pins', language)).toBe('action-pins')
		})
	}

	// Turning the check on must not flag what `setup` itself writes.
	it('passes on everything every `setup` preset scaffolds', async () => {
		let workflows = 0
		for (const preset of PRESET_NAMES) {
			const dir = newTmpDir()
			await generateConfigs(buildPresetConfig(preset, 'x'), dir, { skipInstall: true })
			const result = await checkActionPins(dir)
			expect(result.status, `${preset}: ${result.detail}`).toBe('ok')
			if (await fs.pathExists(path.join(dir, '.github', 'workflows'))) workflows++
		}
		expect(workflows).toBeGreaterThan(0)
	}, 60_000)
})
