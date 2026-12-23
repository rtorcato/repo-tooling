import { execFileSync, spawnSync } from 'node:child_process'
import { join } from 'node:path'
import fs from 'fs-extra'
import { describe, expect, it, vi } from 'vitest'
import { publishingJob, workflowJobs } from '../../../src/base/github-settings.js'
import { runDoctor } from '../../../src/cli/commands/doctor.js'
import { fixCommand } from '../../../src/cli/commands/fix.js'
import { buildPresetConfig } from '../../../src/cli/commands/setup-presets.js'
import { generateKnipConfig } from '../../../src/cli/generators/misc.js'
import { migrateToChangesets } from '../../../src/languages/js/changesets-migrate.js'
import { checkBunPublishSpecs } from '../../../src/languages/js/checks.js'
import {
	BUN_UNPUBLISHED_CHECK,
	renderReleaseWorkflow,
	UNRESOLVED_SPEC_GUARD,
} from '../../../src/languages/js/ci.js'
import { useTmpDir } from '../../helpers/tmp-dir.js'

const newTmpDir = useTmpDir()

const bunLibrary = { ...buildPresetConfig('library', 'x'), packageManager: 'bun' as const }
const changesetsYml = () => renderReleaseWorkflow({ ...bunLibrary, changesets: true }) ?? ''
const semanticYml = () => renderReleaseWorkflow(bunLibrary) ?? ''
const VERSION_SCRIPT =
	'version-script: bash -c "bun changeset version && bun install --lockfile-only --ignore-scripts"'

/** Every command line a workflow runs or hands to an action: comments dropped. */
const commands = (yml: string) =>
	yml
		.split('\n')
		.filter((l) => !l.trim().startsWith('#'))
		.join('\n')

/** Each `setup-bun` step's text, up to the blank line that ends it. */
const setupBunSteps = (yml: string) => yml.match(/uses: oven-sh\/setup-bun@.*(?:\n.+)*/g) ?? []

describe('Bun release workflows restore no Bun binary from the cache (#1211)', () => {
	it.each([
		['Changesets', changesetsYml(), 3],
		['semantic-release', semanticYml(), 1],
	])('%s: every setup-bun step sets no-cache', (_name, yml, count) => {
		const steps = setupBunSteps(yml)
		expect(steps).toHaveLength(count)
		for (const step of steps) expect(step).toContain('\n        with:\n          no-cache: true')
	})

	it('adds no input to a pnpm workflow', () => {
		const pnpm = buildPresetConfig('library', 'x')
		for (const config of [pnpm, { ...pnpm, changesets: true }]) {
			expect(renderReleaseWorkflow(config) ?? '').not.toContain('no-cache')
		}
	})
})

