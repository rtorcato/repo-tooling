import path from 'node:path'
import chalk from 'chalk'
import fs from 'fs-extra'
import inquirer from 'inquirer'
import { classifyGitEmail, realGitExec } from '../../base/git-identity.js'
import { gitRoot } from '../../base/github-settings.js'
import {
	bunGitlabConflict,
	isPackageManager,
	PACKAGE_MANAGERS,
	type PackageManager,
	packageManagerCommands,
	packageManagerConflicts,
	packageManagerOf,
} from '../../base/package-manager.js'
import { setWriteRoot } from '../../base/safe-fs.js'
import { collectSecretUses, requiredSecrets, secretHints } from '../../base/secrets.js'
import {
	formatNpmPublishGuide,
	type NpmPublishGuide,
	npmPublishGuide,
} from '../../languages/js/npm-trust.js'
import { LANGUAGES, type LanguageModule } from '../../languages/registry.js'
import { pythonNameProblem } from '../../languages/python/scaffold.js'
import { generateConfigs } from '../generators/index.js'
import { detectBunVersion, detectPnpmVersion } from '../generators/misc.js'
import { detectLanguage } from '../utils/detect-language.js'
import { formatGeneratedFiles } from '../utils/format.js'
import { installDependencies } from '../utils/install.js'
import { LOCKFILE_NAME, writeLockfile } from '../utils/lockfile.js'
import { fetchReferenceLockfile } from '../utils/reference-rules.js'
import {
	buildPresetConfig,
	computeFileList,
	CONFIG_SCHEMA,
	PRESET_NAMES,
	type PresetName,
	validateProjectConfig,
} from './setup-presets.js'

export interface ProjectConfig {
	projectName: string
	/**
	 * Primary language of the repo. Optional for backward compat — lockfiles
	 * written before v2 lack it and are migrated to 'js' on read. New setups
	 * always record it. Part of the multi-language seam (#139/#140).
	 * `none` is a repo with no language stack (shell, Docker, docs): setup writes
	 * only this file, so the repo can declare `rules` (#1010).
	 */
	language?: 'js' | 'swift' | 'perl' | 'python' | 'go' | 'kotlin' | 'rust' | 'none'
	/** `cli` is Python-only: a package that also installs a command (#1089). */
	projectType: 'library' | 'web-app' | 'node-api' | 'nextjs-app' | 'react-app' | 'cli'
	typescript: {
		enabled: boolean
		config: 'base' | 'react' | 'vite-app' | 'next' | 'node' | 'express'
	}
	linting: {
		tool: 'biome' | 'eslint' | 'both' | 'none'
		eslintConfig?: 'base' | 'nextjs'
	}
	formatting: {
		tool: 'biome' | 'prettier' | 'none'
	}
	testing: {
		framework: 'vitest' | 'jest' | 'playwright' | 'cypress' | 'none'
		environment?: 'node' | 'browser' | 'both'
	}
	gitHooks: boolean
	commitLint: boolean
	semanticRelease: boolean
	changesets?: boolean
	releasePlease?: boolean
	oxlint?: boolean
	/**
	 * Vite+ (`vite-plus`, the `vp` CLI) owns the toolchain (#897): lint, format and
	 * type-check through `vp check`, tests through `vp test`, builds through
	 * `vp pack` / `vp build`, all configured from `vite.config.ts`. It replaces
	 * Biome, ESLint, Prettier and the Oxlint add-on, so setup rejects the mixes
	 * and doctor stands those checks down. Opt-in: no existing preset sets it.
	 */
	vitePlus?: boolean
	securityAutomation: boolean
	bundler: 'tsup' | 'esbuild' | 'rollup' | 'rolldown' | 'vite' | 'none'
	treeshakeCheck?: boolean
	/** Add publint (validates package.json + dist for publishing mistakes). */
	publint?: boolean
	/** Add a status-badge block to the generated README. */
	badges?: boolean
	/** Scaffold AI agent files (AGENTS.md, CLAUDE.md, Cursor/Copilot, Claude skill, MCP example). */
	aiSetup?: boolean
	/** Scaffold a turbo.json task pipeline (pnpm-workspace monorepos). */
	turborepo?: boolean
	/** Scaffold an nx.json task orchestrator (Turborepo alternative). */
	nx?: boolean
	/** Scaffold Tailwind CSS v4 (PostCSS plugin + CSS entry) for frontend projects. */
	tailwind?: boolean
	/**
	 * Docs settings (#722). `url` defaults to `https://<owner>.github.io/<repo>/`,
	 * `deploy` to `github`. Read by shared-docs and the reusable deploy workflows.
	 */
	docs?: { url?: string; deploy?: 'github' | 'cloudflare' | 'none' }
	/**
	 * @deprecated The docs-site scaffold moved to `@rtorcato/shared-docs` (#718).
	 * Still accepted so existing lockfiles validate; `docsSite: true` with no
	 * `docs` reads as `docs: { deploy: 'github' }` (#722).
	 */
	docsSite?: boolean
	/**
	 * @deprecated The brand scaffold moved to `@rtorcato/shared-docs` (#718).
	 * Still accepted so existing lockfiles validate; it no longer does anything.
	 */
	brand?: boolean
	/**
	 * Target the Bun runtime (#225): a runtime flag on the existing project types,
	 * not a distinct projectType — most Bun consumers still ship Node-compatible
	 * libraries. When set, setup emits a bunfig.toml and the Bun-typed tsconfig.
	 */
	bun?: boolean
	/**
	 * Which package manager the scaffold targets (#1180). Missing means pnpm, so
	 * every existing lockfile reads as before and `LOCKFILE_VERSION` stays put.
	 * Independent of `bun`, the runtime flag: a Bun runtime project can still
	 * install with pnpm, and the other way round. `bun` here is opt-in and pnpm-
	 * only features (Vite+, Turborepo, Nx, GitLab CI) refuse it for now (#1179).
	 */
	packageManager?: PackageManager
}

