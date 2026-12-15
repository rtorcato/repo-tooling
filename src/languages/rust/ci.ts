/**
 * Rust CI generation (#1095), built on the language-agnostic skeleton in
 * `src/base/ci.ts`. No `setup-node`, no `pnpm`: rustup is already on GitHub's
 * runners, and it installs whatever rust-toolchain.toml pins.
 *
 * Nothing is read from the repo. The toolchain comes from rust-toolchain.toml
 * at run time and Cargo.lock is detected at run time, so the workflow is the
 * same text for a crate and a workspace.
 */
import { type CiJob, type GitLabSpec, renderGitHubWorkflow, renderGitLabCI } from '../../base/ci.js'

/**
 * The toolchain a new project pins, matching `tooling/rust/rust-toolchain.toml`.
 *
 * ponytail: a constant, bumped by hand, like `LATEST_GO`. A scaffolded repo's
 * own Dependabot `rust-toolchain` block moves it from there.
 */
export const LATEST_RUST = '1.100.1'

/**
 * cargo-deny for the GitLab job, which installs it. The GitHub job uses
 * cargo-deny-action, pinned by SHA in `src/base/action-pins.ts`.
 */
export const CARGO_DENY_VERSION = '0.22.3'

/**
 * Fails when a committed Cargo.lock no longer matches the manifests. A step of
 * its own rather than `--locked` on every command, so a repo that leaves the
 * lockfile out of git still passes.
 */
const LOCK_CHECK = 'if [ -f Cargo.lock ]; then cargo fetch --locked; fi'

const FMT = 'cargo fmt --all --check'
const CLIPPY = 'cargo clippy --workspace --all-targets --all-features -- -D warnings'
const TEST = 'cargo test --workspace --all-features'

/**
 * `persist-credentials: false` because nothing in these jobs pushes, so the
 * token has no reason to sit in .git/config while third-party build scripts
 * run.
 */
const CHECKOUT = `      - name: 📦 Checkout repository
        uses: actions/checkout@v7
        with:
          persist-credentials: false`

export function rustGithubJobs(): CiJob[] {
	return [
		{
			id: 'test',
			extra: '    name: fmt + clippy + test',
			steps: `${CHECKOUT}

      # Installs what rust-toolchain.toml pins. The components are added by name
      # for a toolchain file that doesn't list them.
      - name: 🦀 Install toolchain
        run: |
          rustup toolchain install
          rustup component add rustfmt clippy

      - name: 🔒 Cargo.lock is current
        run: ${LOCK_CHECK}

      - name: 🎨 cargo fmt
        run: ${FMT}

      - name: 🔍 cargo clippy
        run: ${CLIPPY}

      - name: 🧪 cargo test
        run: ${TEST}`,
		},
		{
			id: 'deny',
			extra: '    name: cargo deny',
			steps: `${CHECKOUT}

      - name: 🛡️ cargo deny
        uses: EmbarkStudios/cargo-deny-action@v2`,
		},
	]
}

export function renderRustWorkflow(): string {
	return renderGitHubWorkflow(rustGithubJobs())
}

/** GitLab runs the same commands in the official Rust image. */
function rustGitlabSpec(): GitLabSpec {
	return {
		image: `rust:${LATEST_RUST}`,
		preamble: `default:
  before_script:
    - rustup component add rustfmt clippy`,
		jobs: [
			{ id: 'lint', stage: 'lint', script: [FMT, CLIPPY] },
			{ id: 'test', stage: 'test', script: [LOCK_CHECK, TEST] },
			{
				id: 'deny',
				stage: 'test',
				script: [
					`cargo install --locked cargo-deny --version ${CARGO_DENY_VERSION}`,
					'cargo deny check',
				],
			},
		],
	}
}

export function renderRustGitLabCI(): string {
	return renderGitLabCI(rustGitlabSpec())
}
