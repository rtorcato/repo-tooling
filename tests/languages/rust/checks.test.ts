import { join } from 'node:path'
import fs from 'fs-extra'
import { describe, expect, it } from 'vitest'
import { runDoctor } from '../../../src/cli/commands/doctor.js'
import { dependabotConfigDeltas } from '../../../src/cli/generators/security.js'
import {
	checkRustCI,
	checkRustGitignore,
	runRustChecks,
} from '../../../src/languages/rust/checks.js'
import { useTmpDir } from '../../helpers/tmp-dir.js'

const newTmpDir = useTmpDir()

const status = (results: Awaited<ReturnType<typeof runRustChecks>>, check: string) =>
	results.find((r) => r.check === check)?.status

async function workflow(dir: string, contents: string) {
	await fs.outputFile(join(dir, '.github', 'workflows', 'ci.yml'), contents)
}

const GATES = [
	'cargo fmt --all --check',
	'cargo clippy --all-targets -- -D warnings',
	'cargo test',
	'cargo deny check',
]
const runs = (commands: string[]) => commands.map((c) => `      - run: ${c}`).join('\n')

describe('checkRustCI', () => {
	it('is missing without any CI file', async () => {
		expect((await checkRustCI(newTmpDir())).status).toBe('missing')
	})

	it('is ok when all four gates run', async () => {
		const dir = newTmpDir()
		await workflow(dir, runs(GATES))
		expect((await checkRustCI(dir)).status).toBe('ok')
	})

	it.each([
		['fmt --check', 0, 'cargo fmt --all'],
		['clippy -D warnings', 1, 'cargo clippy --all-targets'],
		['cargo test', 2, 'cargo build'],
		['cargo deny', 3, 'cargo build'],
	])('drifts without %s', async (_label, index, replacement) => {
		const dir = newTmpDir()
		await workflow(dir, runs(GATES.map((g, i) => (i === index ? replacement : g))))
		expect((await checkRustCI(dir)).status).toBe('drift')
	})

	it('accepts the deny action, nextest and RUSTFLAGS', async () => {
		const dir = newTmpDir()
		await workflow(
			dir,
			`env:\n  RUSTFLAGS: "-Dwarnings"\n${runs([
				'cargo +nightly fmt -- --check',
				'cargo clippy',
				'cargo nextest run',
			])}\n      - uses: EmbarkStudios/cargo-deny-action@v2\n`
		)
		expect((await checkRustCI(dir)).status).toBe('ok')
	})

	it('does not count a step that only installs or names cargo-deny', async () => {
		const dir = newTmpDir()
		await workflow(
			dir,
			`${runs(GATES.slice(0, 3))}\n      - name: cargo deny\n        run: cargo install --locked cargo-deny\n`
		)
		const result = await checkRustCI(dir)
		expect(result.status).toBe('drift')
		expect(result.detail).toContain('cargo deny')
	})

	it('counts cargo deny with options before check', async () => {
		const dir = newTmpDir()
		await workflow(dir, runs([...GATES.slice(0, 3), 'cargo deny --all-features check advisories']))
		expect((await checkRustCI(dir)).status).toBe('ok')
	})

	it('does not count a command named only in a comment', async () => {
		const dir = newTmpDir()
		await workflow(dir, `${runs(GATES.slice(0, 3))}\n      # cargo deny check, one day\n`)
		expect((await checkRustCI(dir)).detail).toContain('cargo deny')
	})
})

describe('checkRustGitignore', () => {
	it.each(['target', '/target', '/target/', '**/target/'])('is ok with %s', async (line) => {
		const dir = newTmpDir()
		await fs.writeFile(join(dir, '.gitignore'), `${line}\n`)
		expect((await checkRustGitignore(dir)).status).toBe('ok')
	})

	it('drifts when only a lookalike is ignored', async () => {
		const dir = newTmpDir()
		await fs.writeFile(join(dir, '.gitignore'), 'targets.json\n# target\n')
		expect((await checkRustGitignore(dir)).status).toBe('drift')
	})
})

describe('rust-toolchain and deny.toml', () => {
	it.each([
		['rust-toolchain.toml', '[toolchain]\nchannel = "1.100.1"\n', 'ok'],
		['rust-toolchain', '1.100.1\n', 'ok'],
		['rust-toolchain.toml', '[toolchain]\nprofile = "minimal"\n', 'drift'],
	])('%s → %s', async (file, contents, expected) => {
		const dir = newTmpDir()
		await fs.writeFile(join(dir, file), contents)
		expect(status(await runRustChecks(dir), 'rust-toolchain')).toBe(expected)
	})

	it('reads deny.toml from .cargo/ too, and drifts on an empty one', async () => {
		const dir = newTmpDir()
		await fs.outputFile(join(dir, '.cargo', 'deny.toml'), '[licenses]\nallow = ["MIT"]\n')
		expect(status(await runRustChecks(dir), 'cargo-deny')).toBe('ok')
		const empty = newTmpDir()
		await fs.writeFile(join(empty, 'deny.toml'), '# nothing yet\n')
		expect(status(await runRustChecks(empty), 'cargo-deny')).toBe('drift')
	})
})

describe('doctor on a Rust repo', () => {
	it('runs the Rust suite and no JS checks', async () => {
		const dir = newTmpDir()
		await fs.writeFile(join(dir, 'Cargo.toml'), '[workspace]\nmembers = ["crates/*"]\n')
		const results = await runDoctor(dir)
		const checks = results.map((r) => r.check)
		expect(results.find((r) => r.check === 'language')?.detail).toContain('Rust')
		expect(checks).toContain('Rust CI')
		expect(checks).toContain('Action pins')
		expect(checks).not.toContain('package.json')
		expect(checks).not.toContain('Biome')
	})
})

describe('dependabot for cargo', () => {
	const groups = 'production-minor:\ndev-minor:\nmajor-updates:\n'
	const entry = (name: string) => `  - package-ecosystem: "${name}"\n`

	it('wants cargo, rust-toolchain and github-actions entries', () => {
		expect(dependabotConfigDeltas(groups + entry('cargo'), 'cargo')).toEqual([
			'missing `rust-toolchain` ecosystem',
			'missing `github-actions` ecosystem',
		])
		const all = ['cargo', 'rust-toolchain', 'github-actions'].map(entry).join('')
		expect(dependabotConfigDeltas(groups + all, 'cargo')).toEqual([])
	})

	it('asks nothing new of other ecosystems', () => {
		expect(dependabotConfigDeltas(groups, 'npm')).toEqual([])
	})
})
