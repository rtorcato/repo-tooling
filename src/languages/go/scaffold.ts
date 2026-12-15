/**
 * Go project scaffolding (#1093): what `setup --preset go-library` writes.
 *
 * Same split as the Swift scaffolder (#288): the package.json-rooted JS
 * generators don't apply, so only the language-agnostic half (.editorconfig,
 * Dependabot, CodeQL, the AI agent files) is shared, and the rest is written
 * here. The CI workflow comes from ./ci.ts, which reads the `go` directive back
 * off the go.mod written first.
 *
 * No release automation: a Go module is released by pushing a semver tag, and
 * the module proxy picks it up. There's nothing to publish and nothing to build.
 */
import path from 'node:path'
import fs from '../../base/safe-fs.js'
import type { ProjectConfig } from '../../cli/commands/setup.js'
import { installAiSetup } from '../../cli/generators/agent-rules.js'
import { generateEditorConfig } from '../../cli/generators/misc.js'
import { writeReadmeUnlessPresent } from '../../cli/generators/readme.js'
import { generateCodeQLWorkflow, generateDependabotConfig } from '../../cli/generators/security.js'
import { copyPreset } from '../../cli/utils/copy-preset.js'
import { LANGUAGES } from '../registry.js'
import { LATEST_GO, parseGoMod, readGoModule, renderGoWorkflow } from './ci.js'
import { GO_HOOKS_DIR, installGoGitHooks } from './git-hooks.js'
import { ensureGoGitignore } from './gitignore.js'

/**
 * The go.mod floor a new module declares: the older of the two releases the Go
 * team supports, so the module builds for anyone on a supported toolchain.
 */
function floorFor(latest: string): string {
	const [major, minor] = latest.split('.')
	return `${major}.${Number(minor) - 1}`
}

/**
 * The module path for a project name. A name that already looks like an import
 * path (`github.com/acme/thing`) is used as is. A bare name gets `example.com/`,
 * the Go docs' own placeholder: it builds and tests locally, and the README
 * says how to swap in the real path with `go mod edit -module`.
 */
export function goModulePath(projectName: string): string {
	const name = projectName.trim()
	if (/^[a-z0-9.-]+\.[a-z]+\/\S+$/i.test(name)) return name
	const slug = name
		.toLowerCase()
		.replace(/[^a-z0-9._~-]+/g, '-')
		.replace(/^-+|-+$/g, '')
	return `example.com/${slug || 'module'}`
}

/**
 * Names a library package can't take: Go's keywords, `main` (a command),
 * `init` (can't be imported) and `documentation` (go build ignores the files).
 */
const RESERVED_PACKAGE_NAMES = new Set(
	'break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var main init documentation'.split(
		' '
	)
)

/** A major-version element (`v2`, `v12`): a path suffix, never a package name. */
const MAJOR_VERSION = /^v([2-9]|[1-9]\d+)$/

/**
 * The package name for a module path: its last element, lowercase letters and
 * digits only, with a conventional `go-` prefix dropped (`go-common` → `common`).
 * A `/v2`-style major version suffix isn't a name, so the element before it is
 * used. A leading digit, a reserved word or a lone version element (a module
 * `example.com/v2`, whose only name is `v2`) gets a `pkg` prefix.
 */
export function goPackageName(modulePath: string): string {
	const elements = modulePath.split('/')
	if (elements.length > 2 && MAJOR_VERSION.test(elements.at(-1) ?? '')) elements.pop()
	const last = (elements.at(-1) ?? '').toLowerCase().replace(/^go-/, '')
	const ident = last.replace(/[^a-z0-9]/g, '')
	if (ident.length === 0) return 'lib'
	return /^\d/.test(ident) || RESERVED_PACKAGE_NAMES.has(ident) || MAJOR_VERSION.test(ident)
		? `pkg${ident}`
		: ident
}

function goMod(modulePath: string): string {
	return `module ${modulePath}

go ${floorFor(LATEST_GO)}.0
`
}

/**
 * A real (if tiny) source + test pair, so the scaffold's own CI is green on
 * the first push: `go test ./...` with no test files passes, but the `Go tests`
 * check would flag the repo straight away.
 */
function sourceFile(pkg: string): string {
	return `// Package ${pkg} is the public surface of this module.
// Replace this file with your own API.
package ${pkg}

// Version is the current version of the module.
const Version = "0.1.0"
`
}

function testFile(pkg: string): string {
	return `package ${pkg}

import "testing"

func TestVersionIsNotEmpty(t *testing.T) {
	if Version == "" {
		t.Fatal("Version is empty")
	}
}
`
}

function readme(config: ProjectConfig, modulePath: string): string {
	return `# ${config.projectName}

> Generated with [@rtorcato/repo-tooling](https://www.npmjs.com/package/@rtorcato/repo-tooling)

## Description

Your module description here.

## Installation

\`\`\`bash
go get ${modulePath}
\`\`\`
${
	modulePath.startsWith('example.com/')
		? `
The module path is a placeholder. Set the real one before the first release:

\`\`\`bash
go mod edit -module github.com/OWNER/${config.projectName}
\`\`\`

Then update the import path in any file that uses it.
`
		: ''
}
## Development

