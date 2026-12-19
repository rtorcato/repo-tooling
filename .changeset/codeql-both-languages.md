---
"@rtorcato/repo-tooling": patch
---

CodeQL now scans both languages of a `package.json` beside a `go.mod` or `Cargo.toml` (#1142). `fix codeql` writes both into the matrix, and `doctor` reports a workflow that names its languages but leaves one out as drift. `fix codeql` adds the missing language to an existing workflow's `language: [...]` matrix and keeps the languages and steps already there.