export interface SetupOptions {
	directory: string
	skipInstall?: boolean
	config?: string
	preset?: string
	dryRun?: boolean
	configSchema?: boolean
	/** Accept a `--preset` as-is instead of reviewing it in an interactive terminal. */
	yes?: boolean
	/** `--from <owner/repo>`: seed the wizard's defaults from that repo's lockfile (#563). */
	from?: string
	/** `--package-manager <pnpm|bun>`: overrides the config's `packageManager` (#1180). */
	packageManager?: string
	/** `--no-ai-setup` sets this false: skip the AI agent files whatever the config says (#830). */
	aiSetup?: boolean
}

/**
 * The opinionated extras a preset turns on, in the order they're offered for
 * review. Each one writes files (or a README block) the user never asked for by
 * name, which is the complaint in #461.
 */
const REVIEWABLE_FEATURES = [
	{ key: 'gitHooks', label: 'Git hooks (Husky + lint-staged)' },
	{ key: 'commitLint', label: 'Conventional commit linting (commitlint)' },
	{ key: 'semanticRelease', label: 'Automated releases (semantic-release)' },
	{ key: 'securityAutomation', label: 'Security automation (Dependabot + CodeQL)' },
	{ key: 'badges', label: 'README status badges' },
	{ key: 'aiSetup', label: 'AI agent rules (AGENTS.md, CLAUDE.md, Cursor, Copilot)' },
] as const satisfies ReadonlyArray<{ key: keyof ProjectConfig; label: string }>

/**
 * A preset run may only ask questions when a human is on both ends of the pipe.
 * Redirect either direction and this is CI — the case `--preset` exists for —
 * where the one-shot behaviour has to stay exactly as it was.
 */
function isInteractiveTerminal(): boolean {
	return process.stdin.isTTY === true && process.stdout.isTTY === true
}

/**
 * Show what the preset resolved to and let the user drop parts of it before a
 * single file is written (#461).
 */
async function reviewPresetConfig(config: ProjectConfig): Promise<ProjectConfig> {
	const files = computeFileList(config)
	console.log(chalk.cyan(`\n📄 This preset writes ${files.length} files:\n`))
	for (const file of files) console.log(chalk.gray(`   ${file}`))
	console.log()

	const enabled = REVIEWABLE_FEATURES.filter((feature) => config[feature.key] === true)
	if (enabled.length === 0) return config

	const { features } = await inquirer.prompt([
		{
			type: 'checkbox',
			name: 'features',
			message: '🧹 Uncheck anything you do not want:',
			choices: enabled.map((feature) => ({
				// Vite+ has no husky or lint-staged: `vp config` installs the hooks (#897).
				name:
					feature.key === 'gitHooks' && config.vitePlus
						? 'Git hooks (vp config + vp staged)'
						: feature.label,
				value: feature.key,
				checked: true,
			})),
		},
	])

	const kept = new Set(features as string[])
	const reviewed = { ...config }
	for (const feature of enabled) {
		if (!kept.has(feature.key)) reviewed[feature.key] = false
	}
	return reviewed
}

/**
 * Read a reference repo's recorded config to seed the wizard (#563). Only
 * `record.config` — the answers — crosses over: `assets` and the
 * `writtenBy`/`writtenAt` stamps describe the reference's own history, and this
 * repo's lockfile gets its own on the first write. `rules` is left behind too,
 * since an `exceptions` entry excuses a deviation in the repo that wrote it.
 *
 * `null` means the reference could not be read — reported plainly and declined,
 * the way `doctor --rules-from` reports "not compared". Falling through to an
 * unseeded wizard would be worse: the user asked for that repo's answers, and
 * generic defaults would be written as though they had confirmed them.
 */
async function seedFromReference(reference: string): Promise<ProjectConfig | null> {
	const result = await fetchReferenceLockfile(reference)
	if (!result.ok) {
		console.error(chalk.red(`\n❌ Cannot seed from ${reference} — ${result.reason}.`))
		console.error(chalk.gray('   Re-run without --from to answer the wizard from scratch.\n'))
		return null
	}
	console.log(
		chalk.cyan(`\n🌱 Seeding defaults from ${reference} — every answer is still yours to change.\n`)
	)
	return result.lockfile.record.config
}

/** `null` means the run was declined, not that it failed — see promptForConfig. */
async function resolveConfig(options: SetupOptions): Promise<ProjectConfig | null> {
	if (options.config && options.preset) {
		console.warn(chalk.yellow('⚠️  Both --config and --preset given; --config wins.\n'))
	}
	if (options.from && (options.config || options.preset)) {
		console.warn(
			chalk.yellow('⚠️  --from seeds the wizard, which --config/--preset skip; ignoring --from.\n')
		)
	}
	if (options.config) {
		const configPath = path.resolve(options.config)
		if (!(await fs.pathExists(configPath))) {
			throw new Error(`Config file not found: ${configPath}`)
		}
		const raw = await fs.readJson(configPath)
		// Accept the `.repo-tooling.json` lockfile itself as the config source, so a
		// repo needs only one file: the lockfile already embeds the full
		// ProjectConfig — under `record.config` since v4, top-level `config` before
		// (#559). Unwrap it here rather than requiring a separate config file (#271).
		const candidate =
			typeof raw === 'object' && raw !== null && 'version' in raw
				? ((raw as { record?: { config?: unknown } }).record?.config ??
					(raw as { config?: unknown }).config ??
					raw)
				: raw
		const { valid, errors } = validateProjectConfig(candidate)
		if (!valid) {
			throw new Error(`Invalid config:\n  - ${errors.join('\n  - ')}`)
		}
		return candidate as ProjectConfig
	}
	if (options.preset) {
		if (!(PRESET_NAMES as readonly string[]).includes(options.preset)) {
			throw new Error(`Unknown preset: ${options.preset}. Available: ${PRESET_NAMES.join(', ')}`)
		}
		const projectName = path.basename(path.resolve(options.directory))
		const config = buildPresetConfig(options.preset as PresetName, projectName)
		// Before the review, so the opted-out files aren't listed as on.
		if (options.aiSetup === false) config.aiSetup = false
		if (options.dryRun || options.yes || !isInteractiveTerminal()) return config
		return reviewPresetConfig(config)
	}
	// The wizard needs someone to answer it. Without a terminal inquirer either
	// dies with an ExitPromptError stack or waits forever on an open pipe (#825).
	if (!isInteractiveTerminal()) {
		console.error(chalk.red('\n❌ setup asks questions, and there is no terminal to answer them.'))
		console.error(
			chalk.gray(`   Use --preset <name> (${PRESET_NAMES.join(', ')}) or --config <path>.\n`)
		)
		process.exitCode = 1
		return null
	}
	let seed: ProjectConfig | undefined
	if (options.from) {
		const seeded = await seedFromReference(options.from)
		if (seeded === null) return null
		seed = seeded
	}
	return promptForConfig(
		path.resolve(options.directory),
		seed,
		options.aiSetup === false,
		options.packageManager as PackageManager | undefined
	)
}

