---
'@rtorcato/repo-tooling': patch
---

`doctor`'s Rust CI check no longer counts a CI that only installs `cargo-deny` (or has a step named "cargo deny") as running the gate; it needs `cargo deny … check` or the `cargo-deny-action` (#1149).
