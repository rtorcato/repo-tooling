import fs from 'fs-extra'
import { describe, expect, it } from 'vitest'
import {
	LATEST_RUST,
	renderRustGitLabCI,
	renderRustWorkflow,
} from '../../../src/languages/rust/ci.js'

describe('renderRustWorkflow', () => {
	const workflow = renderRustWorkflow()

	it('runs fmt, clippy, test and deny behind the gate', () => {
		expect(workflow).toContain('cargo fmt --all --check')
		expect(workflow).toContain(
			'cargo clippy --workspace --all-targets --all-features -- -D warnings'
		)
		expect(workflow).toContain('cargo test --workspace --all-features')
		expect(workflow).toContain('needs: [check-skip, test, deny]')
	})

	it('checks Cargo.lock only when it is committed', () => {
		expect(workflow).toContain('if [ -f Cargo.lock ]; then cargo fetch --locked; fi')
	})

	it('pins every action to a commit SHA and persists no credentials', () => {
		const uses = [...workflow.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1])
		expect(uses.length).toBeGreaterThan(0)
		for (const ref of uses) expect(ref).toMatch(/@[0-9a-f]{40}$/)
		expect(workflow.match(/persist-credentials: false/g)).toHaveLength(2)
	})
})

describe('renderRustGitLabCI', () => {
	it('runs the same gates on the pinned toolchain image', () => {
		const gitlab = renderRustGitLabCI()
		expect(gitlab).toContain(`image: rust:${LATEST_RUST}`)
		expect(gitlab).toContain('cargo deny check')
	})
})

describe('tooling/rust/rust-toolchain.toml', () => {
	it('pins the release LATEST_RUST names', async () => {
		const toml = await fs.readFile('tooling/rust/rust-toolchain.toml', 'utf-8')
		expect(toml).toContain(`channel = "${LATEST_RUST}"`)
	})
})
