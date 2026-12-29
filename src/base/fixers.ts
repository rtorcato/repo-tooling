/**
 * The fixer contract plus the language-agnostic fixers (#286, #303).
 *
 * These are the fixers for the checks in ./checks.ts — repo hygiene, security
 * automation, community health, AI agent files, GitHub repo settings. Nothing
 * here reads a package.json or emits a toolchain-specific step, so every
 * language module gets them for free; `fix` concatenates them with the module's
 * own set.
 *
 * Not here: `github-actions` / `gitlab-ci` / `lockfile`. Their *content* is
 * language-shaped (CI steps, recorded tool choices), so each module ships its
 * own — see src/base/ci.ts for the shell they share.
 */
import path from 'node:path'
import chalk from 'chalk'
import { pinActions } from './action-pins.js'
import fs from './safe-fs.js'
import { detectPackageManagerIn, packageManagerCommands } from './package-manager.js'
import { installAgentRules, installAiSetup } from '../cli/generators/agent-rules.js'
import { generateCommunityHealth } from '../cli/generators/community-health.js'
import { generateCommitlintConfig } from '../cli/generators/git.js'
import { generateCodeowners, generateEditorConfig } from '../cli/generators/misc.js'
import {
	dependabotConfigDeltas,
	dependabotEcosystemFor,
	detectContainerEcosystems,
	findDependabotIgnoreRules,
	generateCodeQLWorkflow,
	generateDependabotConfig,
	generateRenovateConfig,
	readDependabotConfig,
	renderAutomergeWorkflowOver,
} from '../cli/generators/security.js'
import { classifyCopiedAssets } from '../cli/utils/copied-assets.js'
import { copyPreset } from '../cli/utils/copy-preset.js'
import { detectAuditLanguage } from '../cli/utils/detect-language.js'
import type { Lockfile } from '../cli/utils/lockfile.js'
import { resolveLanguageModule } from '../languages/registry.js'
import {
	addCodeQLLanguages,
	codeqlLanguagesFor,
	findCodeQLWorkflow,
	missingCodeQLLanguages,
} from './codeql.js'
import {
	applyGithubSettings,
	applyReleaseEnvironment,
	RELEASE_ENV_CHECK,
	RELEASE_GATE_CHECK,
	releases,
} from './github-settings.js'
import {
	ACTION_PINS_CHECK,
	CI_PERMISSIONS_CHECK,
	jobsOnDefaultToken,
	readActionPins,
} from './checks.js'
import { FixerAbort } from './fixer-abort.js'
import { closeCompletedMilestones } from './milestones.js'
import type { CheckResult } from './types.js'

/** A parsed package.json, or null when the repo has none (any non-JS repo). */
export type Pkg = Record<string, unknown> | null

interface FixerContext {
	targetDir: string
	/** Always null outside the JS module — kept on the shared context so one
	 * fixer-runner drives every language. */
	pkg: Pkg
	result: CheckResult
	lock: Lockfile | null
	/** True under `--yes` / `--json`, so a fixer knows a prompt is not available. */
	assumeYes: boolean
	/**
	 * Where `.github/` and git state live: the repo root above a `-d packages/x`
	 * (#862), matching what the checks read since #859. Resolved by the runner,
	 * which pins it to the temp copy for a `--diff` preview, so a fixer that
	 * follows it can never escape into the real repo. Unset means `targetDir`.
	 */
	root?: string
}

export type FixRiskLevel = 'destructive' | 'safe-merge' | 'safe-add'

