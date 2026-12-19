---
'@rtorcato/repo-tooling': patch
---

`fix lockfile`, the command the docs tell every repo to run, now works beyond JS. On Go, Python, Swift and Rust it runs that language's own target (`go-lockfile`, `python-lockfile`, `swift-lockfile`, `rust-lockfile`). On Kotlin and Perl, which have no lockfile fixer because there is no preset to record, it says so, points to the docs for writing `.repo-tooling.json` by hand, and exits 1 instead of printing `Unknown fix target`. With `--json` the error is `no-lockfile-fixer` (#1144).
