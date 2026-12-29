---
title: Go
description: The go-library preset, the golangci-lint v2 config, and the Go checks doctor runs on a go.mod module.
---

:::note Partial support
Go is a partial language module: see the [supported stack](../guides/supported-stack.md). `doctor`, `fix` and the `go-library` preset work, with no guarantees.
:::

`doctor` and `fix` detect a Go module from a `go.mod` at the repo root and layer Go-specific checks on top of the language-agnostic ones (CI, Dependabot, CodeQL, GitHub repo settings). A `go.mod` beats a root `package.json` that ships no JS (no `main`, `exports` or `bin`), so a module whose `package.json` only drives tooling is still audited as Go.

A JS app with a Go or [Rust](./rust.md) backend has no entry point either, so a `package.json` that depends on an app framework (`next`, `vite`, `nuxt`, `astro`, `@sveltejs/kit`, `@angular/core`, `@remix-run/dev`, `@react-router/dev` or `react-scripts`) stays JS. If the guess is wrong for your repo, set `"language": "go"` or `"js"` in `.repo-tooling.json`'s `record.config`; it wins while that language's manifest is there. A repo is audited as one language, but Dependabot covers both: `npm` and `gomod`.

The standard here is **golangci-lint v2 for lint, gofmt for format, `go vet`, and `go test -race`**, with Dependabot on `gomod` and `github-actions`.

## Scaffolding

```bash
npx @rtorcato/repo-tooling setup --preset go-library -d ./my-module --yes
npx @rtorcato/repo-tooling setup --preset go-library -d ./thing --yes   # module path example.com/thing
```

The project name becomes the module path when it already looks like one (`github.com/acme/thing`). A bare name gets the `example.com/` placeholder; set the real path with `go mod edit -module github.com/<owner>/<repo>`. The wizard asks for the name only.

`go-library` writes:

- `go.mod` (`go 1.26.0`, the older of the two supported Go releases) and a source + test pair, so CI is green on the first push
- `.golangci.yml`, `.gitignore` and `.editorconfig`
- `.github/workflows/ci.yml` (see below), Dependabot (`gomod` + `github-actions`), CodeQL (`go`)
- `.githooks/pre-commit` (`gofmt -l`, `go vet`) and `.githooks/pre-push` (`golangci-lint run`, `go test -race`)
- README and the AI agent files

The package name is the module path's last element (the one before it for a `/v2`-style suffix), with a `pkg` prefix when Go reserves the word (`go`, `func`, `main`).

An existing `go.mod` is left untouched, and no source files are written beside it. There is no release automation: a Go module releases by pushing a semver tag.

## Checks

| Check | Status when absent | Fix target |
|---|---|---|
| Go module | `missing` | — (`go mod init`) |
| golangci-lint | `missing` | `golangci-lint` |
| Go .gitignore | `missing` | `go-gitignore` |
| Go tests | `missing` | — (write `_test.go` files) |
| Go CI | `missing` | `go-ci` |
| Action pins | — | `action-pins` |
| Git hooks / Pre-push hook | `optional-missing` | `go-git-hooks` |
| GitHub Actions / GitLab CI | `optional-missing` | `go-ci` / `go-gitlab-ci` |
| lockfile | `optional-missing` | `go-lockfile` |

- **Go module** wants a `module` path and a `go` directive. Without the directive the toolchain falls back to old language semantics, and CI has no floor to build its matrix from.
- **golangci-lint** wants a v2 config (`version: "2"`) in `.golangci.yml`, `.yaml`, `.toml` or `.json`. A v1 file drifts: convert it with `golangci-lint migrate`, or replace it with `fix golangci-lint`.
- **Go .gitignore** wants `*.test`, `*.out` and `go.work` ignored. `fix go-gitignore` appends what is missing and keeps your own entries.
- **Go tests** looks for any `_test.go` outside `vendor/` and `testdata/`.
- **Go CI** pools every workflow (and `.gitlab-ci.yml`) and wants `go vet`, golangci-lint, and `go test` with `-race`. It also reports drift when `ci.yml` pins only Go releases older than the `go.mod` floor; `fix go-ci` regenerates it. A workflow that uses `go-version-file` or an expression is left alone.
- **Action pins** wants every third-party `uses:` pinned to a full commit SHA. Local actions (`./…`) and `docker://` images are skipped. `fix action-pins` re-pins the actions [repo-tooling has a SHA for](../cli.md#action-pins).

Dependabot and CodeQL come from the base checks: the canonical Dependabot config gets a `gomod` block (no `versioning-strategy`, which gomod doesn't take), and CodeQL scans `go`.

## CI

`fix go-ci` (and the preset) write a `ci.yml` with two jobs behind the `ci` gate, every action SHA-pinned:

- **lint**: golangci-lint v2, pinned to a release, on the latest Go. When `go.mod` declares a later release than that, lint runs on it and builds golangci-lint from source (`install-mode: goinstall`), because the prebuilt binary refuses a newer module.
- **test**: on the `go.mod` floor and the latest Go, `go mod tidy` must leave `go.mod`/`go.sum` unchanged, then `gofmt -l`, `go vet ./...`, `go build -trimpath ./...` and `go test -race -count=1 ./...`.

The latest Go release is a constant in repo-tooling, bumped when Go ships a minor. `fix go-gitlab-ci` writes the GitLab equivalent: lint in the `golangci/golangci-lint` image, tests in `golang`. When `go.mod` declares a release past that constant, the lint job stays on the `golang` image and installs golangci-lint with `go install`, for the same reason.

## Configs

```bash
npx @rtorcato/repo-tooling fix golangci-lint   # .golangci.yml
npx @rtorcato/repo-tooling copy golangci        # the same file, via copy
```

The shipped config is golangci-lint's `standard` linter set with gofmt as a formatter, and errcheck exclusions for `fmt.Fprint*` and `Close` errors that are safe to ignore.
