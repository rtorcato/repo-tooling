import os from 'node:os'
import path from 'node:path'
import fs from 'fs-extra'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FixerAbort } from '../../../src/base/fixer-abort.js'
import { setWriteRoot } from '../../../src/base/safe-fs.js'
import { buildPresetConfig } from '../../../src/cli/commands/setup-presets.js'
import { PYTHON_FIXERS } from '../../../src/languages/python/fixers.js'
import { generatePythonProject, lockWithUv } from '../../../src/languages/python/scaffold.js'

// `uv lock` writes uv.lock from its own process, past safe-fs (#1096).

const spawnSync = vi.hoisted(() => vi.fn(() => ({ status: 0 })))
vi.mock('node:child_process', async (importOriginal) => ({
	...(await importOriginal<typeof import('node:child_process')>()),
	spawnSync,
}))

let tmp: string
let repo: string
let outside: string

beforeEach(async () => {
	spawnSync.mockClear()
	tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'uv-lock-'))
	repo = path.join(tmp, 'repo')
	outside = path.join(tmp, 'outside')
	await fs.ensureDir(repo)
	await fs.ensureDir(outside)
	// Dangling, the case `pathExists` reads as "no lockfile yet".
	await fs.symlink(path.join(outside, 'victim'), path.join(repo, 'uv.lock'))
	setWriteRoot(repo)
})

afterEach(async () => {
	setWriteRoot(undefined)
	await fs.remove(tmp)
})

const refused = { code: 'symlink-outside-repo' }

describe('uv lock write guard', () => {
	it('refuses before spawning uv', async () => {
		await expect(lockWithUv(repo)).rejects.toThrow(FixerAbort)
		await expect(lockWithUv(repo)).rejects.toMatchObject(refused)
		expect(spawnSync).not.toHaveBeenCalled()
	})

	it('covers the workspace root lockfile, seen from a member', async () => {
		const member = path.join(repo, 'packages', 'member')
		await fs.ensureDir(member)
		await expect(lockWithUv(member)).rejects.toMatchObject(refused)
		expect(spawnSync).not.toHaveBeenCalled()
	})

	it('covers `fix uv-lock`', async () => {
		const fixer = PYTHON_FIXERS.find((f) => f.target === 'uv-lock')
		const run = fixer?.run({
			targetDir: repo,
			pkg: null,
			result: { check: 'uv', status: 'missing', detail: '' },
			lock: null,
		})
		await expect(run).rejects.toMatchObject(refused)
		expect(spawnSync).not.toHaveBeenCalled()
	})

	it('covers `setup`', async () => {
		const config = buildPresetConfig('python-library', 'demo')
		await expect(generatePythonProject(config, repo, { lock: true })).rejects.toMatchObject(refused)
		expect(spawnSync).not.toHaveBeenCalled()
	})

	it('runs uv for an ordinary repo', async () => {
		await fs.remove(path.join(repo, 'uv.lock'))
		await expect(lockWithUv(repo)).resolves.toBe(true)
		expect(spawnSync).toHaveBeenCalledOnce()
	})
})
