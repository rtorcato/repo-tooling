import { join } from 'node:path'
import fs from 'fs-extra'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { BASE_FIXERS, FixerAbort } from '../../src/base/fixers.js'
import type { GhExec, GhResult } from '../../src/base/github-settings.js'
import {
	checkMilestones,
	closeCompletedMilestones,
	milestoneReleaseWorkflow,
} from '../../src/base/milestones.js'
import { useTmpDir } from '../helpers/tmp-dir.js'

const newTmpDir = useTmpDir()

function gitRepo(): string {
	const dir = newTmpDir()
	fs.ensureDirSync(join(dir, '.git'))
	return dir
}

/** A git repo whose release workflow runs on milestone close, like the preset's. */
function batchedRepo(
	on = 'on:\n  workflow_dispatch:\n  milestone:\n    types: [closed]\n'
): string {
	const dir = gitRepo()
	fs.outputFileSync(
		join(dir, '.github', 'workflows', 'release.yml'),
		`name: Release\n${on}jobs: {}\n`
	)
	return dir
}

const ok = (stdout: string): GhResult => ({ ok: true, stdout, stderr: '', code: 0 })

const milestone = (over: Partial<Record<string, unknown>> = {}) => ({
	number: 1,
	title: 'v1.0 — Stable API',
	state: 'open',
	open_issues: 2,
	closed_issues: 3,
	...over,
})

/**
 * Mirrors `gh api`'s flag-to-method inference: `-f`/`-F` without an explicit
 * `-X` switches the request to POST. So only a real `GET` serves the list — a
 * read that forgets `-X GET` reads as "create milestone" and fails here, the
 * way it does against GitHub.
 */
function ghMethod(args: string[]): string {
	const i = args.indexOf('-X')
	if (i !== -1) return args[i + 1] ?? ''
	return args.includes('-f') || args.includes('-F') ? 'POST' : 'GET'
}

const notFound: GhResult = { ok: false, stdout: '', stderr: 'gh: Not Found (HTTP 404)', code: 1 }
const WORKFLOWS = 'repos/{owner}/{repo}/contents/.github/workflows'

/**
 * Serves the milestone and issue lists, and the default branch's workflows:
 * none (a 404) by default, a name → YAML map, or a failing read. PATCHes and
 * POSTs succeed unless overridden.
 */
function fakeGh(
	milestones: unknown[],
	patch?: GhResult,
	issues: unknown[] = [],
	workflows: Record<string, string> | GhResult | null = null
): GhExec {
	return vi.fn(async (args: string[]) => {
		const method = ghMethod(args)
		const wf = args.find((a) => a.startsWith(WORKFLOWS))
		if (method === 'GET' && wf) {
			if (!workflows) return notFound
			if ('ok' in workflows) return workflows as GhResult
			const files = workflows as Record<string, string>
			if (wf === WORKFLOWS)
				return ok(JSON.stringify(Object.keys(files).map((name) => ({ name, type: 'file' }))))
			const yaml = files[decodeURIComponent(wf.slice(WORKFLOWS.length + 1))]
			return yaml === undefined ? notFound : ok(yaml)
		}
		if (method === 'GET')
			return ok(JSON.stringify(args.some((a) => a.endsWith('/issues')) ? issues : milestones))
		if (method === 'PATCH') return patch ?? ok('{}')
		if (method === 'POST' && args.includes('title=next')) return ok('{}')
		return { ok: false, stdout: '', stderr: `unexpected ${method}`, code: 422 }
	})
}