describe('Bun Changesets release workflow (#1184)', () => {
	it('installs with Bun in every job and never calls pnpm or bun publish', () => {
		const yml = changesetsYml()
		const jobs = workflowJobs(yml)
		for (const name of ['version', 'gate', 'publish']) {
			const job = jobs.get(name) ?? ''
			expect(job).toMatch(/oven-sh\/setup-bun@[0-9a-f]{40} # v2\.2\.0/)
			expect(job).toContain('run: bun install --frozen-lockfile')
		}
		// Ungated with the release token in reach: no dependency install scripts.
		expect(jobs.get('version')).toContain('bun install --frozen-lockfile --ignore-scripts\n')
		expect(commands(yml)).not.toContain('pnpm')
		expect(commands(yml)).not.toContain('bun publish')
	})

	it('refreshes bun.lock after the version bump, inside a shell', () => {
		const jobs = workflowJobs(changesetsYml())
		expect(jobs.get('version')).toContain(VERSION_SCRIPT)
		expect(jobs.get('publish')).toContain(VERSION_SCRIPT)
	})

	it('publishes through changeset publish with OIDC and a current npm', () => {
		const yml = changesetsYml()
		expect(publishingJob(yml)).toBe('publish')
		const publish = workflowJobs(yml).get('publish') ?? ''
		expect(publish).toContain('publish-script: bun changeset publish')
		expect(publish).toContain('      id-token: write\n')
		expect(publish).toContain('npm install -g npm@^11.5.1')
		expect(publish).toContain("registry-url: 'https://registry.npmjs.org'")
		expect(commands(publish)).not.toContain('NPM_TOKEN')
		// After the build, which could rewrite a manifest, and before the publish.
		const guard = publish.indexOf('Check for unpublishable dependency specs')
		expect(guard).toBeGreaterThan(publish.indexOf('bun run build'))
		expect(guard).toBeLessThan(publish.indexOf('publish-script:'))
	})
})

describe('Bun semantic-release workflow (#1184)', () => {
	it('installs, builds and tests with Bun, then guards before publishing', () => {
		const yml = semanticYml()
		expect(yml).toMatch(/oven-sh\/setup-bun@[0-9a-f]{40} # v2\.2\.0/)
		expect(yml).toContain('run: bun install --frozen-lockfile\n')
		expect(yml).toContain('run: bun run build\n')
		expect(yml).toContain('run: bun run test\n')
		expect(yml).toContain('id-token: write')
		expect(yml).toContain('npm install -g npm@^11.5.1')
		expect(commands(yml)).not.toContain('pnpm')
		expect(commands(yml)).not.toContain('bun publish')
		const guard = yml.indexOf('Check for unpublishable dependency specs')
		expect(guard).toBeGreaterThan(yml.indexOf('bun run test'))
		expect(guard).toBeLessThan(yml.indexOf('npx semantic-release'))
	})

	it('leaves the guard out of a pnpm workflow', () => {
		const yml = renderReleaseWorkflow(buildPresetConfig('library', 'x')) ?? ''
		expect(yml).not.toContain('unpublishable')
	})
})

/** The `run:` shell of the guard step, as the workflow renders it. */
function renderedGuard(yml: string): string {
	const step = yml.slice(yml.indexOf('name: 🔎 Check for unpublishable dependency specs'))
	const lines = step.slice(step.indexOf('run: |\n') + 'run: |\n'.length).split('\n')
	const end = lines.indexOf('          EOF')
	return lines
		.slice(0, end + 1)
		.map((l) => l.slice(10))
		.join('\n')
}

type Manifests = Record<string, Record<string, unknown>>

function repo(manifests: Manifests): string {
	const dir = newTmpDir()
	for (const [file, json] of Object.entries(manifests)) fs.outputJsonSync(join(dir, file), json)
	return dir
}

const guard = (dir: string) =>
	spawnSync('bash', ['-e', '-c', UNRESOLVED_SPEC_GUARD], { cwd: dir, encoding: 'utf-8' })

const CLEAN: Manifests = {
	'package.json': { name: 'root', private: true, workspaces: ['packages/*'] },
	'packages/a/package.json': { name: '@x/a', version: '1.0.0' },
	'packages/b/package.json': {
		name: '@x/b',
		version: '1.0.0',
		dependencies: { '@x/a': '^1.0.0' },
		// Never installed by a consumer, so it may stay.
		devDependencies: { '@x/a': 'workspace:*' },
	},
}

const dependsOn = (group: string, spec: string): Manifests => ({
	...CLEAN,
	'packages/b/package.json': { name: '@x/b', version: '1.0.0', [group]: { '@x/a': spec } },
})

describe('the unresolved-spec guard (#1184)', () => {
	it('is the script both release workflows run', () => {
		expect(renderedGuard(changesetsYml())).toBe(UNRESOLVED_SPEC_GUARD)
		expect(renderedGuard(semanticYml())).toBe(UNRESOLVED_SPEC_GUARD)
	})

	it('passes plain semver ranges, and workspace: in devDependencies', async () => {
		const dir = repo(CLEAN)
		expect(guard(dir)).toMatchObject({ status: 0, stdout: '' })
		const pkg = await fs.readJson(join(dir, 'package.json'))
		expect((await checkBunPublishSpecs(dir, pkg)).status).toBe('ok')
	})

	it.each([
		['dependencies', 'workspace:*'],
		['peerDependencies', 'workspace:^'],
		['optionalDependencies', 'catalog:'],
		['dependencies', 'catalog:react'],
	])('fails on %s: %s, and so does doctor', async (group, spec) => {
		const dir = repo(dependsOn(group, spec))
		const r = guard(dir)
		expect(r.status).toBe(1)
		expect(r.stdout).toContain(
			`::error title=Unpublishable dependency::@x/b: ${group}.@x/a is ${spec}`
		)
		expect(r.stdout).toContain('Use a plain semver range')
		const pkg = await fs.readJson(join(dir, 'package.json'))
		const check = await checkBunPublishSpecs(dir, pkg)
		expect(check.status).toBe('drift')
		expect(check.detail).toBe(`@x/b: ${group}.@x/a is ${spec}`)
	})

	it('checks a single package at the root', () => {
		const dir = repo({
			'package.json': { name: 'lib', version: '1.0.0', dependencies: { a: 'catalog:' } },
		})
		expect(guard(dir).status).toBe(1)
	})

	it('ignores private packages, negated globs and node_modules', () => {
		const bad = { version: '1.0.0', dependencies: { a: 'workspace:*' } }
		const dir = repo({
			'package.json': {
				name: 'root',
				private: true,
				workspaces: { packages: ['packages/**', '!packages/fixture'] },
			},
			'packages/private/package.json': { ...bad, name: 'p', private: true },
			'packages/fixture/package.json': { ...bad, name: 'f' },
			'packages/a/package.json': { name: 'a', version: '1.0.0' },
			'packages/a/node_modules/dep/package.json': { ...bad, name: 'dep' },
		})
		expect(guard(dir)).toMatchObject({ status: 0, stdout: '' })
	})

	it('fails closed on a manifest it cannot read', () => {
		const dir = repo(CLEAN)
		fs.outputFileSync(join(dir, 'packages/a/package.json'), '{')
		expect(guard(dir).status).not.toBe(0)
	})
})

describe('the Bun unpublished-version check (#1184)', () => {
	const run = (manifests: Manifests, published: string[]) => {
		const dir = repo(manifests)
		const bin = join(dir, 'bin')
		fs.outputFileSync(
			join(bin, 'npm'),
			`#!/bin/sh\ncase " ${published.join(' ')} " in *" $2 "*) echo ok ;; *) echo "npm error code E404" >&2; exit 1 ;; esac\n`,
			{ mode: 0o755 }
		)
		const output = join(dir, 'out')
		execFileSync('bash', ['-e', '-c', BUN_UNPUBLISHED_CHECK], {
			cwd: dir,
			env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_OUTPUT: output },
			stdio: 'pipe',
		})
		return fs.readFileSync(output, 'utf-8')
	}

	it('walks the workspaces and publishes only a version not on npm', () => {
		expect(run(CLEAN, ['@x/a@1.0.0', '@x/b@1.0.0'])).toBe('release=false\n')
		expect(run(CLEAN, ['@x/a@1.0.0'])).toBe('release=true\n')
	})

	it('counts a public root beside private workspaces, and a `.` glob once', () => {
		const lib: Manifests = {
			'package.json': { name: 'lib', version: '2.0.0', workspaces: ['.', 'apps/*'] },
			'apps/demo/package.json': { name: 'demo', version: '0.0.0', private: true },
		}
		expect(run(lib, ['lib@2.0.0'])).toBe('release=false\n')
		expect(run(lib, [])).toBe('release=true\n')
	})

	it('fails the step when the walk fails, rather than reporting nothing to publish', () => {
		expect(() => run({ 'other.json': {} }, [])).toThrow()
	})
})

const PUBLIC = {
	name: '@x/lib',
	version: '1.0.0',
	packageManager: 'bun@1.3.0',
	scripts: { build: 'tsup', test: 'vitest' },
	devDependencies: { vitest: '^4.0.0' },
}

describe('doctor and the fixers on a Bun repo (#1184)', () => {
	async function changesetsRepo(extra: Record<string, unknown> = {}) {
		const dir = repo({ 'package.json': { ...PUBLIC, ...extra }, '.changeset/config.json': {} })
		await fs.outputFile(join(dir, 'bun.lock'), '{}')
		return dir
	}

	it('reports `bun publish specs` for a Bun repo only', async () => {
		const bun = await changesetsRepo({ dependencies: { a: 'workspace:*' } })
		const found = (await runDoctor(bun, { offline: true })).find(
			(r) => r.check === 'bun publish specs'
		)
		expect(found?.status).toBe('drift')
		const pnpm = repo({ 'package.json': { name: 'x', packageManager: 'pnpm@11.0.0' } })
		const checks = (await runDoctor(pnpm, { offline: true })).map((r) => r.check)
		expect(checks).not.toContain('bun publish specs')
	})

	it('`bun publish specs` and the guard skip the same negated workspaces (#1210)', async () => {
		const spec = { version: '1.0.0', dependencies: { a: 'workspace:*' } }
		const root = { private: true }
		const dir = await changesetsRepo({ ...root, workspaces: ['packages/*', '!packages/fixture'] })
		await fs.outputJson(join(dir, 'packages/fixture/package.json'), { name: 'fixture', ...spec })
		const guard = () =>
			spawnSync('bash', ['-c', UNRESOLVED_SPEC_GUARD], { cwd: dir, encoding: 'utf-8' }).status

		expect(guard()).toBe(0)
		expect((await checkBunPublishSpecs(dir, root)).status).toBe('optional-missing')

		await fs.outputJson(join(dir, 'packages/lib/package.json'), { name: 'lib', ...spec })
		expect(guard()).toBe(1)
		const found = await checkBunPublishSpecs(dir, root)
		expect(found.status).toBe('drift')
		expect(found.detail).toBe('lib: dependencies.a is workspace:*')
	})

	it('`fix github-actions` writes the Bun release.yml, and doctor accepts it', async () => {
		vi.spyOn(console, 'log').mockImplementation(() => {})
		vi.spyOn(console, 'error').mockImplementation(() => {})
		const dir = await changesetsRepo()
		await fixCommand('github-actions', { directory: dir, yes: true })
		const release = await fs.readFile(join(dir, '.github/workflows/release.yml'), 'utf-8')
		expect(release).toContain('publish-script: bun changeset publish')
		expect(commands(release)).not.toContain('pnpm')
		const actions = (await runDoctor(dir, { offline: true })).find(
			(r) => r.check === 'GitHub Actions'
		)
		expect(actions?.status).toBe('ok')
		vi.restoreAllMocks()
	})

	it('`changesets-migrate` renders the Bun workflow and lists the root workspace', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {})
		const pkg = {
			...PUBLIC,
			workspaces: ['apps/*'],
			devDependencies: { 'semantic-release': '^25.0.0' },
		}
		const dir = repo({ 'package.json': pkg })
		await fs.outputFile(join(dir, 'bun.lock'), '{}')
		await migrateToChangesets(dir, pkg, async () => ({
			ok: true,
			stdout: '1.0.0',
			stderr: '',
			code: 0,
		}))
		expect((await fs.readJson(join(dir, 'package.json'))).workspaces).toEqual(['.', 'apps/*'])
		const release = await fs.readFile(join(dir, '.github/workflows/release.yml'), 'utf-8')
		expect(release).toContain('publish-script: bun changeset publish')
		expect(await fs.pathExists(join(dir, 'pnpm-workspace.yaml'))).toBe(false)
		vi.restoreAllMocks()
	})

	it('keeps the knip root entry when `.` is a listed workspace', async () => {
		const dir = repo({ 'package.json': { name: 'x', workspaces: ['.', 'apps/*'] } })
		await generateKnipConfig(dir, 'bun')
		const knip = await fs.readJson(join(dir, 'knip.json'))
		expect(Object.keys(knip.workspaces)).toEqual(['.', 'apps/*'])
		expect(knip.workspaces['.'].entry).toBeDefined()
	})
})
