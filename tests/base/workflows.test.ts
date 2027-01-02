import { join } from 'node:path'
import fs from 'fs-extra'
import { describe, expect, it } from 'vitest'
import { checkWorkflowEntries, isReadableFile, scanWorkflows } from '../../src/base/workflows.js'
import { runDoctor } from '../../src/cli/commands/doctor.js'
import { useTmpDir } from '../helpers/tmp-dir.js'

const newTmpDir = useTmpDir()

// Root reads a 000 file, so the permission cases say nothing there.
const asUser = it.skipIf(process.getuid?.() === 0 || process.platform === 'win32')

const CI =
	'name: ci\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n'

function repo(files: Record<string, string> = {}): { dir: string; workflows: string } {
	const dir = newTmpDir()
	fs.ensureDirSync(join(dir, '.git'))
	const workflows = join(dir, '.github', 'workflows')
	fs.outputFileSync(join(workflows, 'z.yml'), CI)
	for (const [name, content] of Object.entries(files)) fs.outputFileSync(join(dir, name), content)
	return { dir, workflows }
}

const UNREADABLE = {
	directory: (p: string) => fs.mkdirSync(p),
	'broken link': (p: string) => fs.symlinkSync('nowhere', p),
} as const

const LANGUAGES: Record<string, Record<string, string>> = {
	js: { 'package.json': '{"name":"x","version":"1.0.0","engines":{"node":">=22"}}' },
	swift: {
		'Package.swift':
			'// swift-tools-version:6.0\nimport PackageDescription\nlet package = Package(name: "x", targets: [.testTarget(name: "xTests")])\n',
		'Tests/xTests/x.swift': '',
	},
	python: { 'pyproject.toml': '[project]\nname = "x"\nversion = "1.0.0"\n' },
	go: { 'go.mod': 'module x\n\ngo 1.24\n' },
	rust: { 'Cargo.toml': '[package]\nname = "x"\nversion = "1.0.0"\n' },
	kotlin: { 'settings.gradle.kts': 'rootProject.name = "x"\n' },
	perl: { cpanfile: 'requires "perl";\n' },
	none: {},
}

describe('scanWorkflows', () => {
	it('lists what can be read and names the rest', async () => {
		const { workflows } = repo()
		fs.mkdirSync(join(workflows, 'a.yml'))
		fs.symlinkSync('nowhere', join(workflows, 'b.yaml'))
		fs.symlinkSync('c.yml', join(workflows, 'c.yml'))
		fs.symlinkSync('z.yml', join(workflows, 'y.yml'))
		fs.writeFileSync(join(workflows, 'notes.md'), '')

		expect(await scanWorkflows(workflows)).toEqual({
			files: ['y.yml', 'z.yml'],
			unreadable: [
				{ name: 'a.yml', kind: 'directory' },
				{ name: 'b.yaml', kind: 'broken link' },
				{ name: 'c.yml', kind: 'broken link' },
			],
			hidden: true,
		})
		expect(await isReadableFile(join(workflows, 'missing.yml'))).toBe(false)
	})

	asUser('names a file it has no permission to read', async () => {
		const { workflows } = repo()
		fs.writeFileSync(join(workflows, 'a.yml'), CI, { mode: 0o000 })

		expect((await scanWorkflows(workflows)).unreadable).toEqual([
			{ name: 'a.yml', kind: 'permission denied' },
		])
	})
})

describe('doctor with an unreadable workflow entry (#1245)', () => {
	it('adds no row when every workflow can be read', async () => {
		expect(await checkWorkflowEntries(repo().dir)).toBeNull()
		expect(await checkWorkflowEntries(newTmpDir())).toBeNull()
	})

	describe.each(Object.entries(LANGUAGES))('%s repo', (_, files) => {
		it.each(Object.entries(UNREADABLE))('reports a %s and finishes', async (kind, make) => {
			const { dir, workflows } = repo(files)
			make(join(workflows, 'a.yml'))
			// The names some checks open directly rather than list.
			for (const name of ['ci.yml', 'codeql.yml', 'release.yml', 'dependabot-automerge.yml']) {
				make(join(workflows, name))
			}

			const results = await runDoctor(dir, { offline: true })

			const row = results.find((r) => r.check === 'Workflow files')
			expect(row?.status).toBe('drift')
			expect(row?.detail).toContain(`.github/workflows/a.yml (${kind})`)
			expect(results.find((r) => r.check === 'GitHub Actions')?.detail).not.toContain('unable')
		})
	})

	asUser('finishes when a workflow is not readable by permission', async () => {
		const { dir, workflows } = repo(LANGUAGES.js)
		fs.writeFileSync(join(workflows, 'a.yml'), CI, { mode: 0o000 })

		const results = await runDoctor(dir, { offline: true })

		expect(results.find((r) => r.check === 'Workflow files')?.detail).toContain(
			'a.yml (permission denied)'
		)
	})
})
