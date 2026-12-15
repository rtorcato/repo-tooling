---
"@rtorcato/repo-tooling": patch
---

The generated `ci` gate now passes only when every needed job is `success` or `skipped`. Before, a job that was never assigned a runner reported `abandoned` in `needs` and the required check went green. An existing `ci.yml` picks this up when `fix github-actions` regenerates it; `doctor` does not flag the old gate.
