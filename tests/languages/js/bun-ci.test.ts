import fs from 'fs-extra'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { migrateReleaseJob } from '../../../src/base/github-settings.js'
import { fixCommand } from '../../../src/cli/commands/fix.js'
import { runDoctor } from '../../../src/cli/commands/doctor.js'
import type { ProjectConfig } from '../../../src/cli/commands/setup.js'
import { generateGitHubActions } from '../../../src/cli/generators/github-actions.js'
import { generateTypedocWorkflow } from '../../../src/cli/generators/typedoc.js'
import { renderJsCiWorkflow } from '../../../src/languages/js/ci.js'
import { useTmpDir } from '../../helpers/tmp-dir.js'

const newTmpDir = useTmpDir()

const bunConfig: ProjectConfig = {
	projectName: 'bun-lib',
	projectType: 'library',
	packageManager: 'bun',
	typescript: { enabled: true, config: 'base' },
	linting: { tool: 'biome' },
	formatting: { tool: 'biome' },
	testing: { framework: 'vitest', environment: 'node' },
	gitHooks: true,
	commitLint: true,
	semanticRelease: false,
	changesets: true,
	publint: true,
	securityAutomation: true,
	bundler: 'tsup',
}

/** A Bun repo on disk that pins nothing: only `bun.lock` says which manager it is. */
async function bunRepo(): Promise<string> {
	const dir = newTmpDir()
	await fs.writeJson(join(dir, 'package.json'), {
		name: 'bun-lib',
		scripts: { check: 'biome check .', test: 'vitest run', docs: 'typedoc' },
	})
	await fs.writeFile(join(dir, 'bun.lock'), '{}\n')
	return dir
}

const read = (dir: string, file: string) => fs.readFile(join(dir, file), 'utf-8')

describe('Bun CI templates (#1183)', () => {
	it('ci.yml', async () => {
		const dir = newTmpDir()
		await generateGitHubActions(bunConfig, dir)
		const ci = await read(dir, '.github/workflows/ci.yml')
		expect(ci).not.toContain('pnpm')
		// A Bun < 1.2 repo has only `bun.lockb` (#1195).
		expect(ci).toContain("hashFiles('**/bun.lock', '**/bun.lockb')")
		expect(ci).not.toMatch(/\bbun test\b/) // Bun's own runner, not the script
		expect(ci).toMatchSnapshot()
	})

	it('stays inline when a reusable-workflow pin is set, since that one is pnpm', () => {
		const ci = renderJsCiWorkflow(bunConfig, {}, { sha: 'a'.repeat(40), version: '1.0.0' })
		expect(ci).toBe(renderJsCiWorkflow(bunConfig, {}, null))
	})

	it('docs.yml', async () => {
		const dir = await bunRepo()
		await generateTypedocWorkflow(dir)
		const docs = await read(dir, '.github/workflows/docs.yml')
		expect(docs).not.toContain('pnpm')
		// The job can write to the repo, so it restores no installed packages (#1196).
		expect(docs).not.toContain('node_modules')
		expect(docs).toContain("hashFiles('**/bun.lock', '**/bun.lockb')")
		expect(docs).toMatchSnapshot()
	})

	it('fix typedoc pins Bun, so setup-bun does not float', async () => {
		const dir = await bunRepo()
		await fixCommand('typedoc', { directory: dir, yes: true, json: true })
		const pkg = await fs.readJson(join(dir, 'package.json'))
		expect(pkg.packageManager).toMatch(/^bun@\d+\.\d+\.\d+$/)
	})

	it('fix github-actions writes it, pins Bun, and doctor then agrees', async () => {
		const dir = await bunRepo()
		await fixCommand('github-actions', { directory: dir, yes: true, json: true })
		expect(await read(dir, '.github/workflows/ci.yml')).toContain('oven-sh/setup-bun@')
		// Without a pin setup-bun installs whatever release is current (#1196).
		const pkg = await fs.readJson(join(dir, 'package.json'))
		expect(pkg.packageManager).toMatch(/^bun@\d+\.\d+\.\d+$/)
		const results = await runDoctor(dir, { offline: true })
		expect(results.find((r) => r.check === 'GitHub Actions')?.status).toBe('ok')
	})

	it.each([
		['oven-sh/setup-bun@v2', 'bun install --frozen-lockfile'],
		['pnpm/action-setup@v6', 'pnpm install --frozen-lockfile'],
	])('a release job moved out of ci.yml installs for %s', (setup, install) => {
		const ci = `name: CI
jobs:
  release:
    needs: dependencies
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: ${setup}
      - uses: actions/cache@v6
        with:
          key: \${{ needs.dependencies.outputs.cache-key }}
      - run: npx semantic-release
`
		expect(migrateReleaseJob(ci, 'release')?.release).toContain(`run: ${install}`)
	})
})
