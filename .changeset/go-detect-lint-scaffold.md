---
"@rtorcato/repo-tooling": patch
---

Go edge cases (#1102, #1136):

- A JS app with a Go backend (an app framework in `package.json` beside `go.mod`) is audited as JS again, and `language: "js"` or `"go"` in `.repo-tooling.json` settles the choice.
- Dependabot covers both `npm` and `gomod` on a repo with both manifests.
- The generated Go lint job runs on the `go.mod` release when it is newer than the latest one repo-tooling knows.
- `go-library` no longer names a package `v2`, `main` or a Go keyword.