export async function setupProject(options: SetupOptions) {
	if (options.configSchema) {
		console.log(JSON.stringify(CONFIG_SCHEMA, null, 2))
		return
	}

	const targetDir = path.resolve(options.directory)
	const interactive = !options.config && !options.preset
	const dryRun = options.dryRun === true

	if (interactive && !dryRun) {
		console.log(chalk.cyan('\n🛠️  Welcome to repo-tooling setup!\n'))
		console.log(chalk.gray(`Setting up tooling in: ${targetDir}\n`))
	}

	if (options.packageManager !== undefined && !isPackageManager(options.packageManager)) {
		console.error(
			chalk.red(
				`\n❌ Unknown package manager: ${options.packageManager}. Available: ${PACKAGE_MANAGERS.join(', ')}\n`
			)
		)
		process.exitCode = 1
		return
	}

	try {
		// A scaffold into an existing clone must not write through its committed symlinks (#908).
		setWriteRoot((await gitRoot(targetDir)) ?? targetDir)
		// The wizard reads the directory while it asks. A dry run writes nothing, not
		// even the target directory, and a refused name leaves none behind (#1115).
		if (interactive && !dryRun) await fs.ensureDir(targetDir)
		const config = await resolveConfig(options)
		// The language picker bails out for a language whose module hasn't landed
		// yet. It has already explained why — scaffolding a JS project into a Swift
		// repo would be worse than doing nothing.
		if (config === null) return
		// Also covers --config and the Swift wizard, which never ask.
		if (options.aiSetup === false) config.aiSetup = false
		// `--package-manager` wins over a preset, a config file and a seed. pnpm is
		// the default, so it is recorded as no setting at all (#1180).
		if (options.packageManager === 'bun') config.packageManager = 'bun'
		else if (options.packageManager === 'pnpm') delete config.packageManager
		// Bun is JS-only, and four things stay pnpm-only in v1 (#1179). Checked before
		// the dry-run output, like the Python name, so the preview promises only what
		// a run would write.
		const pmErrors: string[] = [
			...(config.packageManager !== undefined && nativeToolchain(config)
				? [
						`packageManager '${config.packageManager}' only applies to JavaScript/TypeScript projects`,
					]
				: []),
			...packageManagerConflicts(config),
		]
		const gitlab = await bunGitlabConflict(targetDir, config)
		if (gitlab) pmErrors.push(gitlab)
		if (pmErrors.length > 0) {
			console.error(chalk.red('\n❌ Cannot scaffold with this package manager:'))
			for (const error of pmErrors) console.error(chalk.red(`   - ${error}`))
			console.error(chalk.gray('   Use pnpm for these, or drop the option that conflicts.\n'))
			process.exitCode = 1
			return
		}
		// `--config` can name a language with no scaffolder; falling through would
		// write a package.json into a Gradle repo.
		if (config.language === 'kotlin') return explainNotScaffoldable(LANGUAGES.kotlin)
		// A name Python cannot import, or that clashes with the stdlib or the
		// scaffold's own tools, scaffolds a broken package (#1115). Checked before
		// the dry-run output too, so the preview doesn't promise what a run refuses.
		if (config.language === 'python') {
			const problem = pythonNameProblem(config.projectName)
			if (problem) {
				console.error(
					chalk.red(`\n❌ Cannot scaffold a Python package named "${config.projectName}".`)
				)
				console.error(chalk.gray(`   ${problem}.`))
				console.error(
					chalk.gray('   Pick another name (rename the directory, or set projectName).\n')
				)
				process.exitCode = 1
				return
			}
		}

		if (dryRun) {
			const files = computeFileList(config)
			const npmPublish = npmPublishFor(config)
			console.log(
				JSON.stringify(
					{ directory: targetDir, config, files, ...(npmPublish && { npmPublish }) },
					null,
					2
				)
			)
			return
		}

		await fs.ensureDir(targetDir)

		// A repo with no language stack gets the lockfile and nothing else (#1010):
		// no package.json, hooks or install. It exists so `rules` have a home.
		if (config.language === 'none') {
			await writeLockfile(targetDir, config)
			console.log(chalk.green(`\n✅ Wrote ${LOCKFILE_NAME} with language "none".\n`))
			console.log(
				chalk.gray(
					'   Declare rules.* in it, then run `npx @rtorcato/repo-tooling doctor` and `fix`.\n'
				)
			)
			return
		}

		if (!interactive) {
			const shape =
				config.language === 'swift'
					? `Swift ${config.projectType}`
					: config.language === 'python'
						? `Python ${config.projectType}`
						: config.language === 'go'
							? `Go ${config.projectType}`
							: config.language === 'rust'
								? `Rust ${config.projectType}`
								: config.projectType
			console.log(chalk.cyan(`\n🛠️  Scaffolding ${shape} in ${targetDir}\n`))
		}
		// Swift, Python, Go and Rust have their own toolchains; pnpm is for the JS path only.
		const install = !options.skipInstall && !nativeToolchain(config)
		// Check before writing a file, so a missing pnpm leaves nothing half-done (#825).
		const pm = packageManagerCommands(packageManagerOf(config))
		if (install && !(pm.name === 'bun' ? detectBunVersion() : detectPnpmVersion())) {
			console.error(chalk.red(`\n❌ ${pm.name} is not on PATH, and setup installs with it.`))
			// Corepack can't install Bun (nodejs/corepack#295), so there is no `corepack enable` hint for it.
			console.error(
				chalk.gray(
					pm.name === 'bun'
						? '   Install Bun (https://bun.sh), or re-run with --skip-install.\n'
						: '   Run `corepack enable` (or install pnpm), or re-run with --skip-install.\n'
				)
			)
			process.exitCode = 1
			return
		}

		console.log(chalk.cyan('\n📝 Generating configuration files...\n'))

		const generated = await generateConfigs(config, targetDir, { skipInstall: options.skipInstall })
		await writeLockfile(targetDir, config)
		if (
			config.treeshakeCheck &&
			config.projectType === 'library' &&
			!nativeToolchain(config) &&
			!(await fs.pathExists(path.join(targetDir, 'apps', 'treeshake-check', 'check.mjs')))
		) {
			console.log(
				chalk.yellow(
					'\n⚠️  Tree-shake check not added: it needs two or more subpath exports, and setup writes only ".". ' +
						'Add them to "exports" with "sideEffects": false, then run `npx @rtorcato/repo-tooling fix treeshake-check` and `fix verify`.'
				)
			)
		}
		if (config.language === 'python' && generated && 'devToolsAdded' in generated) {
			if (generated.devToolsAdded.length > 0) {
				console.log(
					chalk.cyan(
						`\nℹ️  Added ${generated.devToolsAdded.join(', ')} to the dev group in pyproject.toml — CI runs them.`
					)
				)
			}
			if (!generated.uv) {
				console.log(
					chalk.yellow(
						'\n⚠️  Kept the pip flow: uv cannot take over this pyproject.toml ' +
							'(no [project] table, Poetry, or requirements files). CI installs with pip.'
					)
				)
			} else if (!generated.locked) {
				console.log(
					chalk.yellow(
						'\n⚠️  uv.lock is missing or out of date (uv is missing, or setup ran with --skip-install). ' +
							'Install uv, run `uv sync`, and commit uv.lock — CI installs with `uv sync --locked`.'
					)
				)
			}
		}

		// Both steps shell out to pnpm. A Swift package has no dependencies to
		// install and no Biome to format with — SwiftPM resolves on first build,
		// and `swiftlint --fix` is the formatter (it needs a Swift toolchain we
		// can't assume is present).
		if (install) {
			console.log(chalk.cyan('\n📦 Installing dependencies...\n'))
			if (!(await installDependencies(config, targetDir))) {
				console.error(
					chalk.red(
						`\n❌ Setup incomplete: the files are in ${targetDir}, but dependencies did not install. Fix the error above and run \`${pm.install}\` there.\n`
					)
				)
				process.exitCode = 1
				return
			}
			// Format now that the linter/formatter is installed, so the scaffold
			// passes its own `check` out of the box (templates are written by
			// hand and don't match biome/prettier whitespace).
			await formatGeneratedFiles(config, targetDir)
		} else if (!nativeToolchain(config)) {
			// Formatting needs the installed formatter, so it was skipped above and
			// `check` fails until it runs (#821).
			const format =
				config.linting.tool === 'eslint'
					? `${pm.script('format')} && ${pm.script('lint:fix')}`
					: config.linting.tool === 'none'
						? null
						: pm.script('check:fix')
			if (format) {
				console.log(
					chalk.yellow(
						`\n⚠️  --skip-install skipped formatting. Run \`${pm.install} && ${format}\` before \`${pm.script('check')}\`.`
					)
				)
			}
		}

		console.log(chalk.green('\n✅ Setup completed successfully!\n'))
		await showNextSteps(config, targetDir)
	} catch (error) {
		// Ctrl+C (or a closed stdin) at a prompt — a choice, not a crash.
		if (error instanceof Error && error.name === 'ExitPromptError') {
			console.error(chalk.yellow('\nSetup cancelled.'))
			process.exit(1)
		}
		console.error(chalk.red('\n❌ Setup failed:'), error)
		process.exit(1)
	}
}

