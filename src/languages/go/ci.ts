/**
 * Go CI generation (#1093), built on the language-agnostic skeleton in
 * `src/base/ci.ts`. No `setup-node`, no `pnpm`: the Go path runs on Linux with
 * `actions/setup-go` and the Go toolchain's own commands.
 *
 * Like the Swift, Python and Perl paths there's no `ProjectConfig` to read: the
 * one fact CI needs beyond the fixed job shapes (which Go releases to test on)
 * is the `go` directive in go.mod, so the matrix is derived from the repo itself.
 */
import path from 'node:path'
import fs from 'fs-extra'
import { type CiJob, type GitLabSpec, renderGitHubWorkflow, renderGitLabCI } from '../../base/ci.js'

/**
 * The newest Go release the emitted matrix tests against, and the one the
 * single-toolchain lint job runs on.
 *
 * ponytail: a constant, bumped by hand when Go ships a minor (every six
 * months). Resolving "latest" at generation time would need a network call from
 * a generator whose whole job is emitting text.
 */
export const LATEST_GO = '1.27'

/**
 * The floor to assume when go.mod declares no `go` directive: the older of the
 * two releases the Go team supports at any time.
 */
const DEFAULT_FLOOR = '1.26'

/**
 * golangci-lint itself, pinned: the action installs whatever `version` says, so
 * an unpinned `latest` would let a new linter release fail CI on unchanged code.
 * v2 is the config format `.golangci.yml` is checked for.
 */
export const GOLANGCI_LINT_VERSION = 'v2.16.0'

export interface GoModule {
	/** The `module` path, or null when go.mod has none (or there is no go.mod). */
	module: string | null
	/**
	 * Go releases for the test matrix, oldest first, as `major.minor`. Two points,
	 * the declared floor and the newest release, rather than every minor between:
	 * Go supports only the newest two anyway, so this is usually all of them.
	 */
	goVersions: string[]
}

const minorOf = (version: string): number => Number.parseInt(version.split('.')[1] ?? '0', 10)

/**
 * The `go` directive as `major.minor`, or null when go.mod has none. `go 1.26.0`
 * and `go 1.26` both mean the 1.26 line; the patch only matters to the
 * toolchain download, and CI asks for `1.26.x` with `check-latest` anyway.
 */
export function declaredGoFloor(contents: string): string | null {
	const match = /^go\s+(\d+)\.(\d+)/m.exec(contents)
	return match ? `${match[1]}.${match[2]}` : null
}

/** Pull the module path and the matrix out of go.mod. A regex, not a parser: two keys. */
export function parseGoMod(contents: string): GoModule {
	const module = /^module\s+("?)([^\s"]+)\1/m.exec(contents)?.[2] ?? null
	const floor = declaredGoFloor(contents) ?? DEFAULT_FLOOR

	// A floor at or above the newest release we know about collapses the matrix
	// to one entry rather than emitting a version that doesn't exist yet.
	const goVersions = minorOf(floor) >= minorOf(LATEST_GO) ? [floor] : [floor, LATEST_GO]
	return { module, goVersions }
}

export async function readGoModule(dir: string): Promise<GoModule> {
	const filepath = path.join(dir, 'go.mod')
	if (!(await fs.pathExists(filepath))) {
		return { module: null, goVersions: [DEFAULT_FLOOR, LATEST_GO] }
	}
	return parseGoMod(await fs.readFile(filepath, 'utf-8'))
}

/**
 * Checkout + toolchain. `persist-credentials: false` because nothing in these
 * jobs pushes, so the token has no reason to sit in .git/config while
 * third-party module code runs in `go test`.
 */
function goSetup(version: string): string {
	return `      - name: 📦 Checkout repository
        uses: actions/checkout@v7
        with:
          persist-credentials: false

      - name: 🐹 Set up Go ${version}
        uses: actions/setup-go@v7
        with:
          go-version: '${version}'
          check-latest: true`
}

/**
 * Fails when go.mod / go.sum aren't what `go mod tidy` would write. `git status`
 * rather than `git diff`: it also catches a go.sum that tidy newly creates.
 */
const TIDY_CHECK = `if [ -n "$(git status --porcelain -- go.mod go.sum)" ]; then
            git diff -- go.mod go.sum
            echo "::error::go.mod or go.sum is out of date; run 'go mod tidy' locally"
            exit 1
          fi`

