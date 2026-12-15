---
"@rtorcato/repo-tooling": minor
---

Partial Rust support (#1095). A repo with a root `Cargo.toml` is detected as Rust, except a JS app (a `package.json` that ships an entry point or depends on an app framework), which stays JS and gets a `cargo` Dependabot entry beside `npm`. `doctor` checks for `rust-toolchain.toml`, `deny.toml`, `target/` in `.gitignore`, CI running `cargo fmt --check`, `cargo clippy -D warnings`, `cargo test` and `cargo deny`, SHA-pinned actions and git hooks; Dependabot expects `cargo`, `rust-toolchain` and `github-actions` entries and CodeQL scans `rust`. `fix` gains `rust-toolchain`, `cargo-deny`, `rust-gitignore`, `rust-git-hooks`, `rust-ci`, `rust-gitlab-ci` and `rust-lockfile`, and `setup --preset rust-library` scaffolds a crate with all of it.
