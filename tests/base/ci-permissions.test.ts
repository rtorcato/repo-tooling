import os from 'node:os'
import path from 'node:path'
import fs from 'fs-extra'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { checkCiPermissions } from '../../src/base/checks.js'
import { renderGitHubWorkflow } from '../../src/base/ci.js'
import { BASE_FIXERS } from '../../src/base/fixers.js'

const fixer = BASE_FIXERS.find((f) => f.target === 'ci-permissions') as (typeof BASE_FIXERS)[number]
const generated = renderGitHubWorkflow([{ id: 'test', steps: '      - run: npm test' }])
/** A ci.yml from before #1103: the same file without the top-level block. */
const legacy = generated.replace(/^permissions:\n {2}contents: read\n\n/m, '')
const custom = (body: string) => `${legacy}\n  deploy:\n    runs-on: ubuntu-latest\n${body}\n`

describe('CI token permissions (#1123)', () => {
	let dir: string
	const ciPath = () => path.join(dir, '.github', 'workflows', 'ci.yml')
	const write = (yaml: string) => fs.outputFile(ciPath(), yaml)
	const read = () => fs.readFile(ciPath(), 'utf-8')
	const fix = async () =>
		fixer.run({
			targetDir: dir,
			pkg: null,
			result: await checkCiPermissions(dir),
			lock: null,
			assumeYes: true,
		})

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ci-perms-'))
	})
	afterEach(async () => {
		await fs.remove(dir)
	})

	it('is ok without a ci.yml, on a generated one and on a hand-written one', async () => {
		expect((await checkCiPermissions(dir)).status).toBe('ok')
		await write(generated)
		expect((await checkCiPermissions(dir)).status).toBe('ok')
		await write('name: mine\njobs:\n  test:\n    runs-on: ubuntu-latest\n')
		expect((await checkCiPermissions(dir)).status).toBe('ok')
	})

	it('flags a generated ci.yml with no top-level permissions', async () => {
		expect(legacy).not.toBe(generated)
		await write(legacy)
		const result = await checkCiPermissions(dir)
		expect(result.status).toBe('drift')
		expect(result.detail).toContain('`check-skip`, `test`')
		// The gate declares `permissions: {}` itself.
		expect(result.detail).not.toContain('`ci`')
	})

	it('is not fooled by a `permissions:` step input', async () => {
		await write(custom('    steps:\n      - uses: a/b@v1\n        with:\n          permissions: x'))
		expect((await checkCiPermissions(dir)).detail).toContain('`deploy`')
	})

	it('adds the block in place and keeps the repo own jobs', async () => {
		const mine = custom('    steps:\n      - run: ./deploy.sh')
		await write(mine)
		expect((await fix()).filesWritten).toEqual([path.join('.github', 'workflows', 'ci.yml')])
		const after = await read()
		expect(after.replace('permissions:\n  contents: read\n\njobs:', 'jobs:')).toBe(mine)
		expect((await checkCiPermissions(dir)).status).toBe('ok')
	})

	it.each([
		'    steps:\n      - run: git push origin HEAD',
		'    steps:\n      - run: git -C site push origin HEAD',
		'    steps:\n      - run: git -c user.name=x -c user.email=y push',
		'    steps:\n      - run: git -C "my site" push',
		'    steps:\n      - run: git --git-dir=.git --no-pager push',
		'    steps:\n      - run: git --work-tree site push',
		'    steps:\n      - run: gh pr comment\n        env:\n          GH_TOKEN: ${{ github.token }}',
		'    steps:\n      - run: npm publish',
		'    steps:\n      - run: npx semantic-release',
	])('refuses when a job may write with the inherited token: %s', async (body) => {
		await write(custom(body))
		await expect(fix()).rejects.toThrow(/`deploy` may write/)
		expect(await read()).toBe(custom(body))
	})

	const token = '${{ github.token }}'
	const withTop = (block: string) =>
		custom('    steps:\n      - run: gh pr comment').replace(/^jobs:/m, () => `${block}\n\njobs:`)

	it.each([
		`env:\n  GH_TOKEN: ${token}`,
		'env:\n  FOO: bar\n\n# why\n  TOKEN: ${{ secrets.GITHUB_TOKEN }}',
		`env: { GH_TOKEN: '${token}' }`,
		`env:\r\n  GH_TOKEN: ${token}`,
	])('refuses when the workflow-level env passes the token (#1133): %j', async (block) => {
		await write(withTop(block))
		await expect(fix()).rejects.toThrow(/workflow-level `env:`/)
		expect(await read()).toBe(withTop(block))
	})

	it('sees a workflow-level env written below `jobs:`', async () => {
		const mine = `${custom('    steps:\n      - run: gh pr comment')}env:\n  GH_TOKEN: ${token}\n`
		await write(mine)
		await expect(fix()).rejects.toThrow(/workflow-level `env:`/)
	})

	it.each([
		'env:\n  NODE_ENV: test',
		`env:\n  # GH_TOKEN: ${token}\n  NODE_ENV: test`,
		'env:\n  GH_TOKEN: ${{ secrets.OWN_PAT }}',
	])('adds the block beside a workflow-level env without the token: %j', async (block) => {
		await write(withTop(block))
		expect((await fix()).filesWritten).toHaveLength(1)
	})

	it('leaves a writing job that has its own permissions to it', async () => {
		await write(
			custom('    permissions:\n      contents: write\n    steps:\n      - run: git push')
		)
		expect((await fix()).filesWritten).toHaveLength(1)
	})
})