export interface Fixer {
	target: string
	description: string
	/** Doctor check names this fixer resolves. */
	appliesTo: string[]
	outputs: string[]
	/**
	 * Files only this fixer writes, when `outputs` also lists files that exist
	 * for other reasons (`package.json`). A targeted fix runs when none exist,
	 * even if the check is `ok` (#1219). Defaults to `outputs`.
	 */
	probeOutputs?: string[]
	/**
	 * - destructive (default): overwrites the target file
	 * - safe-merge: modifies an existing file without replacing user values
	 * - safe-add: only writes when the target file doesn't yet exist
	 */
	riskLevel?: FixRiskLevel
	canFixDrift?: boolean
	/**
	 * Never run by a bare `fix` / `fix --yes`; only when named as the target.
	 * For fixers whose blast radius is outside the repo — silently rewriting a
	 * developer's user-global agent skills because they ran a repo audit is a bad
	 * surprise, and the drift policy's whole promise is that it doesn't surprise.
	 */
	explicitOnly?: boolean
	/**
	 * The output neither imports nor depends on `@rtorcato/repo-tooling`, so the
	 * fixer may run inside this repo itself under `REPO_TOOLING_ALLOW_SELF=1`
	 * (#673). Everything else stays blocked there: a config that extends our own
	 * preset can't resolve in the repo that ships it.
	 */
	selfSafe?: boolean
	/**
	 * Advisories printed from here go to `console.error`, never `console.log`:
	 * stdout is the `--json` payload's channel and a stray line lands in the
	 * middle of it, breaking every parser downstream (#357). They're diagnostics,
	 * not results, so stderr is the right stream regardless of the flag.
	 */
	run(ctx: FixerContext): Promise<{ filesWritten: string[] }>
}

export { FixerAbort }

/**
 * The repo's language module, resolved from its marker files. No marker → no
 * manifest ecosystem and no CodeQL matrix, rather than npm/JS guessed (#632).
 */
async function moduleFor(targetDir: string) {
	return (
		resolveLanguageModule(await detectAuditLanguage(targetDir)) ?? {
			label: 'unrecognized-language',
			codeqlLanguages: [],
			dependabotEcosystem: null,
		}
	)
}

/**
 * `git push`, including a push with global options between the two words:
 * `git -C site push`, `git -c user.name=x push`, `git --git-dir=.g push` (#1145).
 * A `-C`/`-c`/`--git-dir`/`--work-tree`/`--namespace` argument may be a separate
 * word, quoted or not.
 */
const GIT_ARG = String.raw`(?:"[^"]*"|'[^']*'|\S+)`
const GIT_PUSH = new RegExp(
	String.raw`\bgit(?:\s+(?:-[Cc]\s+${GIT_ARG}|--(?:git-dir|work-tree|namespace|exec-path|super-prefix|config-env)\s+${GIT_ARG}|-{1,2}[\w][\w=.:/@-]*))*\s+push\b`
)

