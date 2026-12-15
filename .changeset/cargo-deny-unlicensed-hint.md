---
'@rtorcato/repo-tooling': patch
---

`fix cargo-deny` now prints a hint when `Cargo.toml` has no `license` or `license-file`, since `cargo deny` fails such a crate as unlicensed. It still never edits `Cargo.toml`. The Rust reference page explains the two ways out.