describe('checkMilestones', () => {
	it('never spawns gh outside a git repo', async () => {
		const exec = fakeGh([])
		expect((await checkMilestones(newTmpDir(), exec)).detail).toContain('not a git repository')
		expect(exec).not.toHaveBeenCalled()
	})

	it('reports a repo that uses no milestones as optional, not drift', async () => {
		const r = await checkMilestones(gitRepo(), fakeGh([]))
		expect(r.status).toBe('optional-missing')
		expect(r.detail).toContain('no milestones')
	})

	it('is ok when every open milestone still has work in it', async () => {
		expect((await checkMilestones(gitRepo(), fakeGh([milestone()]))).status).toBe('ok')
	})

	it('lists milestones with an explicit GET, not gh’s inferred POST', async () => {
		const exec = fakeGh([milestone()])
		await checkMilestones(gitRepo(), exec)
		expect(exec).toHaveBeenCalledWith([
			'api',
			'-X',
			'GET',
			'repos/{owner}/{repo}/milestones',
			'-f',
			'state=all',
			'-F',
			'per_page=100',
		])
	})

	it('flags a 100%-complete milestone left open', async () => {
		const exec = fakeGh([milestone({ open_issues: 0, closed_issues: 6 })])
		const r = await checkMilestones(gitRepo(), exec)
		expect(r.status).toBe('drift')
		expect(r.detail).toContain('100% complete but still open')
	})

	it('flags an empty milestone as a permanent 0%', async () => {
		const r = await checkMilestones(
			gitRepo(),
			fakeGh([milestone(), milestone({ number: 2, title: 'v2', open_issues: 0, closed_issues: 0 })])
		)
		expect(r.status).toBe('drift')
		expect(r.detail).toContain('permanent 0%')
	})

	it('exempts the sole open milestone from the empty check — it is the rolling one', async () => {
		const r = await checkMilestones(
			gitRepo(),
			fakeGh([milestone({ title: 'next', open_issues: 0, closed_issues: 0 })])
		)
		expect(r.status).toBe('ok')
	})

	it('does not drift on a done-and-closed milestone', async () => {
		const closed = milestone({ number: 2, state: 'closed', open_issues: 0, closed_issues: 6 })
		const r = await checkMilestones(gitRepo(), fakeGh([milestone(), closed]))
		expect(r.status).toBe('ok')
		expect(r.detail).not.toContain('warning')
	})

	it('reports no open milestone as optional-missing', async () => {
		const closed = milestone({ state: 'closed', open_issues: 0, closed_issues: 6 })
		const r = await checkMilestones(gitRepo(), fakeGh([closed]))
		expect(r.status).toBe('optional-missing')
		expect(r.hint).toContain('fix milestones')
	})

	it('warns about open feat/fix issues with no milestone, ignoring chores and PRs', async () => {
		const issues = [
			{ number: 7, title: 'feat(cli): add a thing' },
			{ number: 8, title: 'fix: broken thing' },
			{ number: 9, title: 'chore(deps): bump' },
			{ number: 10, title: 'feat: a PR', pull_request: {} },
		]
		const r = await checkMilestones(gitRepo(), fakeGh([milestone()], undefined, issues))
		expect(r.status).toBe('ok')
		expect(r.detail).toContain('2 open feat/fix issue(s) with no milestone: #7, #8')
	})

	it('warns about past-due, closed-with-open-issues and undated milestones', async () => {
		const r = await checkMilestones(
			gitRepo(),
			fakeGh([
				milestone({ title: 'late', due_on: '2000-01-01T00:00:00Z' }),
				milestone({ number: 2, title: 'a' }),
				milestone({ number: 3, title: 'b' }),
				milestone({ number: 4, title: 'left', state: 'closed', open_issues: 1 }),
			])
		)
		expect(r.status).toBe('ok')
		expect(r.detail).toContain('past due: "late"')
		expect(r.detail).toContain('closed with open issues: "left"')
		expect(r.detail).toContain('2 open milestones have no due date')
	})

	it('warns about a catch-all title without making it a fixable drift', async () => {
		const r = await checkMilestones(gitRepo(), fakeGh([milestone({ title: 'Backlog' })]))
		expect(r.status).toBe('ok')
		expect(r.detail).toContain('can never close')
	})

	it('matches post-N and someday titles too', async () => {
		const r = await checkMilestones(gitRepo(), fakeGh([milestone({ title: 'Post-1 cleanup' })]))
		expect(r.detail).toContain('can never close')
	})

	it('reports a finished milestone as ok, not drift, when closing it publishes (#833)', async () => {
		const done = milestone({ title: 'v2.1', open_issues: 0, closed_issues: 4 })
		const r = await checkMilestones(batchedRepo(), fakeGh([done]))
		expect(r.status).toBe('ok')
		expect(r.detail).toContain('ready to ship: "v2.1"')
		expect(r.detail).toContain('.github/workflows/release.yml runs on milestone close')
		expect(r.hint).toBeUndefined()
	})

	it('still flags an empty milestone on a batched repo, without pointing at fix', async () => {
		const r = await checkMilestones(
			batchedRepo(),
			fakeGh([
				milestone({ number: 1, title: 'v2.1', open_issues: 0, closed_issues: 4 }),
				milestone({ number: 2, title: 'Empty', open_issues: 0, closed_issues: 0 }),
			])
		)
		expect(r.status).toBe('drift')
		expect(r.detail).not.toContain('100% complete but still open')
		expect(r.hint).not.toContain('fix milestones')
	})

	it('self-skips (not ok) when the milestone read fails', async () => {
		const exec: GhExec = async () => ({ ok: false, stdout: '', stderr: 'gh error', code: 1 })
		const r = await checkMilestones(gitRepo(), exec)
		expect(r.status).toBe('skipped')
		expect(r.detail).toContain('could not read milestones')
	})
})

