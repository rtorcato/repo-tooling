import { createHash } from 'node:crypto'
import path from 'node:path'
import fs from '../../base/safe-fs.js'
import { detectAuditLanguage } from './detect-language.js'
import { recordAssetHash } from './lockfile.js'

export type PresetName =
	| 'biome'
	| 'bun'
	| 'nx'
	| 'changesets'
	| 'release-please'
	| 'oxlint'
	| 'tsconfig'
	| 'swiftlint'
	| 'swift-format'
	| 'periphery'
	| 'ruff'
	| 'mypy'
	| 'pytest'
	| 'perlcritic'
	| 'perltidy'
	| 'golangci'
	| 'rust-toolchain'
	| 'cargo-deny'
	| 'claude-skill'
	| 'claude-sync-agents'
	| 'mcp-example'

export interface PresetDefinition {
	source: string
	target: string
	desc: string
	/** Pre-rename paths removed after a successful copy, so consumers migrate cleanly. */
	legacyTargets?: string[]
	/** Picks the source per repo, for an asset that differs by language. */
	sourceFor?: (dir: string) => Promise<string>
}

/**
 * The repo-tooling skill for the repo's language (#1099). `source` on the
 * preset is the TS/JS one; every other language ships its own.
 */
export async function claudeSkillSource(dir: string): Promise<string> {
	const language = await detectAuditLanguage(dir)
	if (language === 'js') return 'tooling/claude/repo-tooling.md'
	return `tooling/claude/repo-tooling-${language === 'unknown' ? 'generic' : language}.md`
}

export const PRESETS: Record<PresetName, PresetDefinition> = {
	biome: {
		// Not named `biome.json`: Biome auto-discovers any file by that name, so
		// shipping one inside this package made it a second root config here (#486).
		source: 'tooling/biome/preset.json',
		target: 'biome.json',
		desc: 'Biome formatter and linter configuration',
	},
	bun: {
		source: 'tooling/bun/bunfig.toml',
		target: 'bunfig.toml',
		desc: 'Bun runtime/test-runner configuration',
	},
	nx: {
		source: 'tooling/nx/nx.json',
		target: 'nx.json',
		desc: 'Nx monorepo task-orchestrator configuration',
	},
	changesets: {
		source: 'tooling/changesets/config.json',
		target: '.changeset/config.json',
		desc: 'Changesets release-tool configuration',
	},
	'release-please': {
		source: 'tooling/release-please/release-please-config.json',
		target: 'release-please-config.json',
		desc: 'Release Please release-tool configuration',
	},
	oxlint: {
		source: 'tooling/oxlint/oxlintrc.json',
		target: '.oxlintrc.json',
		desc: 'Oxlint linter configuration (additive to Biome)',
	},
	tsconfig: {
		source: 'tooling/typescript/tsconfig.base.json',
		target: 'tsconfig.json',
		desc: 'TypeScript base configuration',
	},
	swiftlint: {
		source: 'tooling/swift/swiftlint.yml',
		target: '.swiftlint.yml',
		desc: 'SwiftLint configuration (lint + --fix; the standard swift-common runs)',
	},
	'swift-format': {
		source: 'tooling/swift/swift-format.json',
		target: '.swift-format',
		desc: "Apple swift-format configuration (4-space, 120 columns — matches the module's .editorconfig)",
	},
	periphery: {
		source: 'tooling/swift/periphery.yml',
		target: '.periphery.yml',
		desc: 'Periphery dead-code scan configuration (retains public API)',
	},
	ruff: {
		source: 'tooling/python/ruff.toml',
		target: 'ruff.toml',
		desc: 'Ruff configuration (lint + format — replaces flake8, isort, pyupgrade and black)',
	},
	mypy: {
		source: 'tooling/python/mypy.ini',
		target: 'mypy.ini',
		desc: 'mypy configuration (strict on your code, lenient on untyped dependencies)',
	},
	pytest: {
		source: 'tooling/python/pytest.ini',
		target: 'pytest.ini',
		desc: 'pytest configuration (strict markers and config, warnings as errors)',
	},
	perlcritic: {
		source: 'tooling/perl/perlcriticrc',
		target: '.perlcriticrc',
		desc: 'Perl::Critic configuration (severity 3, with the shared rule exceptions)',
	},
	perltidy: {
		source: 'tooling/perl/perltidyrc',
		target: '.perltidyrc',
		desc: 'perltidy configuration (Perl Best Practices layout at 100 columns)',
	},
	golangci: {
		source: 'tooling/go/golangci.yml',
		target: '.golangci.yml',
		desc: 'golangci-lint v2 configuration (standard linters plus gofmt)',
	},
	'rust-toolchain': {
		source: 'tooling/rust/rust-toolchain.toml',
		target: 'rust-toolchain.toml',
		desc: 'rustup toolchain pin (a channel with clippy and rustfmt)',
	},
	'cargo-deny': {
		source: 'tooling/rust/deny.toml',
		target: 'deny.toml',
		desc: 'cargo-deny configuration (advisories, licences, bans, sources)',
	},
	'claude-skill': {
		source: 'tooling/claude/repo-tooling.md',
		// Claude Code loads skills from `<name>/SKILL.md`, not flat files (#823).
		target: '.claude/skills/repo-tooling/SKILL.md',
		desc: 'Claude Code skill for driving the repo-tooling CLI',
		sourceFor: claudeSkillSource,
		legacyTargets: ['.claude/skills/repo-tooling.md', '.claude/skills/js-tooling.md'],
	},
	'claude-sync-agents': {
		source: 'tooling/claude/sync-agents.mjs',
		target: 'scripts/sync-agents.mjs',
		desc: 'Canonical SKILL.md → AGENTS.md sync script (zero-config; --check mode for CI)',
	},
	'mcp-example': {
		source: 'tooling/mcp/mcp.json.example',
		target: '.mcp.json.example',
		desc: 'Commented MCP server template (copy to .mcp.json to activate)',
	},
}

