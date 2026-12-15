import { join } from 'node:path'
import fs from 'fs-extra'
import { describe, expect, it, vi } from 'vitest'
import { runDoctor } from '../../../src/cli/commands/doctor.js'
import { buildPresetConfig, computeFileList } from '../../../src/cli/commands/setup-presets.js'
import { runRustChecks } from '../../../src/languages/rust/checks.js'
import { crateName, generateRustProject } from '../../../src/languages/rust/scaffold.js'
import { useTmpDir } from '../../helpers/tmp-dir.js'

const newTmpDir = useTmpDir()

/** Every file under dir, relative, with forward slashes. */
async function listFiles(dir: string, rel = ''): Promise<string[]> {
	const out: string[] = []
	for (const entry of await fs.readdir(join(dir, rel), { withFileTypes: true })) {
		const child = rel ? `${rel}/${entry.name}` : entry.name
		if (entry.isDirectory()) out.push(...(await listFiles(dir, child)))
		else out.push(child)
	}
	return out
}

describe('crateName', () => {
	it.each([
		['My Rust Lib', 'my-rust-lib'],
		['@acme/thing_x', 'thing_x'],
		['2fa', 'crate-2fa'],
		['---', 'lib'],
	])('%s → %s', (name, expected) => {
		expect(crateName(name)).toBe(expected)
	})
})

describe('rust-library preset', () => {
	it('dry-run lists exactly what the scaffolder writes (plus the lockfile setup adds)', async () => {
		const config = buildPresetConfig('rust-library', 'demo')
		const dir = newTmpDir()
		await generateRustProject(config, dir)
		expect((await listFiles(dir)).sort()).toEqual(
			computeFileList(config)
				.filter((f) => f !== '.repo-tooling.json')
				.sort()
		)
	})

	it('writes a crate that every Rust check is happy with', async () => {
		const dir = newTmpDir()
		await generateRustProject(buildPresetConfig('rust-library', 'demo'), dir)
		for (const r of await runRustChecks(dir)) {
			expect(r.status, `${r.check}: ${r.detail}`).toBe('ok')
		}
		const doctor = await runDoctor(dir)
		for (const check of ['Dependabot', 'CodeQL', 'GitHub Actions', 'Pre-push hook']) {
			expect(doctor.find((r) => r.check === check)?.status, check).toBe('ok')
		}
		expect(await fs.readFile(join(dir, '.editorconfig'), 'utf-8')).toContain('[*.{rs,toml}]')
	})

	it('leaves an existing Cargo.toml alone and writes no source beside it', async () => {
		const dir = newTmpDir()
		const manifest = '[workspace]\nmembers = ["crates/*"]\n'
		await fs.writeFile(join(dir, 'Cargo.toml'), manifest)
		await generateRustProject(buildPresetConfig('rust-library', 'demo'), dir)
		expect(await fs.readFile(join(dir, 'Cargo.toml'), 'utf-8')).toBe(manifest)
		expect(await fs.pathExists(join(dir, 'src'))).toBe(false)
	})

	// #1153: deny.toml is a project's own licence allow-list, bans and ignores.
	it('keeps an existing, customised deny.toml and says so', async () => {
		const dir = newTmpDir()
		const custom = '[licenses]\nallow = ["MIT"]\n'
		await fs.writeFile(join(dir, 'deny.toml'), custom)
		const log = vi.spyOn(console, 'error').mockImplementation(() => {})
		try {
			await generateRustProject(buildPresetConfig('rust-library', 'demo'), dir)
			expect(log).toHaveBeenCalledWith(expect.stringContaining('deny.toml already exists'))
		} finally {
			log.mockRestore()
		}
		expect(await fs.readFile(join(dir, 'deny.toml'), 'utf-8')).toBe(custom)
	})

	it('writes deny.toml on a fresh crate', async () => {
		const dir = newTmpDir()
		await generateRustProject(buildPresetConfig('rust-library', 'demo'), dir)
		expect(await fs.pathExists(join(dir, 'deny.toml'))).toBe(true)
	})
})