describe('closeCompletedMilestones', () => {
	beforeEach(() => {
		vi.spyOn(console, 'error').mockImplementation(() => {})
	})

	it('closes only the 100%-complete ones', async () => {
		const exec = fakeGh([
			milestone({ number: 1, title: 'Done', open_issues: 0, closed_issues: 6 }),
			milestone({ number: 2, title: 'In flight' }),
		])
		expect(await closeCompletedMilestones(gitRepo(), exec)).toEqual(['closed milestone "Done"'])
		expect(exec).toHaveBeenCalledWith([
			'api',
			'-X',
			'PATCH',
			'repos/{owner}/{repo}/milestones/1',
			'-f',
			'state=closed',
		])
	})

	it('opens a rolling "next" milestone when closing leaves none open', async () => {
		const exec = fakeGh([milestone({ title: 'v1', open_issues: 0, closed_issues: 6 })])
		expect(await closeCompletedMilestones(gitRepo(), exec)).toEqual([
			'closed milestone "v1"',
			'opened milestone "next"',
		])
		expect(exec).toHaveBeenCalledWith([
			'api',
			'-X',
			'POST',
			'repos/{owner}/{repo}/milestones',
			'-f',
			'title=next',
		])
	})

	it('opens "next" in a repo with no milestones when targeted', async () => {
		expect(await closeCompletedMilestones(gitRepo(), fakeGh([]))).toEqual([
			'opened milestone "next"',
		])
	})

	it('will not reuse a closed "next" title', async () => {
		const exec = fakeGh([milestone({ title: 'next', state: 'closed', open_issues: 0 })])
		expect(await closeCompletedMilestones(gitRepo(), exec)).toEqual([])
	})

	it('never deletes an empty milestone', async () => {
		const exec = fakeGh([milestone({ open_issues: 0, closed_issues: 0 })])
		expect(await closeCompletedMilestones(gitRepo(), exec)).toEqual([])
		expect(vi.mocked(exec).mock.calls.every((c) => !c[0].includes('DELETE'))).toBe(true)
	})

	it('is a no-op outside a git repo', async () => {
		const exec = fakeGh([])
		expect(await closeCompletedMilestones(newTmpDir(), exec)).toEqual([])
		expect(exec).not.toHaveBeenCalled()
	})

	it('refuses to close a milestone when that would publish (#833)', async () => {
		const exec = fakeGh([milestone({ title: 'v2.1', open_issues: 0, closed_issues: 4 })])
		const err = await closeCompletedMilestones(batchedRepo(), exec).catch((e: unknown) => e)
		expect(err).toBeInstanceOf(FixerAbort)
		expect((err as FixerAbort).code).toBe('milestone-close-publishes')
		expect((err as FixerAbort).message).toContain('closing publishes a release')
		expect(vi.mocked(exec).mock.calls.every((c) => !c[0].includes('PATCH'))).toBe(true)
	})

	it('refuses when only the default branch runs on milestone close (#838)', async () => {
		const exec = fakeGh(
			[milestone({ title: 'v2.1', open_issues: 0, closed_issues: 4 })],
			undefined,
			[],
			{
				'ci.yml': 'on: [push]\n',
				'release.yml': 'on:\n  milestone:\n    types: [closed]\n',
			}
		)
		const err = await closeCompletedMilestones(gitRepo(), exec).catch((e: unknown) => e)
		expect(err).toBeInstanceOf(FixerAbort)
		expect((err as FixerAbort).code).toBe('milestone-close-publishes')
		expect((err as FixerAbort).message).toContain('release.yml on the default branch')
		expect(vi.mocked(exec).mock.calls.every((c) => !c[0].includes('PATCH'))).toBe(true)
	})

	it('fails closed when the default branch workflows cannot be read (#838)', async () => {
		const exec = fakeGh(
			[milestone({ title: 'v2.1', open_issues: 0, closed_issues: 4 })],
			undefined,
			[],
			{ ok: false, stdout: '', stderr: 'gh: Bad credentials (HTTP 401)', code: 1 }
		)
		const err = await closeCompletedMilestones(gitRepo(), exec).catch((e: unknown) => e)
		expect(err).toBeInstanceOf(FixerAbort)
		expect((err as FixerAbort).code).toBe('milestone-close-unverified')
		expect(vi.mocked(exec).mock.calls.every((c) => !c[0].includes('PATCH'))).toBe(true)
	})

	it('reads the default branch, not a ref, and only when something would close', async () => {
		const exec = fakeGh([milestone()])
		await closeCompletedMilestones(gitRepo(), exec)
		expect(vi.mocked(exec).mock.calls.some((c) => c[0].some((a) => a.startsWith(WORKFLOWS)))).toBe(
			false
		)
		const done = fakeGh([milestone({ open_issues: 0, closed_issues: 4 })], undefined, [], {
			'ci.yml': 'on: [push]\n',
		})
		expect(await closeCompletedMilestones(gitRepo(), done)).toContain(
			'closed milestone "v1.0 — Stable API"'
		)
		expect(done).toHaveBeenCalledWith(['api', WORKFLOWS])
	})

	it('still opens "next" on a batched repo when nothing needs closing', async () => {
		expect(await closeCompletedMilestones(batchedRepo(), fakeGh([]))).toEqual([
			'opened milestone "next"',
		])
	})
})