export const BASE_FIXERS: Fixer[] = [
	{
		target: 'copied-assets',
		description:
			'Re-copy presets that are unchanged since they were copied but older than the version this package ships',
		appliesTo: ['Copied assets'],
		outputs: ['(the stale copied presets, re-copied in place)'],
		canFixDrift: true,
		async run({ targetDir }) {
			// Only the `stale` ones: their content provably still matches what was
			// copied, so overwriting loses nothing. `modified` assets are somebody's
			// deliberate fork and stay a human decision (#428).
			const stale = (await classifyCopiedAssets(targetDir)).filter((a) => a.state === 'stale')
			const filesWritten: string[] = []
			for (const asset of stale) {
				filesWritten.push((await copyPreset(asset.preset, targetDir)).target)
			}
			return { filesWritten }
		},
	},
	{
		target: 'editorconfig',
		selfSafe: true,
		description: 'Scaffold .editorconfig (UTF-8, LF, tab indent)',
		appliesTo: ['EditorConfig'],
		outputs: ['.editorconfig'],
		canFixDrift: true,
		async run({ targetDir }) {
			await generateEditorConfig(targetDir)
			return { filesWritten: ['.editorconfig'] }
		},
	},
	{
		target: 'commitlint',
		description:
			'Scaffold commitlint.config.mjs + the husky commit-msg hook, and install @commitlint/cli',
		// Conventional Commits is a repo convention, not a JS one (#309) — the
		// config is identical in any repo. Running commitlint still needs node on
		// PATH, which is why the Swift hooks don't wire a commit-msg hook.
		appliesTo: ['Commitlint'],
		outputs: ['commitlint.config.mjs', '.husky/commit-msg', 'package.json (devDependencies)'],
		// safe-merge: only missing devDependencies are added, existing ranges stand.
		riskLevel: 'safe-merge',
		canFixDrift: true,
		async run({ targetDir }) {
			const filesWritten = await generateCommitlintConfig(targetDir)
			if (filesWritten.includes('package.json')) {
				const pm = packageManagerCommands((await detectPackageManagerIn(targetDir)) ?? 'pnpm')
				console.error(chalk.dim(`   reminder: run \`${pm.install}\` to install commitlint`))
			}
			return { filesWritten }
		},
	},
	{
		target: 'dependabot',
		description:
			'Scaffold the canonical .github/dependabot.yml (monthly, grouped: production-minor/dev-minor/major-updates) + the dependabot-automerge workflow',
		appliesTo: ['Dependabot'],
		outputs: ['.github/dependabot.yml', '.github/workflows/dependabot-automerge.yml'],
		canFixDrift: true,
		async run({ targetDir }) {
			const ecosystem = await dependabotEcosystemFor(targetDir)
			const containers = await detectContainerEcosystems(targetDir)
			// The config is already canonical for this repo's ecosystem, so only the
			// workflow half drifts. Leave the config — and its repo-authored comments
			// — alone rather than regenerate a file with nothing to change (#631).
			const existing = await readDependabotConfig(targetDir)
			if (
				existing &&
				dependabotConfigDeltas(existing.content, ecosystem, containers).length === 0
			) {
				await fs.outputFile(
					path.join(targetDir, '.github', 'workflows', 'dependabot-automerge.yml'),
					await renderAutomergeWorkflowOver(targetDir)
				)
				return { filesWritten: ['.github/workflows/dependabot-automerge.yml'] }
			}
			// The template owns the whole file but emits no `ignore:` block, so
			// regenerating deletes any repo-local ignore rule — silently, and with
			// nothing in `doctor` to report the loss afterwards, because from the
			// fixer's point of view the file then matches the standard exactly (#422).
			// Refuse rather than warn: an unattended `fix --yes` would walk past a
			// warning, and the rules are unrecoverable once written over.
			const ignored = await findDependabotIgnoreRules(targetDir)
			if (ignored) {
				throw new FixerAbort(
					'dependabot-ignore-rules',
					`refusing to overwrite ${ignored.file} — it has ${ignored.rules.length} \`ignore:\` rule(s) the canonical config does not reproduce: ${ignored.rules.join(', ')}`,
					`re-add the \`ignore:\` block after regenerating, or delete it from ${ignored.file} to accept the loss — then re-run \`fix dependabot\``
				)
			}
			return { filesWritten: await generateDependabotConfig(targetDir, ecosystem, containers) }
		},
	},
	{
		target: 'renovate',
		description: 'Scaffold renovate.json (weekly schedule; alternative to Dependabot)',
		appliesTo: ['Dependabot'],
		outputs: ['renovate.json'],
		riskLevel: 'safe-add',
		async run({ targetDir }) {
			await generateRenovateConfig(targetDir)
			return { filesWritten: ['renovate.json'] }
		},
	},
	{
		target: 'codeql',
		selfSafe: true,
		description: 'Scaffold .github/workflows/codeql.yml (security scanning)',
		appliesTo: ['CodeQL'],
		outputs: ['.github/workflows/codeql.yml'],
		canFixDrift: true,
		async run({ targetDir, root = targetDir }) {
			const { codeqlLanguages: moduleLanguages, label } = await moduleFor(targetDir)
			// Say so rather than reporting a successful fix that wrote nothing: the
			// generator correctly emits no workflow for an empty matrix (Perl, #289),
			// and a silent no-op reads as "done".
			if (moduleLanguages.length === 0) {
				console.error(chalk.yellow(`   skipped — CodeQL has no ${label} analyzer`))
				return { filesWritten: [] }
			}
			// A second manifest at the root is a second language to scan (#1142).
			const codeqlLanguages = await codeqlLanguagesFor(targetDir, moduleLanguages)
			// GitHub only runs workflows from the repo root; `.github/` in a package is
			// dead (#862). Paths stay relative to targetDir, like every other output.
			const existing = await findCodeQLWorkflow(root)
			if (existing) {
				// An existing workflow is the repo's own: add what it lacks to the matrix
				// and leave everything else, languages and steps, as written (#1142).
				const missing = missingCodeQLLanguages(existing.content, codeqlLanguages)
				if (missing.length === 0) return { filesWritten: [] }
				const updated = addCodeQLLanguages(existing.content, missing)
				if (updated === null) {
					console.error(
						chalk.yellow(
							`   skipped — ${path.relative(root, existing.file)} has no inline \`language: [...]\` matrix to extend; add ${missing.join(', ')} by hand`
						)
					)
					return { filesWritten: [] }
				}
				await fs.writeFile(existing.file, updated)
				return { filesWritten: [path.relative(targetDir, existing.file)] }
			}
			const written = await generateCodeQLWorkflow(root, codeqlLanguages)
			return { filesWritten: written.map((f) => path.relative(targetDir, path.join(root, f))) }
		},
	},
	{
		target: 'action-pins',
		description:
			"Re-pin the actions in every workflow to a commit SHA from repo-tooling's table, changing `uses:` lines only",
		appliesTo: [ACTION_PINS_CHECK],
		outputs: ['.github/workflows'],
		riskLevel: 'safe-merge',
		canFixDrift: true,
		async run({ targetDir, root = targetDir }) {
			const workflowsDir = path.join(root, '.github', 'workflows')
			if (!(await fs.pathExists(workflowsDir))) return { filesWritten: [] }
			const filesWritten: string[] = []
			for (const name of (await fs.readdir(workflowsDir)).sort()) {
				if (!/\.ya?ml$/.test(name)) continue
				const file = path.join(workflowsDir, name)
				const workflow = await fs.readFile(file, 'utf-8')
				const pinned = pinActions(workflow)
				if (pinned === workflow) continue
				await fs.writeFile(file, pinned)
				filesWritten.push(path.relative(targetDir, file))
			}
			const left = (await readActionPins(root))?.unpinned ?? []
			if (left.length === 0) return { filesWritten }
			const message = `no SHA on record for ${left.join(', ')}`
			const hint = "pin each to its tag's commit SHA by hand, with a `# vX.Y.Z` comment"
			// Nothing written is a refusal, so the run doesn't report a fix it didn't make.
			if (filesWritten.length === 0) throw new FixerAbort('action-pins-unknown', message, hint)
			console.error(chalk.yellow(`   ${message}: ${hint}`))
			return { filesWritten }
		},
	},
	{
		target: 'ci-permissions',
		description:
			'Add a top-level `permissions: contents: read` to a generated ci.yml, leaving its jobs as they are',
		appliesTo: [CI_PERMISSIONS_CHECK],
		outputs: ['.github/workflows/ci.yml'],
		riskLevel: 'safe-merge',
		canFixDrift: true,
		async run({ targetDir, root = targetDir }) {
			const file = path.join(root, '.github', 'workflows', 'ci.yml')
			const ci = (await fs.pathExists(file)) ? await fs.readFile(file, 'utf-8') : ''
			const jobs = jobsOnDefaultToken(ci)
			if (jobs.length === 0) return { filesWritten: [] }
			const usesToken = (yaml: string) => /\bGITHUB_TOKEN\b|\bgithub\.token\b/.test(yaml)
			const uncommented = (yaml: string) => yaml.replace(/^\s*#.*$/gm, '')
			// A workflow-level `env:` hands the token to every job without any of them
			// naming it, so which ones write with it can't be told (#1133).
			const env = /^env:.*(?:\r?\n(?:[ \t#].*)?)*/m.exec(ci)?.[0] ?? ''
			if (usesToken(uncommented(env))) {
				throw new FixerAbort(
					'ci-permissions-writer',
					'refusing to make ci.yml read-only — its workflow-level `env:` passes the token to every job',
					'move the token into the jobs that use it, give each job that writes its own `permissions:`, then re-run'
				)
			}
			// A read-only token would break a job that writes with the inherited one.
			const writers = jobs.filter(([, body]) => {
				const code = uncommented(body)
				return releases(code) || GIT_PUSH.test(code) || usesToken(code)
			})
			if (writers.length > 0) {
				throw new FixerAbort(
					'ci-permissions-writer',
					`refusing to make ci.yml read-only — ${writers.map(([id]) => `\`${id}\``).join(', ')} may write with the inherited token`,
					'give each job that writes its own `permissions:`, then re-run'
				)
			}
			await fs.writeFile(file, ci.replace(/^jobs:/m, 'permissions:\n  contents: read\n\njobs:'))
			return { filesWritten: [path.relative(targetDir, file)] }
		},
	},
	{
		target: 'github-settings',
		description:
			'Apply branch protection + auto-merge + workflow permissions + Dependabot security updates + private vulnerability reporting + code-scanning ruleset on GitHub via gh api (mutates the remote repo, not files)',
		appliesTo: [
			'Branch protection',
			'Merge settings',
			'Workflow permissions',
			'Code-scanning gate',
			'Security updates',
		],
		outputs: ['GitHub repo settings (remote, via gh api)'],
		// safe-add is load-bearing: it exempts this fixer from the `--diff` shadow-run
		// (previewFixer copies to tmp and *executes* run(), which would fire real
		// `gh api` PUTs during a mere preview). explicitOnly because it applies
		// `rules.github`, which can *weaken* settings (alerts off, fewer required
		// checks): a bare `fix --yes` must never rewrite a repo's protection (#866).
		riskLevel: 'safe-add',
		explicitOnly: true,
		canFixDrift: true,
		async run({ targetDir, lock }) {
			return {
				filesWritten: await applyGithubSettings(
					targetDir,
					undefined,
					lock?.rules?.github,
					lock?.record.config.changesets
				),
			}
		},
	},
	{
		target: 'release-environment',
		description:
			'Create the `release` environment (authenticated user as required reviewer) and wire `environment: release` into the publishing job — the gate between merging and publishing',
		appliesTo: [RELEASE_GATE_CHECK, RELEASE_ENV_CHECK],
		outputs: [
			'GitHub `release` environment (remote, via gh api)',
			'.github/workflows/<the publishing workflow>',
		],
		// safe-add for the same shadow-run reason as github-settings, and
		// explicitOnly because arming the gate changes what a merge *does*: the
		// next release run sits `waiting` for an approval instead of publishing.
		// That is the point, but it must be a chosen rollout per repo, not a side
		// effect of a bare `fix`.
		riskLevel: 'safe-add',
		explicitOnly: true,
		canFixDrift: true,
		async run({ targetDir, lock }) {
			return {
				filesWritten: await applyReleaseEnvironment(targetDir, undefined, lock?.rules?.github),
			}
		},
	},
	{
		target: 'milestones',
		description:
			'Close 100%-complete open milestones on GitHub via gh api, then open a rolling "next" one if none is left (mutates the remote repo, not files). Never deletes one, and refuses to close any when a workflow, locally or on the default branch, runs on milestone close',
		appliesTo: ['Milestones'],
		outputs: ['GitHub milestones (remote, via gh api)'],
		// safe-add for the same reason github-settings is: it exempts this fixer
		// from the `--diff` shadow-run, which executes run() for a mere preview.
		// explicitOnly because closing a milestone fires release.yml (#833), so a
		// bulk `fix --yes` must never do it.
		riskLevel: 'safe-add',
		explicitOnly: true,
		canFixDrift: true,
		async run({ targetDir, root = targetDir }) {
			// From the root, so the "does a workflow run on milestone close" guard reads
			// the repo's real workflows, not a package dir with none (#862).
			return { filesWritten: await closeCompletedMilestones(root) }
		},
	},
	{
		target: 'codeowners',
		selfSafe: true,
		description: 'Scaffold .github/CODEOWNERS with commented examples',
		appliesTo: ['CODEOWNERS'],
		outputs: ['.github/CODEOWNERS'],
		riskLevel: 'safe-add',
		canFixDrift: false,
		async run({ targetDir }) {
			const written = await generateCodeowners(targetDir)
			return { filesWritten: [written] }
		},
	},
	{
		target: 'community-health',
		selfSafe: true,
		description: 'Scaffold CONTRIBUTING.md, SECURITY.md, PR + issue templates',
		appliesTo: ['Community health'],
		outputs: [
			'CONTRIBUTING.md',
			'SECURITY.md',
			'.github/PULL_REQUEST_TEMPLATE.md',
			'.github/ISSUE_TEMPLATE/bug_report.md',
			'.github/ISSUE_TEMPLATE/feature_request.md',
		],
		riskLevel: 'safe-add',
		canFixDrift: false,
		async run({ targetDir }) {
			const filesWritten = await generateCommunityHealth(targetDir)
			return { filesWritten }
		},
	},
	{
		target: 'ai',
		description:
			'Install all AI agent files at once (AGENTS.md, CLAUDE.md, Cursor, Copilot, Claude skill, MCP example)',
		appliesTo: ['AI setup', 'Claude worktree settings'],
		outputs: [
			'AGENTS.md',
			'CLAUDE.md',
			'.cursor/rules/repo-tooling.mdc',
			'.github/copilot-instructions.md',
			'.claude/skills/repo-tooling/SKILL.md',
			'.mcp.json.example',
			// Only written for a repo with a package.json — nothing to symlink otherwise.
			'.claude/settings.json',
			// Only written when the repo ships its own skills/<name>/SKILL.md.
			'README.md',
		],
		// Every output is a delimited-block upsert or a `.example` file — existing
		// user content is never clobbered.
		riskLevel: 'safe-merge',
		canFixDrift: true,
		async run({ targetDir }) {
			const filesWritten = await installAiSetup(targetDir)
			return { filesWritten }
		},
	},
	{
		target: 'claude-skill',
		description: 'Install the repo-tooling Claude Code skill into .claude/skills/',
		appliesTo: ['Claude skill'],
		outputs: ['.claude/skills/repo-tooling/SKILL.md'],
		riskLevel: 'safe-add',
		canFixDrift: true,
		async run({ targetDir }) {
			const result = await copyPreset('claude-skill', targetDir)
			return { filesWritten: [result.target] }
		},
	},
	{
		target: 'cursor-rules',
		description: 'Install the repo-tooling rules for Cursor (.cursor/rules/repo-tooling.mdc)',
		appliesTo: ['Cursor rules'],
		outputs: ['.cursor/rules/repo-tooling.mdc'],
		riskLevel: 'safe-add',
		canFixDrift: true,
		async run({ targetDir }) {
			const written = await installAgentRules(targetDir, 'cursor')
			return { filesWritten: [written] }
		},
	},
	{
		target: 'copilot-instructions',
		description:
			'Install the repo-tooling rules for GitHub Copilot (.github/copilot-instructions.md)',
		appliesTo: ['Copilot instructions'],
		outputs: ['.github/copilot-instructions.md'],
		// Upserts a delimited block — never clobbers the consumer's own instructions.
		riskLevel: 'safe-merge',
		canFixDrift: true,
		async run({ targetDir }) {
			const written = await installAgentRules(targetDir, 'copilot')
			return { filesWritten: [written] }
		},
	},
	{
		target: 'agents-md',
		description: 'Install the repo-tooling rules into AGENTS.md (universal agent instructions)',
		appliesTo: ['AGENTS.md rules'],
		outputs: ['AGENTS.md'],
		// Upserts a delimited block — never clobbers existing AGENTS.md content.
		riskLevel: 'safe-merge',
		canFixDrift: true,
		async run({ targetDir }) {
			const written = await installAgentRules(targetDir, 'agents-md')
			return { filesWritten: [written] }
		},
	},
]