export function getPackageRoot(): string {
	const cliFile = new URL(import.meta.url).pathname
	return path.dirname(path.dirname(path.dirname(path.dirname(cliFile))))
}

export interface CopyPresetResult {
	source: string
	target: string
	targetPath: string
	desc: string
}

/** sha256 of a file's bytes, or null when it doesn't exist / can't be read. */
export async function hashFile(filepath: string): Promise<string | null> {
	try {
		return createHash('sha256')
			.update(await fs.readFile(filepath))
			.digest('hex')
	} catch {
		return null
	}
}

/** The shipped file `name` copies into `dir`, relative to the package root. */
export async function presetSource(name: PresetName, dir: string): Promise<string> {
	const preset = PRESETS[name]
	return (await preset.sourceFor?.(dir)) ?? preset.source
}

/**
 * The target of `name` in `targetDir` when it already exists with content that
 * differs from what the package ships, else null (#1153). An identical file is
 * not a conflict: copying it again changes nothing.
 */
export async function presetConflict(
	name: PresetName,
	targetDir: string = process.cwd()
): Promise<string | null> {
	const targetPath = path.join(targetDir, PRESETS[name].target)
	const existing = await hashFile(targetPath)
	if (existing === null) return null
	const shipped = await hashFile(path.join(getPackageRoot(), await presetSource(name, targetDir)))
	return existing === shipped ? null : PRESETS[name].target
}

export async function copyPreset(
	name: PresetName,
	targetDir: string = process.cwd()
): Promise<CopyPresetResult> {
	const preset = PRESETS[name]
	const packageRoot = getPackageRoot()
	const source = await presetSource(name, targetDir)
	const sourcePath = path.join(packageRoot, source)
	const targetPath = path.join(targetDir, preset.target)

	await fs.copy(sourcePath, targetPath)

	// Remove the pre-rename artifact so a re-run migrates it instead of leaving both.
	for (const legacy of preset.legacyTargets ?? []) {
		const legacyPath = path.join(targetDir, legacy)
		if (legacyPath !== targetPath) await fs.remove(legacyPath)
	}

	// Stamp what was copied, so doctor can later tell a local edit from a copy
	// the package has moved past (#428). No-ops when the repo has no lockfile.
	const hash = await hashFile(sourcePath)
	if (hash) await recordAssetHash(targetDir, name, hash)

	return {
		source,
		target: preset.target,
		targetPath,
		desc: preset.desc,
	}
}
