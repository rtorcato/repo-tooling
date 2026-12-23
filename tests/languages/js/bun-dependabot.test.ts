import fs from 'fs-extra'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { checkDependabot } from '../../../src/base/checks.js'
import { codeqlLanguagesFor } from '../../../src/base/codeql.js'
import { fixCommand } from '../../../src/cli/commands/fix.js'
import {
	generateRenovateConfig,
	generateSecurityConfigs,
} from '../../../src/cli/generators/security.js'
import { useTmpDir } from '../../helpers/tmp-dir.js'

const newTmpDir = useTmpDir()
const NOTE = 'no security-update PRs for bun'

async function repo(packageManager: string): Promise<string> {
	const dir = newTmpDir()
	await fs.writeJson(join(dir, 'package.json'), {
		name: 'lib',
		packageManager,
		dependencies: { zod: '^4.0.0' },
	})
	return dir
}

const read = (dir: string, file: string) => fs.readFile(join(dir, file), 'utf-8')

describe('Dependabot and Renovate for Bun (#1185)', () => {
	it('dependabot.yml uses the bun ecosystem and doctor says there are no security PRs', async () => {
		const dir = await repo('bun@1.3.0')
		await generateSecurityConfigs(dir, 'bun')
		const yml = await read(dir, '.github/dependabot.yml')
		expect(yml).not.toMatch(/package-ecosystem: npm|pnpm/)
		expect(yml).toMatchSnapshot()
		const result = await checkDependabot(dir)
		expect(result.status).toBe('ok')
		expect(result.detail).toContain(NOTE)
		// No Bun lockfile is read for alerts either (#1199).
		expect(result.detail).toContain('alerts miss transitive dependencies: run `bun audit`')
	})

	it('an npm block in a Bun repo is drift, and fix dependabot replaces it', async () => {
		const dir = await repo('bun@1.3.0')
		await generateSecurityConfigs(dir) // what a pnpm repo gets
		const before = await checkDependabot(dir)
		expect(before.status).toBe('drift')
		expect(before.detail).toContain('missing `bun` ecosystem')
		await fixCommand('dependabot', { directory: dir, yes: true, json: true })
		expect(await read(dir, '.github/dependabot.yml')).toContain('package-ecosystem: bun')
		expect((await checkDependabot(dir)).status).toBe('ok')
	})

	it('a pnpm repo keeps npm and gets no note', async () => {
		const dir = await repo('pnpm@10.0.0')
		await generateSecurityConfigs(dir)
		expect(await read(dir, '.github/dependabot.yml')).toContain('package-ecosystem: npm')
		expect((await checkDependabot(dir)).detail).not.toContain(NOTE)
	})

	it('covers a Bun package beside a Go module', async () => {
		const dir = await repo('bun@1.3.0')
		await fs.writeFile(join(dir, 'go.mod'), 'module example.com/x\n\ngo 1.25\n')
		await fixCommand('dependabot', { directory: dir, yes: true, json: true })
		const yml = await read(dir, '.github/dependabot.yml')
		expect(yml).toContain('package-ecosystem: bun')
		expect(yml).toContain('package-ecosystem: gomod')
		expect(await codeqlLanguagesFor(dir, ['go'])).toEqual(['go', 'javascript-typescript'])
	})

	it.each([
		['bun@1.3.0', ['npm', 'bun']],
		['pnpm@10.0.0', ['npm']],
	])('renovate.json matches the managers of %s', async (pm, managers) => {
		const dir = await repo(pm)
		await generateRenovateConfig(dir)
		const config = await fs.readJson(join(dir, 'renovate.json'))
		expect(config.packageRules[1].matchManagers).toEqual(managers)
	})
})
