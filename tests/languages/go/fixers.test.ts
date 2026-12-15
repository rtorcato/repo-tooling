import { join } from 'node:path'
import fs from 'fs-extra'
import { describe, expect, it } from 'vitest'
import { BASE_FIXERS } from '../../../src/base/fixers.js'
import { runDoctor } from '../../../src/cli/commands/doctor.js'
import { getFixTargetForCheck } from '../../../src/cli/commands/fix-targets.js'
import {
	dependabotConfigDeltas,
	generateDependabotConfig,
} from '../../../src/cli/generators/security.js'
import { readLockfile } from '../../../src/cli/utils/lockfile.js'
import { runGoChecks } from '../../../src/languages/go/checks.js'
import { GO_FIXERS } from '../../../src/languages/go/fixers.js'
import { FIXERS } from '../../../src/languages/js/fixers.js'
import { PERL_FIXERS } from '../../../src/languages/perl/fixers.js'
import { PYTHON_FIXERS } from '../../../src/languages/python/fixers.js'
import { SWIFT_FIXERS } from '../../../src/languages/swift/fixers.js'
import { useTmpDir } from '../../helpers/tmp-dir.js'

const newTmpDir = useTmpDir()

function fixer(target: string) {
	const found = GO_FIXERS.find((f) => f.target === target)
	if (!found) throw new Error(`no go fixer: ${target}`)
	return found
}

const ctx = (targetDir: string) => ({
	targetDir,
	pkg: null,
	result: { check: 'x', status: 'missing' as const, detail: '' },
	lock: null,
})

async function goRepo(dir: string): Promise<string> {
	await fs.writeFile(join(dir, 'go.mod'), 'module example.com/x\n\ngo 1.26.0\n')
	return dir
}

const status = (results: Awaited<ReturnType<typeof runGoChecks>>, check: string) =>
	results.find((r) => r.check === check)?.status

describe('go fixers', () => {
	it('every fixer resolves a check doctor actually emits for a Go repo', async () => {
		const dir = await goRepo(newTmpDir())
		const emitted = new Set((await runDoctor(dir)).map((r) => r.check))
		for (const f of GO_FIXERS) {
			for (const check of f.appliesTo) {
				expect(emitted, `${f.target} → ${check}`).toContain(check)
			}
		}
	})

	it('uses target names that do not collide with the other fixer sets', () => {
		const taken = new Set(
			[...FIXERS, ...BASE_FIXERS, ...SWIFT_FIXERS, ...PYTHON_FIXERS, ...PERL_FIXERS].map(
				(f) => f.target
			)
		)
		for (const f of GO_FIXERS) expect(taken).not.toContain(f.target)
	})

	it('maps every Go check with a fixer to a Go target', () => {
		expect(getFixTargetForCheck('GitHub Actions', 'go')).toBe('go-ci')
		expect(getFixTargetForCheck('Go CI', 'go')).toBe('go-ci')
		expect(getFixTargetForCheck('Git hooks', 'go')).toBe('go-git-hooks')
		expect(getFixTargetForCheck('lockfile', 'go')).toBe('go-lockfile')
		expect(getFixTargetForCheck('Go module', 'go')).toBeNull()
	})

	it('base + Go fixers cover every check doctor emits, bar the content-only ones', async () => {
		const dir = await goRepo(newTmpDir())
		const fixable = new Set([...BASE_FIXERS, ...GO_FIXERS].flatMap((f) => f.appliesTo))
		const uncovered = (await runDoctor(dir))
			.map((r) => r.check)
			.filter((check) => !fixable.has(check))
		// Same informational / human-call set as the Perl module, plus the three
		// Go checks whose fix is the project's own content (see go/fixers.ts).
		expect(uncovered).toEqual([
			'language',
			'Monorepo',
			'Git identity',
			'Git author history',
			'Reusable workflow pins',
			'Docs check',
			'Release secrets',
			'Release reviewers',
			'Repository secrets',
			'Repository metadata',
			'README badges',
			'Go module',
			'Go tests',
			'Action pins',
		])
	})

	it('golangci-lint, go-gitignore, go-ci and go-git-hooks bring their checks to ok', async () => {
		const dir = await goRepo(newTmpDir())
		for (const target of ['golangci-lint', 'go-gitignore', 'go-ci', 'go-git-hooks']) {
			await fixer(target).run(ctx(dir))
		}
		const results = await runGoChecks(dir)
		expect(status(results, 'golangci-lint')).toBe('ok')
		expect(status(results, 'Go .gitignore')).toBe('ok')
		expect(status(results, 'Go CI')).toBe('ok')
		expect(status(results, 'Action pins')).toBe('ok')
		const doctor = await runDoctor(dir)
		expect(doctor.find((r) => r.check === 'Pre-push hook')?.status).toBe('ok')
		expect(doctor.find((r) => r.check === 'GitHub Actions')?.status).toBe('ok')
	})

	it('go-gitignore appends without duplicating existing entries', async () => {
		const dir = await goRepo(newTmpDir())
		await fs.writeFile(join(dir, '.gitignore'), '# mine\n*.test\n')
		await fixer('go-gitignore').run(ctx(dir))
		const contents = await fs.readFile(join(dir, '.gitignore'), 'utf-8')
		expect(contents.startsWith('# mine\n*.test\n')).toBe(true)
		expect(contents.match(/^\*\.test$/gm)).toHaveLength(1)
		expect(contents).toContain('go.work')
	})

	it('go-lockfile records the go-library preset', async () => {
		const dir = await goRepo(newTmpDir())
		await fixer('go-lockfile').run(ctx(dir))
		const lock = await readLockfile(dir)
		expect(lock?.record.config.language).toBe('go')
		expect((await runDoctor(dir)).find((r) => r.check === 'lockfile')?.status).toBe('ok')
	})

	// gomod has no versioning strategies; the block must not ask for one.
	it('fix dependabot writes a gomod block without versioning-strategy, and doctor accepts it', async () => {
		const dir = await goRepo(newTmpDir())
		await generateDependabotConfig(dir, 'gomod')
		const config = await fs.readFile(join(dir, '.github', 'dependabot.yml'), 'utf-8')
		expect(config).toContain('package-ecosystem: gomod')
		expect(config).toContain('package-ecosystem: github-actions')
		expect(config).not.toContain('versioning-strategy')
		expect(dependabotConfigDeltas(config, 'gomod')).toEqual([])
		expect((await runDoctor(dir)).find((r) => r.check === 'Dependabot')?.status).toBe('ok')
	})
})
