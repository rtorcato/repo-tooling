import fs from '../../base/safe-fs.js'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { generatePythonProject } from '../../languages/python/scaffold.js'
import { generateGoProject } from '../../languages/go/scaffold.js'
import { generateRustProject } from '../../languages/rust/scaffold.js'
import { generateSwiftProject } from '../../languages/swift/scaffold.js'
import { packageManagerOf } from '../../base/package-manager.js'
import type { ProjectConfig } from '../commands/setup.js'
import { installAiSetup } from './agent-rules.js'
import { bundlerNeedsEsbuild, ensureBuildApprovals, generateBuildConfigs } from './build.js'
import { ensureBunInstallPolicy, ensureTrustedDependencies } from './bun-install-policy.js'
import { ensurePnpmSettings, familyGlob } from './pnpm-workspace.js'
import { generateGitConfigs } from './git.js'
import { generateGitHubActions } from './github-actions.js'
import { generateLintingConfigs } from './linting.js'
import {
	generateKnipConfig,
	generateMiscBaseline,
	generateSizeLimitConfig,
	generateVscodeExtensions,
} from './misc.js'
import { generatePackageJson } from './package-json.js'
import { generateReadme } from './readme.js'
import { generateSecurityConfigs } from './security.js'
import { generateStarter, hasSource } from './starter.js'
import { generateTestingConfigs } from './testing.js'
import { generateTreeshakeCheck, inferSubpathsFromExports } from './treeshake.js'
import { generateTSConfig } from './tsconfig.js'
import { generateTailwind } from './tailwind.js'
import { ensureVitePlusWorkspace } from './vite-plus.js'
import { generateTurborepo } from './turborepo.js'
import { generateNx } from './nx.js'
import { generateBun } from './bun.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

