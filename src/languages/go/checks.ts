/**
 * Go language module — checks (#1093), on the same template as Swift (#286),
 * Python (#290) and Perl (#289). Partial support: `doctor` and `fix`, plus the
 * `go-library` setup preset.
 *
 * The standard encoded here is the one go-common and homelab-nut run:
 * golangci-lint v2 (standard linters), gofmt, `go vet`, and `go test -race`,
 * with Dependabot on `gomod` and `github-actions`. Deliberately *not* checked:
 *
 * - **A `.go-version` / toolchain file** — the floor is go.mod's `go`
 *   directive, and CI derives its matrix from it. A root file would be a second
 *   place to keep in sync.
 * - **gofumpt / goimports** — stricter formatters some repos opt into through
 *   golangci-lint's `formatters:` block. gofmt is the one every Go toolchain
 *   ships, so it's the floor; a stricter one is the repo's own choice.
 */
import path from 'node:path'
import fs from 'fs-extra'
import { type FileCheck, type GitHooksProfile, checkFile } from '../../base/checks.js'
import type { CheckResult } from '../../base/types.js'
import { declaredGoFloor } from './ci.js'
import { GO_HOOKS_DIR } from './git-hooks.js'
import { GO_GITIGNORE_SENTINELS } from './gitignore.js'

/**
 * golangci-lint v2 is told apart from v1 by its `version: "2"` key, in any of
 * the four formats it reads. A v1 file without it fails to load under v2.
 */