/** `gofmt -l` lists files and exits 0, so the non-empty output is the failure. */
const GOFMT_CHECK = `unformatted=$(gofmt -l .)
          if [ -n "$unformatted" ]; then
            echo "::error::gofmt needed on:"
            echo "$unformatted"
            exit 1
          fi`

export function goGithubJobs(project: GoModule): CiJob[] {
	// The newest of the matrix: LATEST_GO, unless go.mod declares a later floor.
	const lintGo = project.goVersions.at(-1) ?? LATEST_GO
	// golangci-lint refuses a module newer than the Go that built its binary, so
	// past LATEST_GO it has to be built with the toolchain set up here.
	const build = minorOf(lintGo) > minorOf(LATEST_GO) ? '\n          install-mode: goinstall' : ''
	return [
		{
			id: 'lint',
			// golangci-lint runs `go vet`'s analyzers too (govet is in the standard
			// set), but the explicit `go vet` in the test job stays: it runs on every
			// matrix leg, so a vet finding specific to the floor release still shows.
			steps: `${goSetup(`${lintGo}.x`)}

      - name: 🔍 golangci-lint
        uses: golangci/golangci-lint-action@v9
        with:
          version: ${GOLANGCI_LINT_VERSION}${build}`,
		},
		{
			id: 'test',
			extra: `    name: test (Go \${{ matrix.go }})
    strategy:
      fail-fast: false
      matrix:
        go:
${project.goVersions.map((v) => `          - '${v}.x'`).join('\n')}`,
			steps: `      - name: 📦 Checkout repository
        uses: actions/checkout@v7
        with:
          persist-credentials: false

      - name: 🐹 Set up Go \${{ matrix.go }}
        uses: actions/setup-go@v7
        with:
          go-version: \${{ matrix.go }}
          check-latest: true

      - name: 🧹 go mod tidy check
        run: |
          go mod tidy
          ${TIDY_CHECK}

      - name: 🎨 gofmt
        run: |
          ${GOFMT_CHECK}

      - name: 🔍 go vet
        run: go vet ./...

      - name: 🏗️ go build
        run: go build -trimpath ./...

      - name: 🧪 go test
        run: go test -race -count=1 ./...`,
		},
	]
}

export function renderGoWorkflow(project: GoModule): string {
	return renderGitHubWorkflow(goGithubJobs(project))
}

/**
 * GitLab runs the same commands in the official Go image. The matrix is
 * dropped for the same reason Python's and Perl's are: a mirrored repo is a
 * secondary pipeline, and the version sweep lives on the GitHub side. The lint
 * job swaps to golangci-lint's own image rather than installing it per run,
 * unless go.mod declares a release past LATEST_GO: the prebuilt binary refuses
 * a newer module (#1141), so the job stays on the pipeline's Go image and builds
 * golangci-lint from source with it, as the GitHub job's `goinstall` does.
 */
function goGitlabSpec(project: GoModule): GitLabSpec {
	const latest = project.goVersions.at(-1) ?? LATEST_GO
	const lint: GitLabSpec['jobs'][number] =
		minorOf(latest) > minorOf(LATEST_GO)
			? {
					id: 'lint',
					stage: 'lint',
					// GOFLAGS is cleared for the install: -mod=readonly is for the module's own build.
					script: [
						`GOFLAGS= go install github.com/golangci/golangci-lint/v2/cmd/golangci-lint@${GOLANGCI_LINT_VERSION}`,
						'golangci-lint run',
					],
				}
			: {
					id: 'lint',
					stage: 'lint',
					script: ['golangci-lint run'],
					extra: `  image: golangci/golangci-lint:${GOLANGCI_LINT_VERSION}`,
				}
	return {
		image: `golang:${latest}`,
		preamble: `variables:
  GOFLAGS: "-mod=readonly"`,
		jobs: [
			lint,
			{
				id: 'test',
				stage: 'test',
				script: ['test -z "$(gofmt -l .)"', 'go vet ./...', 'go test -race -count=1 ./...'],
			},
		],
	}
}

export function renderGoGitLabCI(project: GoModule): string {
	return renderGitLabCI(goGitlabSpec(project))
}