/**
 * Languages `setup` can scaffold. Deliberately separate from the registry's
 * `supported` flag, which means "has doctor/fix checks" — a language can be
 * auditable before it's scaffoldable (Swift was, between #286 and #288). Both
 * the picker label and the gate below read from here, so the two can't drift.
 */
const SCAFFOLDABLE: ReadonlyArray<LanguageModule['id']> = ['js', 'swift', 'python', 'go', 'rust']

/** A language with its own toolchain: no pnpm install, no JS formatter, no npm publish. */
function nativeToolchain(config: ProjectConfig): boolean {
	return ['swift', 'python', 'go', 'rust'].includes(config.language ?? 'js')
}

/**
 * Ask which language this repo is, defaulting to whatever the target dir looks
 * like. Languages setup can't scaffold yet are still offered — hiding them reads
 * as "repo-tooling is JS-only" when the honest answer is "not yet" (#139).
 */
async function promptForLanguage(targetDir: string, seed?: ProjectConfig): Promise<LanguageModule> {
	const detected = await detectLanguage(targetDir)
	const { language } = await inquirer.prompt([
		{
			type: 'select',
			name: 'language',
			message: '🗣️  What is the primary language of this repo?',
			choices: Object.values(LANGUAGES).map((module) => ({
				name: SCAFFOLDABLE.includes(module.id)
					? module.label
					: `${module.label} (${module.supported ? 'doctor/fix only — no setup preset yet' : 'setup lands with its module'})`,
				value: module.id,
			})),
			// What this dir already looks like beats the reference's language: the
			// files on disk are evidence, the reference is only a suggestion.
			// 'unknown' is a bare dir mid-setup — JS is the historical default.
			default: detected !== 'unknown' ? detected : (seed?.language ?? 'js'),
		},
	])
	return LANGUAGES[language as LanguageModule['id']]
}