export function isGolangciV2(contents: string): boolean {
	return (
		/^version:\s*["']?2["']?\s*(#.*)?$/m.test(contents) || // YAML
		/^version\s*=\s*["']2["']/m.test(contents) || // TOML
		/"version"\s*:\s*"2"/.test(contents) // JSON
	)
}

const GOLANGCI_CHECK: FileCheck = {
	check: 'golangci-lint',
	candidates: ['.golangci.yml', '.golangci.yaml', '.golangci.toml', '.golangci.json'],
	expected: 'declare a golangci-lint v2 configuration (`version: "2"`)',
	matcher: isGolangciV2,
	hint: 'Run `npx @rtorcato/repo-tooling fix golangci-lint` to scaffold the v2 config (a v1 file can be converted with `golangci-lint migrate` instead)',
}

/**
 * go.mod, the Go shape of the `Package.swift` and `pyproject.toml` checks. A
 * module path is what every import resolves against, and the `go` directive is
 * the floor: without it the toolchain assumes go 1.16 semantics, and CI has no
 * declared release to start its matrix from.
 */
export async function checkGoModule(dir: string): Promise<CheckResult> {
	const check = 'Go module'
	const filepath = path.join(dir, 'go.mod')
	if (!(await fs.pathExists(filepath))) {
		return {
			check,
			status: 'missing',
			detail: 'no go.mod',
			hint: 'Run `go mod init <module path>` at the repo root',
		}
	}

	const contents = await fs.readFile(filepath, 'utf-8')
	if (!/^module\s+\S+/m.test(contents)) {
		return {
			check,
			status: 'drift',
			detail: 'go.mod declares no module path',
			hint: 'Add `module <path>` (e.g. `module github.com/<owner>/<repo>`) to go.mod',
		}
	}

	const floor = declaredGoFloor(contents)
	if (!floor) {
		return {
			check,
			status: 'drift',
			detail: 'go.mod has no `go` directive',
			hint: 'Add `go 1.26.0` (your oldest supported release) to go.mod, or run `go mod edit -go=1.26.0`',
		}
	}

	return { check, status: 'ok', detail: `go.mod declares go ${floor}` }
}

export async function checkGoGitignore(dir: string): Promise<CheckResult> {
	const check = 'Go .gitignore'
	const filepath = path.join(dir, '.gitignore')
	if (!(await fs.pathExists(filepath))) {
		return {
			check,
			status: 'missing',
			detail: 'no .gitignore',
			hint: 'Run `npx @rtorcato/repo-tooling fix go-gitignore` to scaffold the Go template',
		}
	}

	const contents = await fs.readFile(filepath, 'utf-8')
	const missing = GO_GITIGNORE_SENTINELS.filter((entry) => !contents.includes(entry))
	if (missing.length > 0) {
		return {
			check,
			status: 'drift',
			detail: `.gitignore missing Go artefacts: ${missing.join(', ')}`,
			hint: 'Run `npx @rtorcato/repo-tooling fix go-gitignore` to append the missing entries',
		}
	}

	return { check, status: 'ok', detail: `.gitignore covers ${GO_GITIGNORE_SENTINELS.join(', ')}` }
}

/** Never holds the module's own tests, and can be huge. */
const TEST_SKIP = new Set(['vendor', 'testdata', 'node_modules'])

/** True when any `_test.go` file sits under `dir`, skipping vendored and hidden trees. */
async function hasGoTests(dir: string, depth = 6): Promise<boolean> {
	let entries: import('node:fs').Dirent[]
	try {
		entries = await fs.readdir(dir, { withFileTypes: true })
	} catch {
		return false
	}
	if (entries.some((e) => e.isFile() && e.name.endsWith('_test.go'))) return true
	if (depth === 0) return false
	for (const e of entries) {
		if (!e.isDirectory() || e.name.startsWith('.') || e.name.startsWith('_')) continue
		if (TEST_SKIP.has(e.name)) continue
		if (await hasGoTests(path.join(dir, e.name), depth - 1)) return true
	}
	return false
}

/**
 * A test suite has to exist. Whether CI runs it is `Go CI`'s half, so this one
 * stays about the code.
 */
export async function checkGoTests(dir: string): Promise<CheckResult> {
	const check = 'Go tests'
	if (await hasGoTests(dir)) {
		return { check, status: 'ok', detail: '`_test.go` files found' }
	}
	return {
		check,
		status: 'missing',
		detail: 'no `_test.go` files',
		hint: 'Add a `<name>_test.go` beside the code it tests; `go test -race ./...` is what CI runs',
	}
}

/** CI files that could be running the pipeline, workflows first. */
async function ciFiles(dir: string): Promise<string[]> {
	const candidates: string[] = ['.gitlab-ci.yml', '.gitlab-ci.yaml']
	const workflowsDir = path.join(dir, '.github', 'workflows')
	if (await fs.pathExists(workflowsDir)) {
		const files = (await fs.readdir(workflowsDir)).filter(
			(f) => f.endsWith('.yml') || f.endsWith('.yaml')
		)
		candidates.unshift(...files.map((f) => path.join('.github', 'workflows', f)))
	}
	const present: string[] = []
	for (const candidate of candidates) {
		if (await fs.pathExists(path.join(dir, candidate))) present.push(candidate)
	}
	return present
}

/**
 * The three gates the standard asks CI to run. `golangci-lint` matches the
 * action as well as a `run:` line, and `go test` must carry `-race` on the same
 * line: a data race is the bug Go's tests are worst at catching without it.
 */
const GO_CI_GATES: ReadonlyArray<{ label: string; pattern: RegExp }> = [
	{ label: '`go vet`', pattern: /\bgo\s+vet\b/ },
	{ label: 'golangci-lint', pattern: /golangci-lint/ },
	{ label: '`go test -race`', pattern: /\bgo\s+test\b[^\n]*\s-race\b/ },
]

export async function checkGoCI(dir: string): Promise<CheckResult> {
	const check = 'Go CI'
	const hint =
		'Run `npx @rtorcato/repo-tooling fix go-ci --diff` to see the generated workflow, then `fix go-ci` to write it'
	const files = await ciFiles(dir)
	if (files.length === 0) {
		return { check, status: 'missing', detail: 'no CI workflow', hint }
	}

	// Pooled across files: a repo may lint in one workflow and test in another.
	const contents = (
		await Promise.all(files.map((f) => fs.readFile(path.join(dir, f), 'utf-8')))
	).join('\n')
	const missing = GO_CI_GATES.filter((gate) => !gate.pattern.test(contents)).map((g) => g.label)
	if (missing.length > 0) {
		return { check, status: 'drift', detail: `CI never runs ${missing.join(', ')}`, hint }
	}
	return {
		check,
		status: 'ok',
		detail: `CI runs ${GO_CI_GATES.map((g) => g.label).join(', ')}`,
	}
}

const FULL_SHA = /^[0-9a-f]{40}$/
const USES = /^\s*-?\s*uses:\s*['"]?([^'"\s#]+)/

/**
 * Every third-party action pinned to a commit SHA (#985's rule, for repos the
 * generator didn't write). A tag can be moved to point at other code; a SHA
 * can't. Local actions (`./…`) and `docker://` images are out of scope.
 */
export async function checkGoActionPins(dir: string): Promise<CheckResult> {
	const check = 'Action pins'
	const workflowsDir = path.join(dir, '.github', 'workflows')
	if (!(await fs.pathExists(workflowsDir))) {
		return { check, status: 'ok', detail: 'not applicable — no .github/workflows/' }
	}

	const files = (await fs.readdir(workflowsDir))
		.filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'))
		.sort()
	let pinned = 0
	const unpinned: string[] = []
	for (const file of files) {
		const lines = (await fs.readFile(path.join(workflowsDir, file), 'utf-8')).split('\n')
		for (const [i, line] of lines.entries()) {
			const ref = USES.exec(line)?.[1]
			if (!ref || ref.startsWith('./') || ref.startsWith('docker://')) continue
			const at = ref.lastIndexOf('@')
			if (at > 0 && FULL_SHA.test(ref.slice(at + 1))) pinned++
			else unpinned.push(`${file}:${i + 1} (${ref})`)
		}
	}

	if (unpinned.length > 0) {
		return {
			check,
			status: 'drift',
			detail: `actions not pinned to a commit SHA: ${unpinned.join(', ')}`,
			hint: "Pin each to its tag's commit SHA with a `# vX.Y.Z` comment (Dependabot keeps those current). `fix go-ci` rewrites ci.yml pinned; other workflows need a hand re-pin",
		}
	}
	return {
		check,
		status: 'ok',
		detail:
			pinned === 0
				? 'no third-party actions'
				: `${pinned} action reference${pinned === 1 ? '' : 's'} pinned to a commit SHA`,
	}
}

/**
 * The Go shape of the base `Git hooks` / `Pre-push hook` checks (#309).
 * `install` is null for the same reason Swift's is: `core.hooksPath` is
 * per-clone local state that nothing commits.
 */
export const GO_GIT_HOOKS: GitHooksProfile = {
	dir: GO_HOOKS_DIR,
	install: null,
	verifyCommand: 'go test',
	fixTarget: 'go-git-hooks',
}

/** The Go module's suite, layered on top of the base checks by doctor. */
export async function runGoChecks(dir: string): Promise<CheckResult[]> {
	return [
		await checkGoModule(dir),
		await checkFile(dir, GOLANGCI_CHECK),
		await checkGoGitignore(dir),
		await checkGoTests(dir),
		await checkGoCI(dir),
		await checkGoActionPins(dir),
	]
}
