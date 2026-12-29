---
title: Rust
description: The rust-library preset, the toolchain and cargo-deny configs, and the Rust checks doctor runs on a crate or Cargo workspace.
---

:::note Partial support
Rust is a partial language module: see the [supported stack](../guides/supported-stack.md). `doctor`, `fix` and the `rust-library` preset work, with no guarantees.
:::

`doctor` and `fix` detect a crate or Cargo workspace from a `Cargo.toml` at the repo root and layer Rust-specific checks on top of the language-agnostic ones (CI, Dependabot, CodeQL, GitHub repo settings). A `Cargo.toml` beats a root `package.json` that ships no JS (no `main`, `exports` or `bin`), so a Rust repo whose `package.json` only drives tooling is still audited as Rust.

A JS app with a Rust backend has no entry point either, so a `package.json` that depends on an app framework (`next`, `vite`, `nuxt`, `astro`, `@sveltejs/kit`, `@angular/core`, `@remix-run/dev`, `@react-router/dev` or `react-scripts`) stays JS. If the guess is wrong for your repo, set `"language": "rust"` or `"js"` in `.repo-tooling.json`'s `record.config`; it wins while that language's manifest is there. A repo is audited as one language, but Dependabot covers both: `npm` and `cargo`. The `rust-toolchain` entry is only written for a repo audited as Rust.

The standard here is **a pinned toolchain, `cargo fmt --check`, `cargo clippy -D warnings`, `cargo test` and `cargo deny`**, with Dependabot on `cargo`, `rust-toolchain` and `github-actions`.

## Scaffolding

```bash
npx @rtorcato/repo-tooling setup --preset rust-library -d ./my-crate --yes
```

The project name becomes the crate name, lowercased. The wizard asks for the name only.

`rust-library` writes:

- `Cargo.toml` (edition 2024) and `src/lib.rs` with a test, so CI is green on the first push
- `rust-toolchain.toml`, `deny.toml`, `.gitignore` and `.editorconfig`
- `.github/workflows/ci.yml` (see below), Dependabot, CodeQL (`rust`)
- `.githooks/pre-commit` (`cargo fmt --check`) and `.githooks/pre-push` (clippy and tests)
- README and the AI agent files

An existing `Cargo.toml` is left untouched, and no source files are written beside it. `Cargo.lock` is written by your first `cargo build`; commit it. There is no release automation.

## Checks

| Check | Status when absent | Fix target |
|---|---|---|
| rust-toolchain | `missing` | `rust-toolchain` |
| cargo-deny | `missing` | `cargo-deny` |
| Rust .gitignore | `missing` | `rust-gitignore` |
| Rust CI | `missing` | `rust-ci` |
| Action pins | — | `action-pins` |
| Git hooks / Pre-push hook | `optional-missing` | `rust-git-hooks` |
| GitHub Actions / GitLab CI | `optional-missing` | `rust-ci` / `rust-gitlab-ci` |
| lockfile | `optional-missing` | `rust-lockfile` |

- **rust-toolchain** wants a `channel` in `rust-toolchain.toml` (or the older `rust-toolchain` file).
- **cargo-deny** wants `deny.toml`, `.deny.toml` or `.cargo/deny.toml` with at least one of its `advisories`, `licenses`, `bans` or `sources` sections.
- **Rust .gitignore** wants `target/` ignored. `fix rust-gitignore` appends it and keeps your own entries.
- **Rust CI** pools every workflow (and `.gitlab-ci.yml`) and wants `cargo fmt … --check`, `cargo clippy` with `-D warnings` (on the line or through `RUSTFLAGS`), `cargo test` or `cargo nextest`, and `cargo deny` or its action.
- **Action pins** wants every third-party `uses:` pinned to a full commit SHA. Local actions (`./…`) and `docker://` images are skipped. `fix action-pins` re-pins the actions [repo-tooling has a SHA for](../cli.md#action-pins).

Dependabot and CodeQL come from the base checks. A Cargo repo's `dependabot.yml` needs `cargo`, `rust-toolchain` and `github-actions` entries, and CodeQL scans `rust`. Dependabot counts every Cargo dependency as a production one, so crate bumps are never auto-merged; they wait for a person.

## CI

`fix rust-ci` (and the preset) write a `ci.yml` with two jobs behind the `ci` gate, every action SHA-pinned:

- **test**: installs the toolchain from `rust-toolchain.toml`, checks a committed `Cargo.lock` is current, then `cargo fmt --all --check`, `cargo clippy --workspace --all-targets --all-features -- -D warnings` and `cargo test --workspace --all-features`.
- **deny**: `EmbarkStudios/cargo-deny-action`.

`fix rust-gitlab-ci` writes the GitLab equivalent in the `rust` image.

## Configs

```bash
npx @rtorcato/repo-tooling fix rust-toolchain   # rust-toolchain.toml
npx @rtorcato/repo-tooling fix cargo-deny       # deny.toml
npx @rtorcato/repo-tooling copy rust-toolchain  # the same files, via copy
npx @rtorcato/repo-tooling copy cargo-deny
```

The shipped `deny.toml` allows the MIT, Apache-2.0 and Unicode-3.0 licences. Add the ones your dependencies use; `cargo deny` names any it rejects.

`cargo deny` also checks your own crate, and a crate from `cargo new` has no `license`, so it fails with `error[unlicensed]`. `fix cargo-deny` prints a hint when `Cargo.toml` has no `license` or `license-file`; it never edits `Cargo.toml`. Either:

- add `license = "<SPDX id>"` (or `license-file`) under `[package]`, or
- for a crate you don't publish, set `publish = false` and add this to `deny.toml`:

```toml
[licenses.private]
ignore = true
```

`setup --preset rust-library` already writes `license = "MIT"`.
