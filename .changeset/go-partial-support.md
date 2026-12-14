---
"@rtorcato/repo-tooling": minor
---

Partial Go support (#1093). A repo with a root `go.mod` is detected as Go. `doctor` checks the module (`module` path and `go` directive), a golangci-lint v2 config, the Go `.gitignore` entries, `_test.go` files, CI running `go vet`, golangci-lint and `go test -race`, SHA-pinned actions, and git hooks; Dependabot expects a `gomod` block and CodeQL scans `go`. `fix` gains `golangci-lint`, `go-gitignore`, `go-git-hooks`, `go-ci`, `go-gitlab-ci` and `go-lockfile`, and `setup --preset go-library` scaffolds a Go module with all of it.