export async function generateConfigs(
	config: ProjectConfig,
	targetDir: string,
	options: { skipInstall?: boolean } = {}
) {
	// Python takes its own path (#1089), for the Swift reason: nothing below
	// applies to a repo with no package.json. Locking resolves dependencies over
	// the network, so it follows `--skip-install`.
	if (config.language === 'python') {
		return generatePythonProject(config, targetDir, { lock: !options.skipInstall })
	}

	// Swift takes its own path (#288) rather than opting out of each step below.
	// Everything from here down is rooted in package.json — the file a Swift repo
	// is defined by not having.
	if (config.language === 'swift') {
		return generateSwiftProject(config, targetDir)
	}

	// Go too (#1093): a module has no package.json either.
	if (config.language === 'go') {
		return generateGoProject(config, targetDir)
	}

	// And Rust (#1095).
	if (config.language === 'rust') {
		return generateRustProject(config, targetDir)
	}

	// Decided before anything below writes into src/ (tailwind does), so a repo
	// that already has source never gets starter files mixed into it (#821).
	const writeStarter = !(await hasSource(targetDir))
	const pm = packageManagerOf(config)

	// Generate package.json (must run before generateMiscBaseline,
	// which sets engines.node on the resulting file)
	await generatePackageJson(config, targetDir)

	// Universal baseline: .editorconfig, .nvmrc, engines.node, knip.json
	await generateMiscBaseline(targetDir, pm)

	// Bundle-size budget for publishable libraries. getScripts() emits the
	// matching `size-limit` script, so the budget is runnable from the first
	// commit rather than an inert file implying enforcement (#382).
	if (config.projectType === 'library') {
		await generateSizeLimitConfig(targetDir)
	}

	// Recommend the editor extensions matching the enabled tools
	await generateVscodeExtensions(config, targetDir)

	// Generate TypeScript configuration
	if (config.typescript.enabled) {
		await generateTSConfig(config, targetDir)
	}

	// Generate linting configurations
	if (config.linting.tool !== 'none') {
		await generateLintingConfigs(config, targetDir)
	}

	// Generate testing configurations. Under Vite+ the Vitest config is the
	// `test` key of vite.config.ts, so there is no vitest.config.ts to write.
	if (config.testing.framework !== 'none' && !config.vitePlus) {
		await generateTestingConfigs(config, targetDir)
	}

	// Unconditional: generateGitConfigs already gates husky and commitlint on
	// their own flags, and the .gitignore it also writes has nothing to do with
	// either. Gating the whole call meant any scaffold that declined git hooks —
	// which is every `minimal` run (#461) — got no .gitignore at all.
	await generateGitConfigs(config, targetDir)

	// Generate GitHub Actions workflow
	await generateGitHubActions(config, targetDir)

	// Generate security automation (Dependabot + CodeQL)
	if (config.securityAutomation) {
		await generateSecurityConfigs(targetDir, pm)
	}

	// Generate build configurations
	if (config.bundler !== 'none') {
		await generateBuildConfigs(config, targetDir)
	}

	// Tree-shake verification check (libraries only, when opted-in)
	if (config.treeshakeCheck && config.projectType === 'library') {
		const pkgPath = path.join(targetDir, 'package.json')
		const pkg = (await fs.readJson(pkgPath)) as Record<string, unknown>
		const { allCandidates, defaultAllowed } = inferSubpathsFromExports(pkg)
		if (defaultAllowed && allCandidates.length >= 2) {
			await generateTreeshakeCheck(targetDir, {
				workspaceName: config.projectName,
				allowedSubpath: defaultAllowed,
				forbiddenSubpaths: allCandidates.filter((s) => s !== defaultAllowed),
				packageManager: pm,
			})
			// treeshake-check writes pnpm-workspace.yaml; regenerate knip so it
			// picks up the workspaces form (the baseline pass above ran before the
			// workspace file existed and emitted the flat single-package form).
			await generateKnipConfig(targetDir, pm)
		}
	}

	// The catalog that package.json's `catalog:` vite-plus spec resolves against.
	if (config.vitePlus) await ensureVitePlusWorkspace(targetDir)

	// Approve esbuild's build script for pnpm 11 via pnpm-workspace.yaml. Runs
	// after the treeshake-check path so its richer workspace file (if written)
	// is never clobbered.
	await ensureBuildApprovals(config, targetDir)

	// Family-wide pnpm settings (#314). Runs last of the workspace writers so it
	// merges into whatever they wrote rather than racing them for the file.
	//
	// The scope is read back off the emitted package.json rather than taken from
	// config.projectName: under `--preset` that name is only the directory
	// basename, while generatePackageJson preserves an existing scoped `name`.
	// doctor derives the glob from that same field, so reading the basename left
	// the two disagreeing on every scoped repo (#573).
	// Bun has no workspace settings file: its workspaces live in package.json (#1181).
	if (pm === 'pnpm') {
		const { name } = (await fs.readJson(path.join(targetDir, 'package.json'))) as {
			name?: unknown
		}
		await ensurePnpmSettings(targetDir, bundlerNeedsEsbuild(config), familyGlob(name))
	} else {
		// What replaces them for Bun (#1182): install policy in bunfig.toml and build
		// approvals in package.json. Run once the workspace writers above are done, so
		// the own-package list sees the apps/* workspace the treeshake check added.
		const pkg = (await fs.readJson(path.join(targetDir, 'package.json'))) as Record<string, unknown>
		await ensureTrustedDependencies(targetDir, bundlerNeedsEsbuild(config))
		await ensureBunInstallPolicy(targetDir, pkg)
	}

	// Turborepo task pipeline (pnpm-workspace monorepos, when opted-in)
	if (config.turborepo) {
		await generateTurborepo(targetDir)
	}

	// Nx task orchestrator (alternative to Turborepo, when opted-in)
	if (config.nx) {
		await generateNx(targetDir)
	}

	// Tailwind CSS v4 (frontend projects, when opted-in)
	if (config.tailwind) {
		await generateTailwind(targetDir)
	}

	// Bun runtime (#225): bunfig.toml (the Bun-typed tsconfig is already emitted
	// by generateTSConfig above when config.bun, so generateBun only adds bunfig).
	if (config.bun) {
		await generateBun(targetDir)
	}

	// README before the AI files: those upsert a skills block into it, and an
	// existing README is the user's and must not count as ours (#868).
	await generateReadme(config, targetDir)

	// AI agent files (AGENTS.md, CLAUDE.md, Cursor/Copilot, Claude skill, MCP example)
	if (config.aiSetup) {
		await installAiSetup(targetDir)
	}

	// Entry module + one test, so the scaffold passes its own build and verify.
	if (writeStarter) {
		await generateStarter(config, targetDir)
	}

	// Copy ts-reset if TypeScript is enabled
	if (config.typescript.enabled) {
		await copyTSReset(targetDir)
	}
}

async function copyTSReset(targetDir: string) {
	const toolingRoot = path.resolve(__dirname, '../../../tooling')
	const resetPath = path.join(toolingRoot, 'typescript', 'reset.d.ts')
	const targetPath = path.join(targetDir, 'reset.d.ts')

	if (await fs.pathExists(resetPath)) {
		await fs.copy(resetPath, targetPath)
	}
}