function explainNotScaffoldable(module: LanguageModule) {
	console.log(chalk.yellow(`\n⚠️  ${module.label} scaffolding isn't available yet.\n`))
	console.log(
		chalk.gray(
			module.supported
				? `   doctor and fix already audit ${module.label} repos — both the language-agnostic\n` +
						`   checks (CI, CodeQL, Dependabot, GitHub repo settings) and the ${module.label}-specific\n` +
						'   ones:\n'
				: `   doctor and fix already cover ${module.label} repos with the language-agnostic\n` +
						'   checks (CI, CodeQL, Dependabot, GitHub repo settings):\n'
		)
	)
	console.log(chalk.gray('     npx @rtorcato/repo-tooling doctor\n'))
	console.log(
		chalk.gray(
			`   ${module.label} setup presets are tracked at\n` +
				'   https://github.com/rtorcato/repo-tooling/issues/139\n'
		)
	)
}

/**
 * `null` when the chosen language has no scaffolding yet; nothing is written.
 *
 * @param seed A reference repo's recorded config (#563). It moves the *defaults*
 *   only — every question is still asked, so seeding can never write an answer
 *   the user did not see. `projectName` is deliberately never seeded: a new repo
 *   is not the reference repo.
 */
async function promptForConfig(
	targetDir: string,
	seed?: ProjectConfig,
	/** `--no-ai-setup` already answered the AI question with no. */
	skipAi = false,
	/** `--package-manager` already answered the package-manager question. */
	forcedPackageManager?: PackageManager
): Promise<ProjectConfig | null> {
	const language = await promptForLanguage(targetDir, seed)

	// Gate on SCAFFOLDABLE, not `module.supported` — Swift is supported (#286)
	// but has no preset yet (#288), and falling through here would write a
	// package.json into a Swift repo.
	if (!SCAFFOLDABLE.includes(language.id)) {
		explainNotScaffoldable(language)
		return null
	}

	// Swift has exactly one shape to scaffold, so there is nothing to ask beyond
	// the name: SwiftLint, Periphery and `swift test` are the standard, not
	// options (see the `swift-library` preset). A wizard whose every question has
	// one answer is worse than no wizard.
	if (language.id === 'swift') {
		const { projectName } = await inquirer.prompt([
			{
				type: 'input',
				name: 'projectName',
				message: '📦 What is your package name?',
				default: path.basename(targetDir),
				validate: (input: string) => input.trim().length > 0 || 'Package name is required',
			},
		])
		return buildPresetConfig('swift-library', projectName)
	}

	// Go, for the same reason: one shape (`go-library`), so only the name is asked.
	// A full import path (`github.com/acme/thing`) becomes the module path.
	if (language.id === 'go') {
		const { projectName } = await inquirer.prompt([
			{
				type: 'input',
				name: 'projectName',
				message: '📦 What is your module name (or full module path)?',
				default: path.basename(targetDir),
				validate: (input: string) => input.trim().length > 0 || 'Module name is required',
			},
		])
		return buildPresetConfig('go-library', projectName)
	}

	// Rust has one shape too (`rust-library`).
	if (language.id === 'rust') {
		const { projectName } = await inquirer.prompt([
			{
				type: 'input',
				name: 'projectName',
				message: '📦 What is your crate name?',
				default: path.basename(targetDir),
				validate: (input: string) => input.trim().length > 0 || 'Crate name is required',
			},
		])
		return buildPresetConfig('rust-library', projectName)
	}

	// Python: the name and one real choice — a plain library or one that also
	// installs a command. Ruff, mypy, pytest and uv are the standard, not options.
	if (language.id === 'python') {
		const { projectName, kind } = await inquirer.prompt([
			{
				type: 'input',
				name: 'projectName',
				message: '📦 What is your package name?',
				default: path.basename(targetDir),
				validate: (input: string) =>
					input.trim().length === 0
						? 'Package name is required'
						: (pythonNameProblem(input) ?? true),
			},
			{
				type: 'select',
				name: 'kind',
				message: '🐍 What are you building?',
				choices: [
					{ name: '📚 Library', value: 'python-library' },
					{ name: '⌨️  CLI (library plus a command)', value: 'python-cli' },
				],
			},
		])
		return buildPresetConfig(kind as PresetName, projectName)
	}

	// Narrowing for the question list below, which is JS-shaped throughout.
	if (language.id !== 'js') return null

	// Turborepo only makes sense in a pnpm-workspace monorepo, so the prompt is
	// only offered when one is already present in the target dir.
	const hasWorkspace = await fs.pathExists(path.join(targetDir, 'pnpm-workspace.yaml'))
	// Two questions ask for something the config stores as a set of booleans, so
	// their seeded default has to be derived rather than read.
	const seededReleaseTool = !seed
		? 'semantic-release'
		: seed.semanticRelease
			? 'semantic-release'
			: seed.changesets
				? 'changesets'
				: seed.releasePlease
					? 'release-please'
					: 'none'
	const seededOrchestrator = !seed ? 'turbo' : seed.turborepo ? 'turbo' : seed.nx ? 'nx' : 'none'
	const answers = await inquirer.prompt([
		{
			type: 'input',
			name: 'projectName',
			message: '📦 What is your project name?',
			default: path.basename(process.cwd()),
			validate: (input: string) => input.trim().length > 0 || 'Project name is required',
		},
		{
			type: 'select',
			name: 'projectType',
			message: '🏗️  What type of project are you building?',
			default: seed?.projectType,
			choices: [
				{ name: '📚 Library/Package', value: 'library' },
				{ name: '🌐 Web Application', value: 'web-app' },
				{ name: '🚀 Node.js API', value: 'node-api' },
				{ name: '⚡ Next.js App', value: 'nextjs-app' },
				{ name: '⚛️  React App', value: 'react-app' },
			],
		},
		{
			type: 'select',
			name: 'packageManager',
			message: '📦 Which package manager?',
			choices: [
				{ name: '🐙 pnpm (default)', value: 'pnpm' },
				{ name: '🥟 Bun (opt-in; no Vite+, Turborepo, Nx or GitLab CI yet)', value: 'bun' },
			],
			default: seed?.packageManager ?? 'pnpm',
			when: () => !forcedPackageManager,
		},
		{
			type: 'confirm',
			name: 'vitePlus',
			message: '⚡ Use Vite+ (one `vp` toolchain for lint, format, test and build)?',
			default: seed?.vitePlus ?? false,
			// Same two types validateProjectConfig accepts for vitePlus (#897). Vite+
			// is pnpm-only, so it isn't offered with Bun (#1180).
			when: (answers: any) =>
				(answers.projectType === 'library' || answers.projectType === 'web-app') &&
				(forcedPackageManager ?? answers.packageManager) !== 'bun',
		},
		{
			type: 'confirm',
			name: 'useTypeScript',
			message: '📘 Do you want to use TypeScript?',
			default: seed?.typescript.enabled ?? true,
		},
		{
			type: 'select',
			name: 'tsConfig',
			message: '⚙️  Which TypeScript configuration?',
			choices: (answers: any) => {
				const baseChoices = [
					{ name: '🔧 Base (General purpose)', value: 'base' },
					{ name: '🖥️  Node.js', value: 'node' },
				]

				if (answers.projectType === 'nextjs-app') {
					return [{ name: '⚡ Next.js', value: 'next' }, ...baseChoices]
				}
				if (answers.projectType === 'react-app' || answers.projectType === 'web-app') {
					return [
						// First, so it's the default: most React projects are apps, and the
						// react preset is library-shaped — no vite/client, tests excluded.
						{ name: '⚛️  React + Vite app', value: 'vite-app' },
						{ name: '📦 React library', value: 'react' },
						...baseChoices,
					]
				}
				if (answers.projectType === 'node-api') {
					return [
						{ name: '🚀 Express/API', value: 'express' },
						{ name: '🖥️  Node.js', value: 'node' },
					]
				}

				return baseChoices
			},
			default: seed?.typescript.config,
			when: (answers: any) => answers.useTypeScript,
		},
		{
			type: 'select',
			name: 'lintingTool',
			message: '🔍 Which linting/formatting tool?',
			choices: [
				{ name: '⚡ Biome (Fast, all-in-one)', value: 'biome' },
				{ name: '🔧 ESLint (Configurable)', value: 'eslint' },
				{ name: '🔥 Both Biome + ESLint', value: 'both' },
				{ name: '❌ None', value: 'none' },
			],
			default: seed?.linting.tool ?? 'biome',
			// Vite+ owns lint and format, so Biome/ESLint/Prettier are never offered.
			when: (answers: any) => !answers.vitePlus,
		},
		{
			type: 'select',
			name: 'eslintConfig',
			message: '🔧 Which ESLint configuration?',
			choices: (answers: any) => {
				const choices = [{ name: '🔧 Base configuration', value: 'base' }]
				if (answers.projectType === 'nextjs-app') {
					choices.unshift({ name: '⚡ Next.js configuration', value: 'nextjs' })
				}
				return choices
			},
			default: seed?.linting.eslintConfig,
			when: (answers: any) => answers.lintingTool === 'eslint' || answers.lintingTool === 'both',
		},
		{
			type: 'confirm',
			name: 'oxlint',
			message: '🦀 Also run Oxlint alongside (50–100× faster than ESLint)?',
			default: seed?.oxlint ?? false,
			when: (answers: any) => !answers.vitePlus && answers.lintingTool !== 'none',
		},
		{
			type: 'select',
			name: 'testingFramework',
			message: '🧪 Which testing framework?',
			choices: [
				{ name: '⚡ Vitest (Fast, Vite-powered)', value: 'vitest' },
				{ name: '🃏 Jest (Traditional)', value: 'jest' },
				{ name: '🎭 Playwright (E2E)', value: 'playwright' },
				{ name: '🌲 Cypress (E2E)', value: 'cypress' },
				{ name: '❌ None', value: 'none' },
			],
			default: seed?.testing.framework ?? 'vitest',
			// Vite+ runs Vitest, so there is nothing to pick.
			when: (answers: any) => !answers.vitePlus,
		},
		{
			type: 'select',
			name: 'testEnvironment',
			message: '🌍 Test environment?',
			choices: [
				{ name: '🖥️  Node.js', value: 'node' },
				{ name: '🌐 Browser (DOM)', value: 'browser' },
				{ name: '🔄 Both', value: 'both' },
			],
			when: (answers: any) => answers.testingFramework === 'jest',
			default: seed?.testing.environment ?? 'node',
		},
		{
			type: 'confirm',
			name: 'gitHooks',
			message: (answers: any) =>
				answers.vitePlus
					? '🪝 Set up Git hooks (vp config + vp staged)?'
					: '🪝 Set up Git hooks (Husky + lint-staged)?',
			default: seed?.gitHooks ?? true,
		},
		{
			type: 'confirm',
			name: 'commitLint',
			message: '📝 Set up conventional commit linting?',
			default: seed?.commitLint ?? true,
			when: (answers: any) => answers.gitHooks,
		},
		{
			type: 'select',
			name: 'releaseTool',
			message: '🚀 Automated release tool?',
			choices: [
				{ name: '📦 semantic-release (commit-message-driven)', value: 'semantic-release' },
				{ name: '📝 Changesets (changeset-file-driven, monorepo-friendly)', value: 'changesets' },
				{ name: '🙏 Release Please (Google, release-PR-driven)', value: 'release-please' },
				{ name: '❌ None', value: 'none' },
			],
			default: seededReleaseTool,
			when: (answers: any) => answers.projectType === 'library',
		},
		{
			type: 'confirm',
			name: 'treeshakeCheck',
			message: '🌳 Add a tree-shake verification check (apps/treeshake-check)?',
			default: seed?.treeshakeCheck ?? false,
			when: (answers: any) => answers.projectType === 'library',
		},
		{
			type: 'confirm',
			name: 'publint',
			message: '📦 Add publint to lint your package before publishing?',
			default: seed?.publint ?? true,
			when: (answers: any) => answers.projectType === 'library',
		},
		{
			type: 'confirm',
			name: 'badges',
			message: '🔖 Add status badges (CI, npm, coverage, license) to the README?',
			default: seed?.badges ?? true,
		},
		{
			type: 'confirm',
			name: 'securityAutomation',
			message: '🛡️  Include security automation (Dependabot + CodeQL)?',
			default: seed?.securityAutomation ?? true,
		},
		{
			type: 'confirm',
			name: 'aiSetup',
			message: '🤖 Add AI agent rules (AGENTS.md, CLAUDE.md, Cursor, Copilot, Claude skill)?',
			default: seed?.aiSetup ?? true,
			when: () => !skipAi,
		},
		{
			type: 'select',
			name: 'orchestrator',
			message: '🚀 Monorepo task orchestrator?',
			choices: [
				{ name: '⚡ Turborepo (turbo.json)', value: 'turbo' },
				{ name: '🔷 Nx (nx.json)', value: 'nx' },
				{ name: '❌ None', value: 'none' },
			],
			default: seededOrchestrator,
			// Turborepo and Nx are pnpm-only for now, so Bun skips the question (#1180).
			when: (answers: any) =>
				hasWorkspace && (forcedPackageManager ?? answers.packageManager) !== 'bun',
		},
		{
			type: 'confirm',
			name: 'tailwind',
			message: '🎨 Add Tailwind CSS v4 (PostCSS plugin + globals.css)?',
			default: seed?.tailwind ?? true,
			// Only meaningful for frontend project types.
			when: (answers: any) =>
				answers.projectType === 'web-app' ||
				answers.projectType === 'react-app' ||
				answers.projectType === 'nextjs-app',
		},
		{
			type: 'select',
			name: 'bundler',
			message: '📦 Which bundler/build tool?',
			choices: (answers: any) => {
				const choices = [
					{ name: '📦 tsup (TypeScript packages)', value: 'tsup' },
					{ name: '⚡ esbuild (Fast bundling)', value: 'esbuild' },
					{ name: '🍣 Rollup (library bundler)', value: 'rollup' },
					{ name: '🦀 Rolldown (Rust, Rollup-compatible)', value: 'rolldown' },
					{ name: '❌ None', value: 'none' },
				]

				if (answers.projectType === 'web-app' || answers.projectType === 'react-app') {
					choices.unshift({ name: '⚡ Vite (Modern web apps)', value: 'vite' })
				}

				return choices
			},
			default: seed?.bundler,
			// Next.js has its own bundler, and Vite+ builds with Vite.
			when: (answers: any) => answers.projectType !== 'nextjs-app' && !answers.vitePlus,
		},
		{
			type: 'confirm',
			name: 'bun',
			message: '🥟 Target the Bun runtime (bunfig.toml + Bun-typed tsconfig)?',
			// Bun as the package manager makes the runtime the likely answer too (#1180).
			default: (answers: any) =>
				seed?.bun ?? (forcedPackageManager ?? answers.packageManager) === 'bun',
			// A runtime flag, not a project type — offer it for Node-compatible
			// library/API targets, not the browser-framework types.
			when: (answers: any) =>
				answers.projectType === 'library' || answers.projectType === 'node-api',
		},
	])

	// Answered, not inferred: with Vite+ the skipped questions leave nothing in
	// `answers`, and the config must still say what validateProjectConfig wants.
	const vitePlus = answers.vitePlus === true
	const packageManager: PackageManager = forcedPackageManager ?? answers.packageManager ?? 'pnpm'

	return {
		projectName: answers.projectName,
		// The real answer from the language question above, not a hardcoded 'js'
		// (#284) — the lockfile is what doctor/fix gate on later.
		language: language.id,
		projectType: answers.projectType,
		typescript: {
			enabled: answers.useTypeScript || false,
			config: answers.tsConfig || 'base',
		},
		linting: {
			tool: vitePlus ? 'none' : answers.lintingTool || 'none',
			eslintConfig: vitePlus ? undefined : answers.eslintConfig,
		},
		formatting: {
			tool: vitePlus
				? 'none'
				: answers.lintingTool === 'biome' || answers.lintingTool === 'both'
					? 'biome'
					: answers.lintingTool === 'eslint'
						? 'prettier'
						: 'none',
		},
		testing: vitePlus
			? { framework: 'vitest', environment: 'node' }
			: {
					framework: answers.testingFramework || 'none',
					environment: answers.testEnvironment,
				},
		gitHooks: answers.gitHooks || false,
		commitLint: answers.commitLint || false,
		semanticRelease: answers.releaseTool === 'semantic-release',
		changesets: answers.releaseTool === 'changesets',
		releasePlease: answers.releaseTool === 'release-please',
		oxlint: !vitePlus && (answers.oxlint || false),
		securityAutomation: answers.securityAutomation ?? false,
		bundler: vitePlus ? 'vite' : answers.bundler || 'none',
		...(vitePlus && { vitePlus }),
		treeshakeCheck: answers.treeshakeCheck || false,
		publint: answers.publint ?? false,
		badges: answers.badges ?? false,
		aiSetup: answers.aiSetup ?? false,
		turborepo: answers.orchestrator === 'turbo',
		nx: answers.orchestrator === 'nx',
		tailwind: answers.tailwind ?? false,
		bun: answers.bun ?? false,
		// Only written for Bun: a pnpm config stays exactly what it was (#1180).
		...(packageManager === 'bun' && { packageManager }),
	}
}

