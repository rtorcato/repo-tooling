import path from 'node:path'
import chalk from 'chalk'
import fs from '../../base/safe-fs.js'
import type { PackageManager } from '../../base/package-manager.js'
import { approveEsbuild, readWorkspaceYaml, WORKSPACE_FILE } from './pnpm-workspace.js'
import { listInWorkspacesField, listInWorkspaceYaml } from './workspace-members.js'

export interface TreeshakeOptions {
	workspaceName: string
	allowedSubpath: string
	forbiddenSubpaths: string[]
	appDir?: string
	/** `bun` declares the workspace in package.json instead of pnpm-workspace.yaml (#1181). */
	packageManager?: PackageManager
}

export interface SubpathInference {
	allCandidates: string[]
	defaultAllowed: string | null
}

/**
 * Inspect package.exports and return non-root subpath candidates (e.g. './foo' → 'foo').
 * Skips '.', types-only entries, and wildcard patterns ('./*').
 */
export function inferSubpathsFromExports(pkg: Record<string, unknown> | null): SubpathInference {
	const exports = pkg?.exports as Record<string, unknown> | undefined
	if (!exports || typeof exports !== 'object') {
		return { allCandidates: [], defaultAllowed: null }
	}
	const candidates: string[] = []
	for (const key of Object.keys(exports)) {
		if (key === '.' || !key.startsWith('./')) continue
		if (key.includes('*')) continue
		const trimmed = key.replace(/^\.\//, '')
		if (!trimmed) continue
		candidates.push(trimmed)
	}
	return {
		allCandidates: candidates,
		defaultAllowed: candidates[0] ?? null,
	}
}

function renderCheckScript(opts: TreeshakeOptions): string {
	const allowed = JSON.stringify([opts.allowedSubpath])
	const forbidden = JSON.stringify(opts.forbiddenSubpaths, null, '\t')
	return `import { build } from 'esbuild'

const ALLOWED_MODULES = ${allowed}

const FORBIDDEN_MODULES = ${forbidden}

const result = await build({
\tentryPoints: ['src/entry.ts'],
\tbundle: true,
\tformat: 'esm',
\tplatform: 'browser',
\tconditions: ['import', 'browser'],
\twrite: false,
\tmetafile: true,
\tminify: false,
})

const inputs = Object.keys(result.metafile.inputs)
const distInputs = inputs.filter((p) => p.includes('/dist/'))
const leaks = distInputs.filter((p) =>
\tFORBIDDEN_MODULES.some((m) => new RegExp(\`/dist/\${m}/\`).test(p))
)
const allowed = distInputs.filter((p) =>
\tALLOWED_MODULES.some((m) => new RegExp(\`/dist/\${m}/\`).test(p))
)

const bundleBytes = result.outputFiles?.[0]?.contents.byteLength ?? 0

console.log(\`Bundle size: \${bundleBytes} bytes\`)
console.log(\`dist inputs in bundle (\${distInputs.length}):\`)
for (const p of distInputs) console.log(\`  \${p}\`)

if (leaks.length > 0) {
\tconsole.error('\\n❌ Tree-shaking leak — forbidden modules in the bundle:')
\tfor (const p of leaks) console.error(\`  \${p}\`)
\tprocess.exit(1)
}

if (allowed.length === 0) {
\tconsole.error(
\t\t'\\n❌ Expected at least one allowed-subpath input — entry may have failed to resolve.'
\t)
\tprocess.exit(1)
}

console.log('\\n✅ Tree-shaking OK — only allowed inputs present.')
`
}

function renderEntry(workspaceName: string, allowedSubpath: string): string {
	return `export * from '${workspaceName}/${allowedSubpath}'\n`
}

// The treeshake-check app lives under apps/ and depends on the root package via
// `workspace:*`, which only resolves when the workspace declares apps/*. The root
// is listed too, or Changesets cannot see it (#1208).
const WORKSPACE_MEMBERS = ['.', 'apps/*']

// pnpm 11 fails install (ERR_PNPM_IGNORED_BUILDS) on any dependency with an
// unapproved build script, approved via the `allowBuilds` map (package →
// boolean — pnpm 11 ignores the older `onlyBuiltDependencies` list). Approve
// the ones this monorepo shape needs:
//   - esbuild: the tree-shake check builds with it
//   - sharp:   pulled in by the common apps/docs (Docusaurus) path; built
//   - core-js: also pulled by apps/docs, but its postinstall is unwanted → false
// Naming a package that isn't installed is a harmless no-op, so seeding the
// docs-path entries keeps `pnpm install` green the moment an apps/docs is added.
const WORKSPACE_YAML = `packages:
  - '.'
  - 'apps/*'

allowBuilds:
  esbuild: true
  sharp: true
  core-js: false
`

/**
 * Ensure pnpm-workspace.yaml lists the root and apps/* (needed for the
 * treeshake-check app's `workspace:*` dep to resolve). An existing file is merged
 * into, never rewritten: repo-tooling's own settings-only file has no
 * `packages:`, which would leave the app outside the workspace and the check
 * passing without running. Returns the relative path if written, else null.
 */
async function ensureWorkspaceYaml(targetDir: string): Promise<string | null> {
	const wsPath = path.join(targetDir, WORKSPACE_FILE)
	if (!(await fs.pathExists(wsPath))) {
		await fs.writeFile(wsPath, WORKSPACE_YAML)
		return WORKSPACE_FILE
	}
	const yaml = await readWorkspaceYaml(wsPath)
	const listed = listInWorkspaceYaml(yaml, WORKSPACE_MEMBERS)
	if (listed === null) {
		warnUnlisted(`\`packages\` in ${WORKSPACE_FILE}`)
		return null
	}
	// The app is a member now, so pnpm installs its esbuild and needs the approval.
	const approved = approveEsbuild(listed)
	if (approved === null) {
		console.error(
			chalk.yellow(
				`   \`allowBuilds\` in ${WORKSPACE_FILE} was left as is — add \`esbuild: true\` to it by hand, or \`pnpm install\` will fail`
			)
		)
	}
	const next = approved ?? listed
	if (next === yaml) return null
	await fs.writeFile(wsPath, next)
	return WORKSPACE_FILE
}

/**
 * Bun's counterpart of `ensureWorkspaceYaml`: the same members in the root
 * package.json `workspaces`, keeping whatever globs are already there. Returns
 * 'package.json' when it changed, else null.
 */
async function ensureWorkspacesField(targetDir: string): Promise<string | null> {
	const pkgPath = path.join(targetDir, 'package.json')
	if (!(await fs.pathExists(pkgPath))) return null
	// JSON.parse rejects a byte-order mark, which Windows editors like to add.
	const source = (await fs.readFile(pkgPath, 'utf-8')).replace(/^\uFEFF/, '')
	const pkg = JSON.parse(source) as Record<string, unknown>
	const workspaces = listInWorkspacesField(pkg.workspaces, WORKSPACE_MEMBERS)
	if (workspaces === pkg.workspaces) return null
	pkg.workspaces = workspaces
	// Keep the file's own indent (tabs included) so the diff stays small.
	await fs.writeJson(pkgPath, pkg, { spaces: /^([ \t]+)"/m.exec(source)?.[1] ?? 2 })
	return 'package.json'
}

function warnUnlisted(where: string): void {
	console.error(
		chalk.yellow(
			`   ${where} was left as is — add ${WORKSPACE_MEMBERS.map((m) => `'${m}'`).join(' and ')} to it by hand, or the tree-shake check will not run`
		)
	)
}

export async function generateTreeshakeCheck(
	targetDir: string,
	opts: TreeshakeOptions
): Promise<string[]> {
	const appDir = opts.appDir ?? 'apps/treeshake-check'
	const root = path.join(targetDir, appDir)
	await fs.ensureDir(path.join(root, 'src'))

	const pkgName = `${opts.workspaceName.replace(/^@/, '').replace(/\//g, '-')}-treeshake-check`
	const packageJson = {
		name: pkgName,
		version: '0.0.0',
		private: true,
		type: 'module',
		scripts: {
			check: 'node check.mjs',
		},
		dependencies: {
			[opts.workspaceName]: 'workspace:*',
		},
		devDependencies: {
			esbuild: '^0.28.0',
		},
	}

	const files: [string, string][] = [
		['package.json', `${JSON.stringify(packageJson, null, 2)}\n`],
		['check.mjs', renderCheckScript(opts)],
		[path.join('src', 'entry.ts'), renderEntry(opts.workspaceName, opts.allowedSubpath)],
	]

	// A file that is already there may be the user's own, so it is left as is (#1226).
	const written: string[] = []
	const kept: string[] = []
	for (const [file, content] of files) {
		const relative = path.join(appDir, file)
		if (await fs.pathExists(path.join(root, file))) {
			kept.push(relative)
		} else {
			await fs.writeFile(path.join(root, file), content)
			written.push(relative)
		}
	}
	if (kept.length > 0) {
		console.error(
			chalk.yellow(
				`   Kept existing ${kept.join(', ')} — make sure the app's \`check\` script runs check.mjs`
			)
		)
	}

	const workspaceFile =
		opts.packageManager === 'bun'
			? await ensureWorkspacesField(targetDir)
			: await ensureWorkspaceYaml(targetDir)
	if (workspaceFile) written.push(workspaceFile)

	return written
}
