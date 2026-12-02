import { join } from 'node:path'
import fs from 'fs-extra'
import { describe, expect, it, vi } from 'vitest'
import type { GhExec, GhResult } from '../../src/base/github-settings.js'
import { checkRepoMetadata, REPO_METADATA_CHECK } from '../../src/base/repo-metadata.js'
import { useTmpDir } from '../helpers/tmp-dir.js'

const newTmpDir = useTmpDir()

function gitRepo(): string {
	const dir = newTmpDir()
	fs.ensureDirSync(join(dir, '.git'))
	return dir
}

const repo = (over: Record<string, unknown> = {}) =>
	JSON.stringify({
		full_name: 'acme/widget',
		description: 'Widgets for everyone',
		topics: ['widgets', 'typescript', 'cli'],
		...over,
	})

const serve = (r: GhResult): GhExec => vi.fn(async () => r)
const ok = (stdout: string) => serve({ ok: true, stdout, stderr: '', code: 0 })

describe('checkRepoMetadata (#1057)', () => {
	it('passes with a description and 3+ topics', async () => {
		const r = await checkRepoMetadata(gitRepo(), ok(repo()))
		expect(r).toMatchObject({ check: REPO_METADATA_CHECK, status: 'ok' })
		expect(r.detail).toContain('3 topics')
	})

	it('reads the REST repo endpoint gh resolves from the remote', async () => {
		const exec = ok(repo())
		await checkRepoMetadata(gitRepo(), exec)
		expect(exec).toHaveBeenCalledWith(['api', 'repos/{owner}/{repo}'])
	})

	it('fails with no description, and the hint sets only the description', async () => {
		for (const description of [null, '', '   ']) {
			const r = await checkRepoMetadata(gitRepo(), ok(repo({ description })))
			expect(r.status).toBe('drift')
			expect(r.detail).toBe('acme/widget has no description')
			expect(r.hint).toContain('gh repo edit acme/widget --description')
			expect(r.hint).not.toContain('--add-topic')
		}
	})

	it('fails with no topics, and the hint adds topics', async () => {
		const r = await checkRepoMetadata(gitRepo(), ok(repo({ topics: [] })))
		expect(r.status).toBe('drift')
		expect(r.detail).toBe('acme/widget has no topics')
		expect(r.hint).toContain('gh repo edit acme/widget --add-topic')
		expect(r.hint).not.toContain('--description')
	})

	it('names both gaps in one finding when both are missing', async () => {
		const r = await checkRepoMetadata(gitRepo(), ok(repo({ description: null, topics: [] })))
		expect(r.status).toBe('drift')
		expect(r.detail).toBe('acme/widget has no description and no topics')
		expect(r.hint).toMatch(/--description ".+" --add-topic /)
	})

	it('warns, without failing, under 3 topics', async () => {
		const r = await checkRepoMetadata(gitRepo(), ok(repo({ topics: ['widgets', 'cli'] })))
		expect(r.status).toBe('optional-missing')
		expect(r.detail).toContain('only 2 topic(s) (widgets, cli)')
		expect(r.hint).toContain('--add-topic')
	})

	it('never spawns gh outside a git repo', async () => {
		const exec = ok(repo())
		const r = await checkRepoMetadata(newTmpDir(), exec)
		expect(r.status).toBe('skipped')
		expect(r.detail).toContain('not a git repository')
		expect(exec).not.toHaveBeenCalled()
	})

	it.each([
		[{ ok: false, stdout: '', stderr: 'spawn gh ENOENT', code: null }, 'gh not installed'],
		[
			{
				ok: false,
				stdout: '',
				stderr: 'To get started with GitHub CLI, run: gh auth login',
				code: 4,
			},
			'gh not authenticated',
		],
		[
			{
				ok: false,
				stdout: '',
				stderr: 'none of the git remotes point to a known GitHub host',
				code: 1,
			},
			'not a GitHub repo or gh unavailable',
		],
		[{ ok: false, stdout: '', stderr: 'gh timed out', code: null }, 'gh not installed'],
	] as [GhResult, string][])('skips cleanly when gh fails: %#', async (res, why) => {
		const r = await checkRepoMetadata(gitRepo(), serve(res))
		expect(r).toMatchObject({ status: 'skipped', detail: `skipped — ${why}` })
	})

	it('skips on unparseable output or a response with no repo or topics', async () => {
		expect((await checkRepoMetadata(gitRepo(), ok('<html>'))).status).toBe('skipped')
		expect((await checkRepoMetadata(gitRepo(), ok('{}'))).detail).toContain('no GitHub remote')
		const noTopics = JSON.stringify({ full_name: 'acme/widget', description: 'x' })
		expect((await checkRepoMetadata(gitRepo(), ok(noTopics))).status).toBe('skipped')
	})
})