\`\`\`bash
go build ./...          # Build every package
go test -race ./...     # Run the tests with the race detector, as CI does
go vet ./...            # Report suspicious constructs
gofmt -l .              # List unformatted files (gofmt -w . fixes them)
golangci-lint run       # Lint the way CI does
\`\`\`

### Git hooks

\`.githooks/\` is committed, but git only runs it once each clone points at it:

\`\`\`bash
git config core.hooksPath .githooks
\`\`\`

\`pre-commit\` runs \`gofmt -l\` and \`go vet\`; \`pre-push\` runs \`golangci-lint run\`
and \`go test -race\`, the same gate as CI.

## Tooling

- **Go toolchain**: build, test, vet and gofmt
- **golangci-lint v2**: the standard linter set (\`.golangci.yml\`)
- **GitHub Actions**: golangci-lint, then gofmt, \`go vet\`, \`go build\` and \`go test -race\` on the go.mod floor and the latest Go
- **Dependabot**: \`gomod\` and \`github-actions\` updates

## Releasing

A Go module is released by pushing a semver tag (\`git tag v0.1.0 && git push origin v0.1.0\`);
the module proxy serves it from there.

Run \`npx @rtorcato/repo-tooling doctor\` any time to audit this repo against the standard.

## License

[Add your license here]
`
}

/**
 * Relative paths `setup --dry-run` reports for a Go config, in write order.
 * Kept beside the writer so the two can't drift. The greenfield list: with an
 * existing go.mod the writer keeps it and skips the source pair, so the preview
 * over-reports there, the safe direction for a dry run.
 */
export function goFileList(config: ProjectConfig): string[] {
	const pkg = goPackageName(goModulePath(config.projectName))
	const files = [
		'.repo-tooling.json',
		'go.mod',
		`${pkg}.go`,
		`${pkg}_test.go`,
		'.golangci.yml',
		'.gitignore',
		'.editorconfig',
		'.github/workflows/ci.yml',
	]
	if (config.gitHooks) {
		files.push(`${GO_HOOKS_DIR}/pre-commit`, `${GO_HOOKS_DIR}/pre-push`)
	}
	if (config.securityAutomation) {
		files.push(
			'.github/dependabot.yml',
			'.github/workflows/dependabot-automerge.yml',
			'.github/workflows/codeql.yml'
		)
	}
	if (config.aiSetup) {
		files.push(
			'AGENTS.md',
			'CLAUDE.md',
			'.cursor/rules/repo-tooling.mdc',
			'.github/copilot-instructions.md',
			'.claude/skills/repo-tooling/SKILL.md',
			'.mcp.json.example'
		)
	}
	files.push('README.md')
	return files
}

/**
 * Scaffold a Go library module. The Go arm of `generateConfigs`.
 *
 * go.mod is source, not config: an existing one is left byte-identical and its
 * module path read back, the same rule the Swift scaffolder follows for
 * Package.swift (#574). No source files are written next to it either; they'd
 * be a package the existing module never asked for.
 */
export async function generateGoProject(config: ProjectConfig, targetDir: string) {
	const modPath = path.join(targetDir, 'go.mod')
	const existing = (await fs.pathExists(modPath))
		? parseGoMod(await fs.readFile(modPath, 'utf-8'))
		: null
	const modulePath = existing?.module ?? goModulePath(config.projectName)

	if (!existing) {
		const pkg = goPackageName(modulePath)
		await fs.writeFile(modPath, goMod(modulePath))
		await fs.writeFile(path.join(targetDir, `${pkg}.go`), sourceFile(pkg))
		await fs.writeFile(path.join(targetDir, `${pkg}_test.go`), testFile(pkg))
	}

	await copyPreset('golangci', targetDir)
	await ensureGoGitignore(targetDir)
	// gofmt indents with tabs, which is the shared .editorconfig's default.
	await generateEditorConfig(targetDir)

	// After go.mod: the matrix reads its `go` directive back.
	const workflowsDir = path.join(targetDir, '.github', 'workflows')
	await fs.ensureDir(workflowsDir)
	await fs.writeFile(
		path.join(workflowsDir, 'ci.yml'),
		renderGoWorkflow(await readGoModule(targetDir))
	)

	// `core.hooksPath` won't stick here (setup usually scaffolds into a directory
	// that isn't a git repo yet), so the README carries the one-line config.
	if (config.gitHooks) {
		await installGoGitHooks(targetDir)
	}

	if (config.securityAutomation) {
		await generateDependabotConfig(targetDir, LANGUAGES.go.dependabotEcosystem)
		await generateCodeQLWorkflow(targetDir, LANGUAGES.go.codeqlLanguages)
	}

	// Before the AI files, which upsert a skills block into the README (#868).
	await writeReadmeUnlessPresent(path.join(targetDir, 'README.md'), readme(config, modulePath))

	if (config.aiSetup) {
		await installAiSetup(targetDir)
	}
}