/**
 * The npmjs.com trusted-publisher values for a scaffold whose release job
 * publishes (#687). Owner/repo aren't known yet at setup time, so they stay
 * placeholders; `fix npm-trusted-publisher` derives them once the repo exists.
 * The generated job always declares `environment: release` (#785).
 */
export function npmPublishFor(config: ProjectConfig): NpmPublishGuide | null {
	if (nativeToolchain(config) || config.projectType !== 'library' || !config.semanticRelease)
		return null
	return npmPublishGuide({
		name: config.projectName,
		owner: '<owner>',
		repo: '<repo>',
		file: 'release.yml',
		environment: 'release',
	})
}

async function showNextSteps(config: ProjectConfig, targetDir: string) {
	console.log(chalk.bold('\n📋 Next Steps:\n'))

	const steps = []

	// First, because it blocks the first commit (or makes git invent an address
	// from the hostname) — doctor would only say so after the fact (#828).
	if (classifyGitEmail(await realGitExec(['config', '--get', 'user.email'], targetDir)) !== 'ok') {
		steps.push(
			'✉️  Set your git email before the first commit: git config --global user.email you@yourdomain.com'
		)
	}

	const pm = packageManagerCommands(packageManagerOf(config))
	// `pnpm biome check .` and `bunx --no-install biome check .`: a binary, not a package.json script.
	const bin = (cmd: string) => (pm.name === 'bun' ? pm.exec(cmd) : `pnpm ${cmd}`)
	// Every step in the else-branch names a pnpm script. Swift's equivalents are
	// SwiftPM and SwiftLint commands — and neither tool ships with the scaffold,
	// so the last line is how to get them.
	if (config.language === 'swift') {
		steps.push(
			'🏗️  Build with: swift build',
			'🧪 Run tests with: swift test',
			'🔍 Lint and format with: swiftlint --fix (CI runs swiftlint lint --strict)',
			'🧹 Find dead code with: periphery scan',
			'📦 Install both tools with: brew install swiftlint periphery'
		)
	} else if (config.language === 'python') {
		steps.push(
			'📦 Install with: uv sync',
			'🧪 Run tests with: uv run pytest',
			'🔍 Lint and format with: uv run ruff check --fix && uv run ruff format',
			'🔎 Type-check with: uv run mypy .',
			'🪝 Enable the git hooks once per clone: git config core.hooksPath .githooks'
		)
	} else if (config.language === 'go') {
		steps.push(
			'🧪 Run tests with: go test -race ./...',
			'🔍 Lint with: golangci-lint run (format with: gofmt -w .)',
			'📦 Install golangci-lint v2 with: brew install golangci-lint',
			'🏷️  Set the real module path if it is a placeholder: go mod edit -module github.com/OWNER/REPO',
			'🪝 Enable the git hooks once per clone: git config core.hooksPath .githooks'
		)
	} else if (config.language === 'rust') {
		steps.push(
			'🧪 Run tests with: cargo test (the first build writes Cargo.lock; commit it)',
			'🔍 Lint with: cargo clippy --all-targets -- -D warnings (format with: cargo fmt)',
			'📦 Install cargo-deny with: cargo install --locked cargo-deny',
			'🪝 Enable the git hooks once per clone: git config core.hooksPath .githooks'
		)
	} else {
		if (config.typescript.enabled) {
			steps.push('🔧 Customize your tsconfig.json as needed')
		}

		if (config.linting.tool !== 'none') {
			steps.push(
				`🔍 Run linting with: ${bin(config.linting.tool === 'biome' ? 'biome check .' : 'eslint .')}`
			)
		}

		if (config.testing.framework !== 'none') {
			steps.push(`🧪 Run tests with: ${bin(config.testing.framework)}`)
		}

		if (config.gitHooks) {
			steps.push('🪝 Commit your changes to test the git hooks')
		}
	}

	steps.push(
		`🔒 ${LOCKFILE_NAME} records your setup choices — doctor uses it to suppress intentional opt-outs`
	)
	steps.push('📖 Check the generated README.md for more details')

	steps.forEach((step, index) => {
		console.log(`  ${index + 1}. ${step}`)
	})

	// A brand-new package isn't on npm yet, so the bootstrap order always applies.
	const npmPublish = npmPublishFor(config)
	if (npmPublish) {
		console.log(chalk.bold('\n📦 Publish to npm (OIDC trusted publishing — no NPM_TOKEN):\n'))
		for (const line of formatNpmPublishGuide(npmPublish, true)) console.log(`  ${line}`)
	}

	const secrets = requiredSecrets(await collectSecretUses(targetDir))
	if (secrets.length > 0) {
		console.log(chalk.bold('\n🔐 GitHub setup (secrets the workflows need):\n'))
		for (const line of secretHints(secrets)) console.log(`  ${line}`)
		console.log(
			'  Then: `fix github-settings` (branch protection), `fix release-environment` (release gate), and `doctor` to confirm'
		)
	}

	const skipped = collectSkippedFixSuggestions(config)
	if (skipped.length > 0) {
		console.log(chalk.bold('\n💡 Want to add something you skipped?\n'))
		for (const s of skipped) {
			console.log(`  ${chalk.gray('-')} ${s}`)
		}
	}

	console.log(
		chalk.dim('\n📁 All configuration files have been generated in your project directory.')
	)
	console.log(chalk.dim('   You can modify them to suit your specific needs.\n'))
}

