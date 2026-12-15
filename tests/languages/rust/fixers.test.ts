import { join } from 'node:path'
import fs from 'fs-extra'
import { describe, expect, it } from 'vitest'
import { BASE_FIXERS } from '../../../src/base/fixers.js'
import { runDoctor } from '../../../src/cli/commands/doctor.js'
import { getFixTargetForCheck } from '../../../src/cli/commands/fix-targets.js'
import {
	dependabotConfigDeltas,
	dependabotEcosystemFor,
	generateDependabotConfig,
} from '../../../src/cli/generators/security.js'
import { readLockfile } from '../../../src/cli/utils/lockfile.js'
import { GO_FIXERS } from '../../../src/languages/go/fixers.js'
import { FIXERS } from '../../../src/languages/js/fixers.js'
import { PERL_FIXERS } from '../../../src/languages/perl/fixers.js'
import { PYTHON_FIXERS } from '../../../src/languages/python/fixers.js'
import { runRustChecks } from '../../../src/languages/rust/checks.js'
import { RUST_FIXERS } from '../../../src/languages/rust/fixers.js'
import { SWIFT_FIXERS } from '../../../src/languages/swift/fixers.js'
import { useTmpDir } from '../../helpers/tmp-dir.js'

const newTmpDir = useTmpDir()

function fixer(target: string) {
	const found = RUST_FIXERS.find((f) => f.target === target)
	if (!found) throw new Error(`no rust fixer: ${target}`)
	return found
}

const ctx = (targetDir: string) => ({
	targetDir,
	pkg: null,
	result: { check: 'x', status: 'missing' as const, detail: '' },
	lock: null,
})

async function rustRepo(dir: string): Promise<string> {
	await fs.writeFile(join(dir, 'Cargo.toml'), '[package]\nname = "x"\n')
	return dir
}

describe('rust fixers', () => {
	it('every fixer resolves a check doctor actually emits for a Rust repo', async () => {
		const emitted = new Set((await runDoctor(await rustRepo(newTmpDir()))).map((r) => r.check))
		for (const f of RUST_FIXERS) {
			for (const check of f.appliesTo) {
				expect(emitted, `${f.target} → ${check}`).toContain(check)
				expect(getFixTargetForCheck(check, 'rust'), check).toBeTruthy()
			}
		}
	})

	it('uses target names that do not collide with the other fixer sets', () => {
		const taken = new Set(
			[
				...FIXERS,
				...BASE_FIXERS,
				...SWIFT_FIXERS,
				...PYTHON_FIXERS,
				...PERL_FIXERS,
				...GO_FIXERS,
			].map((f) => f.target)
		)
		for (const f of RUST_FIXERS) expect(taken).not.toContain(f.target)
	})

	it('turns every Rust check it can fix green', async () => {
		const dir = await rustRepo(newTmpDir())
		await fs.writeFile(join(dir, '.gitignore'), '.env\n')
		for (const target of ['rust-toolchain', 'cargo-deny', 'rust-gitignore', 'rust-ci']) {
			await fixer(target).run(ctx(dir))
		}
		for (const r of await runRustChecks(dir)) {
			expect(r.status, `${r.check}: ${r.detail}`).toBe('ok')
		}
		expect(await fs.readFile(join(dir, '.gitignore'), 'utf-8')).toBe(
			'.env\n\n# Cargo build output\n/target/\n'
		)
	})

	it('writes hooks and a lockfile', async () => {
		const dir = await rustRepo(newTmpDir())
		await fixer('rust-git-hooks').run(ctx(dir))
		expect(await fs.readFile(join(dir, '.githooks', 'pre-push'), 'utf-8')).toContain('cargo test')
		await fixer('rust-lockfile').run(ctx(dir))
		expect((await readLockfile(dir))?.record.config).toMatchObject({ language: 'rust' })
	})

	it('writes a Dependabot config with all three ecosystems', async () => {
		const dir = await rustRepo(newTmpDir())
		const ecosystem = await dependabotEcosystemFor(dir)
		expect(ecosystem).toBe('cargo')
		await generateDependabotConfig(dir, ecosystem)
		const config = await fs.readFile(join(dir, '.github', 'dependabot.yml'), 'utf-8')
		expect(config).toContain('package-ecosystem: rust-toolchain')
		expect(dependabotConfigDeltas(config, 'cargo')).toEqual([])
	})
})