describe('milestoneReleaseWorkflow', () => {
	it.each([
		['block', 'on:\n  milestone:\n    types: [closed]\n'],
		['block list', 'on:\n  - push\n  - milestone\n'],
		['inline list', 'on: [push, milestone]\n'],
		['scalar', 'on: milestone\n'],
	])('finds a %s milestone trigger', async (_, on) => {
		expect(await milestoneReleaseWorkflow(batchedRepo(on))).toBe('.github/workflows/release.yml')
	})

	it('ignores workflows without one, and commented-out triggers', async () => {
		expect(await milestoneReleaseWorkflow(gitRepo())).toBeNull()
		expect(
			await milestoneReleaseWorkflow(batchedRepo('on:\n  workflow_dispatch:\n  # milestone:\n'))
		).toBeNull()
	})

	// Root reads a 000 file, so this says nothing there.
	it.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
		'cannot rule a trigger out past a workflow it may not read, and closes nothing (#1245)',
		async () => {
			const dir = batchedRepo()
			fs.chmodSync(join(dir, '.github', 'workflows', 'release.yml'), 0o000)
			const done = milestone({ open_issues: 0, closed_issues: 6 })
			const exec = fakeGh([done])

			expect(await milestoneReleaseWorkflow(dir)).toBeUndefined()
			expect((await checkMilestones(dir, exec)).detail).not.toContain('still open')
			await expect(closeCompletedMilestones(dir, exec)).rejects.toThrow("can't be read")
			expect(exec).not.toHaveBeenCalledWith(expect.arrayContaining(['PATCH']))
		}
	)
})

describe('milestones fixer', () => {
	it('is explicitOnly, so a bulk `fix --yes` never closes a milestone (#833)', () => {
		expect(BASE_FIXERS.find((f) => f.target === 'milestones')?.explicitOnly).toBe(true)
	})
})
