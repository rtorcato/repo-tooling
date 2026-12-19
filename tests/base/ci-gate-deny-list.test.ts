import { spawnSync } from 'node:child_process'
import path from 'node:path'
import fs from 'fs-extra'
import { describe, expect, it } from 'vitest'
import { checkGitHubActions } from '../../src/base/checks.js'
import { fixDenyListGate } from '../../src/base/ci-gate-fix.js'
import { hasDenyListGate, renderGitHubWorkflow, replaceDenyListGate } from '../../src/base/ci.js'
import { PYTHON_FIXERS } from '../../src/languages/python/fixers.js'
import { renderPythonWorkflow } from '../../src/languages/python/ci.js'
import { RUST_FIXERS } from '../../src/languages/rust/fixers.js'
import { renderRustWorkflow } from '../../src/languages/rust/ci.js'
import { useTmpDir } from '../helpers/tmp-dir.js'

// The gate the generator wrote before #1127, and the line #1129 replaces.
const DENY_LINE = '[[ " $RESULTS " != *" failure "* && " $RESULTS " != *" cancelled "* ]]'
const ALLOW_LOOP =
	'for result in $RESULTS; do\n            [[ $result == success || $result == skipped ]] || exit 1\n          done'

const preset = renderRustWorkflow()
const oldGate = (yaml: string) => yaml.replace(ALLOW_LOOP, DENY_LINE)
const withOwnJob = (yaml: string) =>
	yaml.replace(
		'\n  ci:\n',
		'\n  docs:\n    runs-on: ubuntu-latest\n    steps:\n      - run: pnpm docs\n\n  ci:\n'
	)

const newTmpDir = useTmpDir()
async function repo(files: Record<string, string>) {
	const dir = newTmpDir()
	await fs.ensureDir(path.join(dir, '.github', 'workflows'))
	for (const [name, text] of Object.entries(files)) {
		await fs.writeFile(path.join(dir, '.github', 'workflows', name), text)
	}
	return dir
}

describe('the deny-list gate (#1129)', () => {
	it('is what the old generator wrote, and the preset no longer is', () => {
		expect(preset).toContain(ALLOW_LOOP)
		expect(hasDenyListGate(preset)).toBe(false)
		expect(hasDenyListGate(oldGate(preset))).toBe(true)
	})

	it('is swapped for the allow-list and nothing else changes', () => {
		const custom = withOwnJob(oldGate(preset))
		const fixed = replaceDenyListGate(custom)
		expect(fixed).toBe(withOwnJob(preset))
		expect(replaceDenyListGate(preset)).toBeNull()
	})

	it('keeps the indentation of the line it replaces', () => {
		const fourSpace = `run: |\n    echo "$RESULTS"\n    ${DENY_LINE}\n`
		expect(replaceDenyListGate(fourSpace)).toBe(
			'run: |\n    echo "$RESULTS"\n    for result in $RESULTS; do\n      [[ $result == success || $result == skipped ]] || exit 1\n    done\n'
		)
	})

	it('yields a gate that rejects abandoned and timed_out', () => {
		const yaml =
			replaceDenyListGate(
				oldGate(renderGitHubWorkflow([{ id: 'build', steps: '      - run: a' }]))
			) ?? ''
		const gate = yaml.slice(yaml.indexOf('\n  ci:\n'))
		const script = gate.slice(gate.indexOf('run: |\n') + 'run: |\n'.length)
		const passes = (results: string) =>
			spawnSync('bash', ['-e', '-c', script], { env: { ...process.env, RESULTS: results } })
				.status === 0
		expect(passes('success skipped')).toBe(true)
		for (const bad of ['failure', 'cancelled', 'abandoned', 'timed_out']) {
			expect(passes(`success ${bad}`), bad).toBe(false)
		}
	})
})

describe('doctor: GitHub Actions check (#1129)', () => {
	it('reports drift for a ci.yml that still has the deny-list', async () => {
		const dir = await repo({ 'ci.yml': oldGate(preset) })
		const r = await checkGitHubActions(dir, preset)
		expect(r.status).toBe('drift')
		expect(r.detail).toContain('gate passes any result but `failure` and `cancelled`')
		expect(r.detail).toContain('`abandoned`')
		expect(r.hint).toContain('replaces just the gate line')
	})

	it('passes a ci.yml with the allow-list', async () => {
		const dir = await repo({ 'ci.yml': preset })
		expect((await checkGitHubActions(dir, preset)).status).toBe('ok')
	})

	it('does not flag a repo whose preset has no gate to compare', async () => {
		const dir = await repo({ 'ci.yml': oldGate(preset) })
		expect(
			(await checkGitHubActions(dir, 'name: CI\njobs:\n  build:\n    steps: []\n')).status
		).toBe('ok')
	})
})

describe('fix: replaces just the gate (#1129)', () => {
	it('patches ci.yml in place when the gate is the only finding', async () => {
		const custom = withOwnJob(oldGate(preset))
		const dir = await repo({ 'ci.yml': custom })
		const result = await checkGitHubActions(dir, preset)
		const out = await fixDenyListGate({ targetDir: dir, result })
		expect(out).toEqual({ filesWritten: ['.github/workflows/ci.yml'] })
		const written = await fs.readFile(path.join(dir, '.github', 'workflows', 'ci.yml'), 'utf-8')
		expect(written).toBe(withOwnJob(preset))
		expect((await checkGitHubActions(dir, preset)).status).toBe('ok')
	})

	it('leaves a finding about more than the gate to the language fixer', async () => {
		const noGate = oldGate(preset).replace(/\n {2}ci:\n[\s\S]*$/, '\n')
		const dir = await repo({ 'ci.yml': noGate })
		const result = await checkGitHubActions(dir, preset)
		expect(await fixDenyListGate({ targetDir: dir, result })).toBeNull()
	})

	it.each([
		['rust-ci', RUST_FIXERS, renderRustWorkflow()],
		[
			'python-ci',
			PYTHON_FIXERS,
			renderPythonWorkflow({ pythonVersions: ['3.11', '3.13'], uv: true }),
		],
	])("%s keeps the repo's own jobs", async (target, fixers, workflow) => {
		const custom = withOwnJob(oldGate(workflow))
		const dir = await repo({ 'ci.yml': custom })
		const result = await checkGitHubActions(dir, workflow)
		const fixer = fixers.find((f) => f.target === target)
		const out = await fixer?.run({ targetDir: dir, pkg: null, result, lock: null, assumeYes: true })
		expect(out?.filesWritten).toEqual(['.github/workflows/ci.yml'])
		const written = await fs.readFile(path.join(dir, '.github', 'workflows', 'ci.yml'), 'utf-8')
		expect(written).toContain('  docs:\n')
		expect(hasDenyListGate(written)).toBe(false)
		expect(written).toBe(withOwnJob(workflow))
	})
})