function collectSkippedFixSuggestions(config: ProjectConfig): string[] {
	const suggestions: string[] = []
	// Every suggestion below is a JS fix target (husky, biome, vitest…). On a
	// Swift repo they'd all be wrong — `fix` doesn't even offer them there — so
	// the Swift scaffold gets only the doctor line at the end.
	if (nativeToolchain(config)) {
		return ['Run `npx @rtorcato/repo-tooling doctor` any time to audit drift']
	}
	if (!config.gitHooks) {
		suggestions.push('Run `npx @rtorcato/repo-tooling fix husky` to add git hooks later')
	}
	if (!config.commitLint) {
		suggestions.push(
			'Run `npx @rtorcato/repo-tooling fix commitlint` to add conventional-commit linting'
		)
	}
	if (!config.semanticRelease && config.projectType === 'library') {
		suggestions.push(
			'Run `npx @rtorcato/repo-tooling fix semantic-release` to add automated releases'
		)
	}
	if (!config.securityAutomation) {
		suggestions.push(
			'Run `npx @rtorcato/repo-tooling fix dependabot` and `fix codeql` for security automation'
		)
	}
	if (config.linting.tool === 'none') {
		suggestions.push('Run `npx @rtorcato/repo-tooling fix biome` or `fix eslint` to add linting')
	}
	if (config.testing.framework === 'none') {
		suggestions.push('Run `npx @rtorcato/repo-tooling fix vitest` to add a test runner')
	}
	if (config.projectType === 'library' && !config.treeshakeCheck) {
		suggestions.push(
			'Run `npx @rtorcato/repo-tooling fix treeshake-check` to add an esbuild-based tree-shake assertion'
		)
	}
	suggestions.push('Run `npx @rtorcato/repo-tooling doctor` any time to audit drift')
	return suggestions
}
