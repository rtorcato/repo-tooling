import path from 'node:path'
import { checkWorkflowEntries, scanWorkflows } from '../../base/workflows.js'
import chalk from 'chalk'
import fs from 'fs-extra'
import {
	hasBin,
	hasCommitlint,
	nodeFloorOf,
	renderJsCiWorkflow,
	renderReleaseWorkflow,
	scriptsOf,
} from '../../languages/js/ci.js'
import { inferCiConfig, staleRecordFields } from '../../languages/js/fixers.js'
import {
	checkNpmTrustedPublishers,
	checkPublishJob,
	findNpmPublishJob,
	NPM_OIDC_CHECK,
} from '../../languages/js/npm-trust.js'
import { GO_GIT_HOOKS, runGoChecks } from '../../languages/go/checks.js'
import { readGoModule, renderGoWorkflow } from '../../languages/go/ci.js'
import { runKotlinChecks } from '../../languages/kotlin/checks.js'
import { renderKotlinWorkflow } from '../../languages/kotlin/ci.js'
import { RUST_GIT_HOOKS, runRustChecks } from '../../languages/rust/checks.js'
import { renderRustWorkflow } from '../../languages/rust/ci.js'
import { PERL_GIT_HOOKS, runPerlChecks } from '../../languages/perl/checks.js'
import { readPerlProject, renderPerlWorkflow } from '../../languages/perl/ci.js'
import {
	PYTHON_GIT_HOOKS,
	checkNestedPython,
	runPythonChecks,
} from '../../languages/python/checks.js'
import { readPyproject, renderPythonWorkflow } from '../../languages/python/ci.js'
import { resolveLanguageModule } from '../../languages/registry.js'
import { SWIFT_GIT_HOOKS, runSwiftChecks } from '../../languages/swift/checks.js'
import { readSwiftPackage, renderSwiftWorkflow } from '../../languages/swift/ci.js'
import { type DetectedLanguage, detectAuditLanguage, isFreshDir } from '../utils/detect-language.js'
import {
	checkGitHubSettings,
	departuresFromStandard,
	GITHUB_SETTINGS_CHECKS,
	type GhExec,
	gitRoot,
	opensReleasePr,
	realGhExec,
	isPrivatePackage,
	releaseConfigFile,
	readGithubSnapshot,
	releasePlugins,
} from '../../base/github-settings.js'
import { detectPackageManager } from '../../base/package-manager.js'
import { setWriteRoot } from '../../base/safe-fs.js'
import { checkRepositorySecrets, SECRETS_CHECK } from '../../base/secrets.js'
import { checkMilestones, MILESTONES_CHECK } from '../../base/milestones.js'
import { checkRepoMetadata, REPO_METADATA_CHECK } from '../../base/repo-metadata.js'
import { checkGitIdentity, checkGitIdentityHistory } from '../../base/git-identity.js'
import { checkCopiedAssets } from '../utils/copied-assets.js'
import {
	type Lockfile,
	LOCKFILE_VERSION,
	jsonParseError,
	lockfilePath,
	writeGithubRules,
} from '../utils/lockfile.js'
import { readEffectiveLockfile } from '../utils/extends.js'
import { compareRulesWithReference, type RulesComparison } from '../utils/reference-rules.js'
import { declinedInLock, getFixTargetForCheck } from './fix-targets.js'
import { fixersForLanguage } from './fixers-by-language.js'
import { PRESET_NAMES } from './setup-presets.js'
import type { ProjectConfig } from './setup.js'
import {
	type BadgeAudience,
	checkAiSetup,
	checkCodeowners,
	checkActionPins,
	checkCiPermissions,
	checkCodeQL,
	checkCommunityHealth,
	checkDependabot,
	checkDocsCheck,
	checkEditorConfig,
	checkFile,
	checkGitHooks,
	checkGitHubActions,
	checkGitLabCI,
	checkNestedLanguages,
	checkPrePushHook,
	checkReadmeBadges,
	checkRecommendedMcp,
	checkReusableWorkflowPins,
	COMMITLINT_FILE_CHECK,
	type GitHooksProfile,
} from '../../base/checks.js'
import { codeqlLanguagesFor } from '../../base/codeql.js'
import type { CheckResult, CheckStatus } from '../../base/types.js'
import {
	allDeps,
	checkAreTheTypesWrong,
	checkBiome,
	checkChangesets,
	checkClaudeWorktreeSettings,
	checkConfigSchemaVersions,
	checkEnginesNode,
	checkExportsBuildable,
	checkGitDependencies,
	checkKnip,
	checkLintStaged,
	checkNodeTestMatrix,
	checkNodeVersionConsistency,
	checkNodeVersionPin,
	checkPackageJson,
	checkPackageManager,
	checkPeerVersions,
	checkPublint,
	checkReleaseTool,
	checkSemanticRelease,
	checkSizeLimit,
	checkTailwind,
	checkBuildApprovals,
	checkBunBuildApprovals,
	checkBunPublishSpecs,
	checkBunSettings,
	checkPnpmWorkspace,
	checkTreeshakeSetup,
	checkTurborepo,
	checkTypedoc,
	checkVerifyScript,
	checkVscodeExtensions,
	evaluateNodeVersion,
	FILE_CHECKS,
	jsBadgeAudience,
	jsGitHooksProfile,
	type Pkg,
	readPackageJson,
} from '../../languages/js/checks.js'

export type { CheckResult, CheckStatus }
export { evaluateNodeVersion }

export interface DoctorOptions {
	directory?: string
	json?: boolean
	/** `--rules-from <owner/repo>`: report how this repo's rules differ from that repo's (#563). */
	rulesFrom?: string
	/** `--offline`: skip every check that reads live GitHub state via `gh` (#755). */
	offline?: boolean
	/** `--snapshot`: write the live GitHub settings into `rules.github` instead of auditing (#863). */
	snapshot?: boolean
	/** `--strict`: exit non-zero when any check was skipped (#1005). */
	strict?: boolean
}

export interface RunDoctorOptions {
	offline?: boolean
}

/**
 * A check that reads live GitHub state through `gh` (#755). Declared with
 * `remote: true` so `--offline` skips it: a CI gate must not turn on the repo's
 * milestone or settings state, nor on which account runs it. Every check that
 * spawns `gh` goes through this — a test runs doctor offline with `gh` stubbed
 * and fails if anything still calls it.
 */
interface RemoteCheck {
	remote: true
	/** The check names it reports, so an offline run can still list them. */
	names: readonly string[]
	run: (dir: string, lock: Lockfile | null) => Promise<CheckResult | CheckResult[]>
}

const REMOTE_CHECKS = {
	// GitHub repo-settings drift (branch protection, merge settings, workflow
	// permissions). Read-only; self-skips as `ok` outside a live GitHub repo.
	githubSettings: {
		remote: true,
		names: GITHUB_SETTINGS_CHECKS,
		// rules.github (#817): the settings the repo declares, else the standard.
		run: (dir, lock) =>
			checkGitHubSettings(dir, undefined, lock?.rules?.github, lock?.record.config.changesets),
	},
	secrets: { remote: true, names: [SECRETS_CHECK], run: (dir) => checkRepositorySecrets(dir) },
	// Milestone hygiene (#397) — same seam, same self-skip.
	milestones: { remote: true, names: [MILESTONES_CHECK], run: (dir) => checkMilestones(dir) },
	// Description + topics (#1057): read-only, self-skips without gh or a GitHub remote.
	repoMetadata: {
		remote: true,
		names: [REPO_METADATA_CHECK],
		run: (dir) => checkRepoMetadata(dir),
	},
} satisfies Record<string, RemoteCheck>

async function runRemote(
	spec: RemoteCheck,
	dir: string,
	lock: Lockfile | null,
	offline: boolean | undefined
): Promise<CheckResult[]> {
	if (offline) {
		return spec.names.map((check) => ({
			check,
			status: 'skipped',
			detail: 'offline — reads live GitHub state via gh',
		}))
	}
	return [await spec.run(dir, lock)].flat()
}

const PACKAGE = '@rtorcato/repo-tooling'

// Detects the broken-release-on-protected-main footgun: a workflow that runs
// semantic-release but only hands it GITHUB_TOKEN, which can't push the version
// commit + tag past branch protection. The fix is an admin PAT (RELEASE_TOKEN)
// with a GITHUB_TOKEN fallback. A release config without `@semantic-release/git`
// pushes no commit, only a tag and a GitHub Release, so GITHUB_TOKEN is enough
// there and the PAT would be surplus power (#870). Resolving the config means
// importing it, which runs the repo's code, so `--offline` never does: the
// published action runs it on `pull_request_target` with the base repo's token.
async function checkReleaseToken(target: string, offline?: boolean): Promise<CheckResult> {
	// `-d packages/x` keeps its workflows at the repo root (#814).
	const workflowsDir = path.join((await gitRoot(target)) ?? target, '.github', 'workflows')
	if (!(await fs.pathExists(workflowsDir))) {
		return { check: 'Release token', status: 'optional-missing', detail: 'no .github/workflows/' }
	}
	try {
		const { files, hidden } = await scanWorkflows(workflowsDir)
		for (const f of files) {
			const content = await fs.readFile(path.join(workflowsDir, f), 'utf-8')
			// A comment runs nothing: this repo's docs.yml only *mentions*
			// semantic-release, and sorts ahead of release.yml (#753).
			const live = content
				.split('\n')
				.filter((l) => !l.trimStart().startsWith('#'))
				.join('\n')
			// Changesets (#1006): the action opens the Version Packages PR with
			// the token it is given, and a PR a GITHUB_TOKEN opens runs no CI, so
			// it sits blocked on the required check.
			if (/changesets\/action/.test(live)) {
				// Whether the secrets are set is the Repository secrets check's
				// job: it needs gh, and this one reads only the files (#1030).
				const app = /create-github-app-token/.test(live)
				if (app || /RELEASE_TOKEN/.test(live)) {
					return {
						check: 'Release token',
						status: 'ok',
						detail:
							app && /RELEASE_TOKEN/.test(live)
								? `${f} opens Version Packages PRs with a GitHub App token, falling back to RELEASE_TOKEN then GITHUB_TOKEN (the Repository secrets check says which is set)`
								: app
									? `${f} opens Version Packages PRs with a GitHub App token`
									: `${f} opens Version Packages PRs with RELEASE_TOKEN (GITHUB_TOKEN fallback; the Repository secrets check says whether it is set)`,
					}
				}
				return {
					check: 'Release token',
					status: 'drift',
					detail: `${f} opens Version Packages PRs with bare GITHUB_TOKEN, so they run no CI`,
					hint: "Version Packages PRs won't run CI: they wait on 'Approve and run workflows'. Mint a token with actions/create-github-app-token from RELEASE_APP_ID and RELEASE_APP_PRIVATE_KEY, and pass the changesets/action `github-token:` and checkout `token:` `${{ steps.app-token.outputs.token || secrets.RELEASE_TOKEN || secrets.GITHUB_TOKEN }}`",
				}
			}
			if (!/semantic-release/.test(live)) continue
			if (/RELEASE_TOKEN/.test(content)) {
				return {
					check: 'Release token',
					status: 'ok',
					detail: `${f} uses RELEASE_TOKEN (with GITHUB_TOKEN fallback)`,
				}
			}
			if (offline && (await releaseConfigFile(target))) {
				return {
					check: 'Release token',
					status: 'skipped',
					detail: `${f} uses GITHUB_TOKEN; offline — whether the release pushes a commit needs the release config imported, which runs the repo's code`,
					hint: 'Run `doctor` without --offline to resolve the release config',
				}
			}
			// Unresolvable config (none, or it throws) keeps the drift: a wrong
			// warning costs a look, a missed one costs a broken release.
			const plugins = await releasePlugins(target)
			if (plugins && !plugins.includes('@semantic-release/git')) {
				return {
					check: 'Release token',
					status: 'ok',
					detail: `${f} uses GITHUB_TOKEN, and the release config has no @semantic-release/git, so the release pushes no commit to the branch`,
				}
			}
			return {
				check: 'Release token',
				status: 'drift',
				detail: `${f} runs semantic-release with bare GITHUB_TOKEN`,
				hint: 'GITHUB_TOKEN cannot push to a protected main. Set the checkout `token:` and the semantic-release `GITHUB_TOKEN` env to `${{ secrets.RELEASE_TOKEN || secrets.GITHUB_TOKEN }}` and add a RELEASE_TOKEN admin PAT secret',
			}
		}
		return {
			check: 'Release token',
			status: 'optional-missing',
			detail: hidden ? 'unable to read .github/workflows/' : 'no semantic-release workflow found',
		}
	} catch {
		return {
			check: 'Release token',
			status: 'optional-missing',
			detail: 'unable to read .github/workflows/',
		}
	}
}

// OIDC trusted publishing (#201, #687): the publishing job must not use an
// NPM_TOKEN secret, must carry `id-token: write`, and must run npm ≥ 11.5.1.
// Only relevant for public packages that actually publish to npm.
async function checkNpmOidcPublish(dir: string, pkg: Pkg | null): Promise<CheckResult> {
	const check = NPM_OIDC_CHECK
	// A private workspace root still publishes when a workspace package is public (#811).
	if (!pkg || (pkg.private === true && (await isPrivatePackage(dir)))) {
		return { check, status: 'optional-missing', detail: 'private package — no npm publish' }
	}
	try {
		const job = await findNpmPublishJob(dir)
		if (!job) return { check, status: 'optional-missing', detail: 'no workflow publishes to npm' }
		return checkPublishJob(job)
	} catch {
		return { check, status: 'optional-missing', detail: 'unable to read .github/workflows/' }
	}
}

/**
 * The fix target for a check, but only when `fix` registers it for this language.
 * The shared map falls back to JS-named targets, so without the filter a Python
 * or no-marker repo was told to run `fix lockfile` and got "Unknown fix target" (#827).
 */
function registeredFixTarget(check: string, language: string): string | null {
	const target = getFixTargetForCheck(check, language)
	return target && fixersForLanguage(language).some((f) => f.target === target) ? target : null
}

function checkLockfile(
	lock: Lockfile | null,
	language: string,
	stale: Partial<ProjectConfig> = {},
	unreadable: string | null = null,
	jsonError: string | null = null
): CheckResult {
	const target = registeredFixTarget('lockfile', language)
	const run = (why: string) =>
		target ? { hint: `Run \`npx @rtorcato/repo-tooling fix ${target}\` to ${why}` } : {}
	// `fix lockfile` refuses this file (#987): it can't read the rules to keep them.
	if (!lock && unreadable && jsonError) {
		return {
			check: 'lockfile',
			status: 'drift',
			detail: `${path.basename(unreadable)} isn't valid JSON (${jsonError}), so its \`rules\` are ignored`,
			hint: 'Fix the JSON by hand. `fix lockfile` will not rewrite a file it cannot read, since that would drop its rules',
		}
	}
	// Before the missing case: a file holding only `rules` would otherwise read as
	// "no lockfile", and every rule in it would be silently ignored (#959).
	if (!lock && unreadable) {
		return {
			check: 'lockfile',
			status: 'drift',
			detail: `${path.basename(unreadable)} is not a lockfile doctor can read (it needs \`version\` and \`record.config\`), so its \`rules\` are ignored`,
			...run('write the record around the rules it holds'),
		}
	}
	if (!lock) {
		return {
			check: 'lockfile',
			status: 'optional-missing',
			detail: 'no .repo-tooling.json — doctor cannot tell intentional opt-outs from drift',
			...run('record current choices'),
		}
	}
	if (lock.version > LOCKFILE_VERSION) {
		return {
			check: 'lockfile',
			status: 'drift',
			detail: `.repo-tooling.json version ${lock.version} is newer than this CLI supports (v${LOCKFILE_VERSION})`,
			hint: 'Upgrade @rtorcato/repo-tooling to a release that supports this lockfile version',
		}
	}
	// The record steers later `setup` runs, so a value the repo contradicts would
	// re-scaffold the wrong release tool or bundler (#818).
	const recorded = lock.record.config as unknown as Record<string, unknown>
	const wrong = Object.entries(stale).map(
		([key, value]) => `${key}: ${JSON.stringify(recorded[key])} (repo: ${JSON.stringify(value)})`
	)
	if (wrong.length > 0) {
		return {
			check: 'lockfile',
			status: 'drift',
			detail: `.repo-tooling.json records what the repo no longer uses — ${wrong.join(', ')}`,
			...run('re-detect them'),
		}
	}
	// Not drift: nothing is wrong, a newer capability (e.g. v3 asset-drift
	// tracking) is just dormant until the file is rewritten (#531).
	if (lock.version < LOCKFILE_VERSION) {
		return {
			check: 'lockfile',
			status: 'optional-missing',
			detail: `.repo-tooling.json is v${lock.version}; this CLI writes v${LOCKFILE_VERSION} — newer doctor capabilities stay dormant until it's migrated`,
			...run('migrate it in place'),
		}
	}
	return {
		check: 'lockfile',
		status: 'ok',
		// The stamp only ever describes the tool-written `record` subtree — the
		// human-written `rules` half is deliberately unstamped (#559).
		detail: `.repo-tooling.json v${lock.version} (record written by ${lock.record.writtenBy})`,
	}
}

// Checks whose absence `securityAutomation: true` turns from an optional gap
// into drift (#692): the lock says the repo chose them, so silence is a lie.
const REQUIRED_BY_SECURITY_AUTOMATION = new Set(['Dependabot', 'Security updates'])

// Lockfile-driven demotion: if the lock records an intentional opt-out for a
// check that's currently optional-missing, demote it to ok with a clear detail.
// The converse holds for a recorded opt-in (#692): promote it to drift.
function demoteDeclined(results: CheckResult[], lock: Lockfile | null): CheckResult[] {
	if (!lock) return results
	return results.map((r) => {
		if (r.status !== 'optional-missing') return r
		if (
			lock.record.config.securityAutomation === true &&
			REQUIRED_BY_SECURITY_AUTOMATION.has(r.check)
		) {
			return {
				...r,
				status: 'drift',
				detail: `${r.detail}, but .repo-tooling.json records securityAutomation: true`,
			}
		}
		if (!declinedInLock(lock, r.check)) return r
		return {
			check: r.check,
			status: 'ok',
			detail: 'intentionally declined (.repo-tooling.json)',
		}
	})
}

// Declared exceptions (#558): a failing check the lock names is reported as
// `declared` with its reason — shown, never hidden, but no longer failing the
// run. An exception naming a check this run doesn't know is itself drift:
// otherwise a typo silently does nothing and a check rename silently
// un-suppresses a finding, and both are invisible.
function applyExceptions(results: CheckResult[], lock: Lockfile | null): CheckResult[] {
	const exceptions = lock?.rules?.exceptions
	if (!exceptions) return results
	const known = new Set(results.map((r) => r.check))
	const overlaid: CheckResult[] = results.map((r) => {
		const reason = exceptions[r.check]
		// A skipped check never ran, so there is no deviation to declare (#853).
		if (!reason || r.status === 'ok' || r.status === 'skipped') return r
		// Hint deliberately dropped: the deviation is declared, so "how to fix it"
		// is exactly the noise the exception exists to retire.
		return {
			check: r.check,
			status: 'declared',
			detail: `${r.detail} — declared exception: ${reason}`,
		}
	})
	for (const name of Object.keys(exceptions)) {
		if (known.has(name)) continue
		overlaid.push({
			check: 'Declared exceptions',
			status: 'drift',
			detail: `.repo-tooling.json declares an exception for "${name}", which is not a check this run knows`,
			hint: 'A typo, or a check that was renamed or removed — fix or delete the entry in `exceptions`',
		})
	}
	return overlaid
}

/**
 * The per-language inputs the base suite needs. Git hooks, commit linting and
 * README badges are repo concerns whose *evidence* is language-shaped (#309), so
 * the module hands the shape in rather than forking the check.
 */
interface BaseCheckOptions {
	/** Null for a language whose hook convention isn't encoded yet. */
	hooks: GitHooksProfile | null
	badges: { audience: BadgeAudience; fixTarget: string | null; name?: string }
	/**
	 * The ci.yml this module's generator would render right now, so the CI check
	 * can spot a workflow that has drifted from it (#349). Null for a language
	 * with no CI generator — nothing to compare against.
	 */
	presetWorkflow: string | null
	/** The release.yml the generator would render (#753); absent when nothing is released. */
	presetRelease?: string | null
	/** The root's detected language, so the monorepo notice can name what it skips (#317). */
	language: DetectedLanguage
	/** The module's `codeqlLanguages`; empty means CodeQL can't analyse it (#289). */
	codeqlLanguages: readonly string[]
	/** Skip the `remote: true` checks (#755). */
	offline?: boolean
	/** Recorded config the repo on disk contradicts (#818); JS only. */
	staleRecord?: Partial<ProjectConfig>
}

// The language-agnostic checks (src/base): repo hygiene, git hooks, CI,
// security, and GitHub repo-settings that apply to any repo regardless of
// language. Declared once and run for every project — a language module layers
// its own checks on top rather than re-listing these.
async function runBaseChecks(
	dir: string,
	lock: Lockfile | null,
	opts: BaseCheckOptions
): Promise<CheckResult[]> {
	const results: CheckResult[] = []
	// Git state and workflows live at the repo root, not in a `-d packages/x` dir (#814).
	const root = (await gitRoot(dir)) ?? dir
	const unreadable = lock ? null : await lockfilePath(dir)
	results.push(
		checkLockfile(
			lock,
			opts.language,
			opts.staleRecord,
			unreadable,
			unreadable && (await jsonParseError(unreadable))
		)
	)
	// Any language can have copied presets (swiftlint, ruff, perlcriticrc), so
	// this rides with the base suite rather than a module's (#428).
	results.push(await checkCopiedAssets(dir))
	results.push(await checkNestedLanguages(dir, opts.language))
	// A Python package inside a JS (or other) repo is audited here, not skipped (#1089).
	results.push(...(await checkNestedPython(dir, opts.language)))
	results.push(await checkGitIdentity(root))
	// The retrospective half (#557): commits already made with a bad identity.
	results.push(await checkGitIdentityHistory(root))
	results.push(await checkEditorConfig(dir))
	results.push(await checkFile(dir, COMMITLINT_FILE_CHECK))
	if (opts.hooks) {
		results.push(await checkGitHooks(dir, opts.hooks))
		results.push(await checkPrePushHook(dir, opts.hooks))
	}
	const workflowEntries = await checkWorkflowEntries(root)
	if (workflowEntries) results.push(workflowEntries)
	results.push(await checkGitHubActions(root, opts.presetWorkflow, opts.presetRelease ?? null))
	results.push(await checkCiPermissions(root))
	results.push(await checkDependabot(dir))
	// A second manifest at the root adds its language to what CodeQL must scan (#1142).
	results.push(await checkCodeQL(root, await codeqlLanguagesFor(dir, opts.codeqlLanguages)))
	// #1038: a reusable-workflow caller pins a SHA, never a branch or tag.
	results.push(await checkReusableWorkflowPins(root))
	// #1060: a PR gate for docs drift; optional while repos adopt it.
	results.push(await checkDocsCheck(root))
	for (const spec of Object.values(REMOTE_CHECKS)) {
		results.push(...(await runRemote(spec, root, lock, opts.offline)))
	}
	results.push(await checkGitLabCI(dir))
	results.push(await checkCodeowners(dir))
	results.push(await checkCommunityHealth(dir))
	results.push(await checkAiSetup(dir))
	// #534: advisory. Absent `mcp.recommended` means the repo has nothing to say
	// about MCP, which is not a finding.
	if (lock?.rules?.mcp?.recommended?.length) {
		results.push(await checkRecommendedMcp(dir, lock.rules.mcp.recommended))
	}
	results.push(
		await checkReadmeBadges(dir, opts.badges.audience, opts.badges.fixTarget, opts.badges.name)
	)
	return results
}

export async function runDoctor(dir: string, opts: RunDoctorOptions = {}): Promise<CheckResult[]> {
	const targetDir = path.resolve(dir)
	// `extends` (#947): every check reads the base merged under the repo's rules.
	const { lock, report } = await readEffectiveLockfile(targetDir, opts)
	const results = await runChecks(targetDir, lock, opts.offline)
	if (!report) return results
	const { status, detail } = report
	return [
		{
			check: 'Extends',
			status,
			detail: `.repo-tooling.json extends ${detail}`,
			...(status === 'drift' && {
				hint: "Fix the `extends` value or the base file; until then only this repo's own rules apply",
			}),
		},
		...results,
	]
}

async function runChecks(
	targetDir: string,
	lock: Lockfile | null,
	offline: boolean | undefined
): Promise<CheckResult[]> {
	// Per-module dispatch (#285): the base checks (repo hygiene, CI, security,
	// GitHub settings) apply to any repo and run for every language. A supported
	// module layers its own checks on top. 'unknown' (no marker) gets the base
	// suite only — JS checks against a C++ or Go repo are all noise (#632).
	const language = await detectAuditLanguage(targetDir)
	const languageModule = resolveLanguageModule(language)
	// Also the on-ramp for a new language: it is added to the registry with
	// `supported: false` first, and until its module lands its repos get the
	// full base suite rather than the wholesale skip this replaced.
	if (!languageModule?.supported) {
		const results: CheckResult[] = [
			{
				check: 'language',
				status: 'ok',
				detail: languageModule
					? `detected ${languageModule.label} — running language-agnostic checks; ${languageModule.label}-specific checks land with its module`
					: 'no language marker (package.json, Package.swift, pyproject.toml, cpanfile, go.mod, settings.gradle.kts, Cargo.toml, …) — running language-agnostic checks only',
			},
			// hooks: null — guessing a hook convention would nag every repo with a
			// fix target that doesn't exist.
			...(await runBaseChecks(targetDir, lock, {
				hooks: null,
				badges: { audience: 'public', fixTarget: null },
				presetWorkflow: null,
				language,
				offline,
				codeqlLanguages: languageModule?.codeqlLanguages ?? [],
			})),
		]
		return applyExceptions(demoteDeclined(results, lock), lock)
	}

	// Swift suite (#286): base checks plus the module's own. Swift repos have no
	// package.json, so nothing JS-shaped runs.
	if (languageModule.id === 'swift') {
		const results: CheckResult[] = [
			{
				check: 'language',
				status: 'ok',
				detail: 'detected Swift (Package.swift)',
			},
			...(await runBaseChecks(targetDir, lock, {
				hooks: SWIFT_GIT_HOOKS,
				// A SwiftPM package is distributed as public source over git tags, so
				// badges always apply. No fixer: `fix badges` derives the block from
				// package.json name/repository, which a Swift repo hasn't got.
				badges: { audience: 'public', fixTarget: null },
				presetWorkflow: renderSwiftWorkflow(await readSwiftPackage(targetDir)),
				language,
				offline,
				codeqlLanguages: languageModule.codeqlLanguages,
			})),
			...(await runSwiftChecks(targetDir)),
			await checkActionPins((await gitRoot(targetDir)) ?? targetDir),
		]
		return applyExceptions(demoteDeclined(results, lock), lock)
	}

	// Python suite (#290): same shape as Swift — base checks plus the module's
	// own, and nothing JS-shaped, because a Python repo has no package.json.
	if (languageModule.id === 'python') {
		const results: CheckResult[] = [
			{
				check: 'language',
				status: 'ok',
				detail: 'detected Python (pyproject.toml / setup.py)',
			},
			...(await runBaseChecks(targetDir, lock, {
				hooks: PYTHON_GIT_HOOKS,
				// A Python package on PyPI is public by default, so badges apply. No
				// fixer: `fix badges` derives the block from package.json name and
				// repository, which a Python repo hasn't got.
				badges: { audience: 'public', fixTarget: null },
				presetWorkflow: renderPythonWorkflow(await readPyproject(targetDir)),
				language,
				offline,
				codeqlLanguages: languageModule.codeqlLanguages,
			})),
			...(await runPythonChecks(targetDir, { ciRoot: (await gitRoot(targetDir)) ?? targetDir })),
		]
		return applyExceptions(demoteDeclined(results, lock), lock)
	}

	// Perl suite (#289): same shape as Swift and Python — base checks plus the
	// module's own, and nothing JS-shaped, because a distribution has no
	// package.json. CodeQL self-reports as not applicable: it ships no Perl
	// analyzer, which `codeqlLanguages: []` in the registry encodes.
	if (languageModule.id === 'perl') {
		const results: CheckResult[] = [
			{
				check: 'language',
				status: 'ok',
				detail: 'detected Perl (cpanfile / Makefile.PL / dist.ini)',
			},
			...(await runBaseChecks(targetDir, lock, {
				hooks: PERL_GIT_HOOKS,
				// A distribution released to CPAN is public by definition, so badges
				// apply. No fixer: `fix badges` derives the block from package.json
				// name and repository, which a Perl repo hasn't got.
				badges: { audience: 'public', fixTarget: null },
				presetWorkflow: renderPerlWorkflow(await readPerlProject(targetDir)),
				language,
				offline,
				codeqlLanguages: languageModule.codeqlLanguages,
			})),
			...(await runPerlChecks(targetDir)),
		]
		return applyExceptions(demoteDeclined(results, lock), lock)
	}

	// Go suite (#1093): same shape as the others — base checks plus the module's
	// own, nothing JS-shaped. Dependabot (`gomod`) and CodeQL (`go`) come from
	// the base suite through the registry entry.
	if (languageModule.id === 'go') {
		const results: CheckResult[] = [
			{
				check: 'language',
				status: 'ok',
				detail: 'detected Go (go.mod)',
			},
			...(await runBaseChecks(targetDir, lock, {
				hooks: GO_GIT_HOOKS,
				// A Go module is public source fetched through the module proxy, so
				// badges apply. No fixer: `fix badges` derives the block from
				// package.json name and repository, which a Go repo hasn't got.
				badges: { audience: 'public', fixTarget: null },
				presetWorkflow: renderGoWorkflow(await readGoModule(targetDir)),
				language,
				offline,
				codeqlLanguages: languageModule.codeqlLanguages,
			})),
			...(await runGoChecks(targetDir)),
		]
		return applyExceptions(demoteDeclined(results, lock), lock)
	}

	// Kotlin suite (#1090): base checks plus the module's own. No hooks profile:
	// the module ships no git hooks, so there is no fix target to nag about.
	if (languageModule.id === 'kotlin') {
		const results: CheckResult[] = [
			{
				check: 'language',
				status: 'ok',
				detail: 'detected Kotlin/Android (settings.gradle.kts / build.gradle.kts)',
			},
			...(await runBaseChecks(targetDir, lock, {
				hooks: null,
				badges: { audience: 'public', fixTarget: null },
				presetWorkflow: renderKotlinWorkflow(),
				language,
				offline,
				codeqlLanguages: languageModule.codeqlLanguages,
			})),
			...(await runKotlinChecks(targetDir)),
		]
		return applyExceptions(demoteDeclined(results, lock), lock)
	}

	// Rust suite (#1095): same shape again. Dependabot (`cargo` plus
	// `rust-toolchain`) and CodeQL (`rust`) come from the base suite.
	if (languageModule.id === 'rust') {
		const results: CheckResult[] = [
			{
				check: 'language',
				status: 'ok',
				detail: 'detected Rust (Cargo.toml)',
			},
			...(await runBaseChecks(targetDir, lock, {
				hooks: RUST_GIT_HOOKS,
				// Public source by default. No fixer: `fix badges` derives the block
				// from package.json, which a Rust repo hasn't got.
				badges: { audience: 'public', fixTarget: null },
				presetWorkflow: renderRustWorkflow(),
				language,
				offline,
				codeqlLanguages: languageModule.codeqlLanguages,
			})),
			...(await runRustChecks(targetDir)),
		]
		return applyExceptions(demoteDeclined(results, lock), lock)
	}

	// JS suite: the module's own checks, then the shared base ones. Only the
	// JS-shaped checks are listed here — re-listing the base suite is what made
	// any new base check silently skip JS repos (#309).
	const pkg = await readPackageJson(targetDir)
	// Monorepo (#861): Changesets, lint-staged and semantic-release config may sit at
	// the git/workspace root. The package dir wins; the root is the fallback.
	const root = (await gitRoot(targetDir)) ?? targetDir
	const results: CheckResult[] = []

	results.push(evaluateNodeVersion(process.version))
	results.push(checkPackageJson(pkg))
	results.push(checkEnginesNode(pkg))
	results.push(await checkPackageManager(targetDir, pkg))
	results.push(await checkConfigSchemaVersions(targetDir, pkg))
	results.push(checkGitDependencies(pkg))
	results.push(await checkPeerVersions(targetDir, pkg))
	results.push(await checkVscodeExtensions(targetDir))
	results.push(await checkNodeVersionPin(targetDir))
	results.push(await checkNodeVersionConsistency(targetDir, pkg))
	results.push(await checkNodeTestMatrix(targetDir, pkg))
	for (const spec of FILE_CHECKS) {
		// Biome is the one spec that needs the directory as well as the file
		// contents — it compares the `$schema` version against the installed
		// CLI (#424). Dispatched here so it keeps its place in the output.
		if (spec.check === 'Biome') {
			results.push(await checkBiome(targetDir))
		} else if (spec.check === 'Changesets') {
			results.push(await checkChangesets(targetDir, root, pkg, spec))
		} else {
			results.push(await checkFile(targetDir, spec))
		}
	}
	results.push(await checkLintStaged(targetDir, pkg, root))
	results.push(await checkVerifyScript(targetDir, pkg))
	results.push(await checkSemanticRelease(targetDir, pkg, root))
	const releaseTool = await checkReleaseTool(targetDir, pkg)
	if (releaseTool) results.push(releaseTool)
	results.push(await checkKnip(targetDir, pkg))
	results.push(await checkSizeLimit(targetDir, pkg))
	results.push(await checkReleaseToken(targetDir, offline))
	results.push(await checkNpmOidcPublish(targetDir, pkg))
	results.push(...(await checkNpmTrustedPublishers(targetDir, pkg)))
	results.push(await checkTypedoc(targetDir, pkg))
	results.push(await checkAreTheTypesWrong(targetDir, pkg))
	results.push(await checkPublint(targetDir, pkg))
	// The setup/doctor-time half of what publint catches at release time (#578).
	results.push(await checkExportsBuildable(targetDir, pkg))
	results.push(await checkTreeshakeSetup(targetDir, pkg))
	results.push(await checkPnpmWorkspace(targetDir, pkg))
	results.push(await checkBuildApprovals(targetDir, pkg))
	// The Bun counterparts, only for a Bun repo: a pnpm repo's report is unchanged (#1182).
	if ((await detectPackageManager(targetDir, pkg)) === 'bun') {
		results.push(await checkBunSettings(targetDir, pkg))
		results.push(await checkBunBuildApprovals(targetDir, pkg))
		results.push(await checkBunPublishSpecs(targetDir, pkg))
	}
	results.push(await checkClaudeWorktreeSettings(targetDir, pkg))
	results.push(await checkActionPins(root))
	// Turborepo is monorepo-only — only surface the check when a workspace exists.
	if (await fs.pathExists(path.join(targetDir, 'pnpm-workspace.yaml'))) {
		results.push(await checkTurborepo(targetDir))
	}
	// Tailwind is opt-in — only surface the check when the repo actually depends on it.
	if ('tailwindcss' in allDeps(pkg)) {
		results.push(await checkTailwind(targetDir, pkg))
	}

	results.push(
		...(await runBaseChecks(targetDir, lock, {
			hooks: jsGitHooksProfile(pkg, (await detectPackageManager(targetDir, pkg)) ?? 'pnpm'),
			badges: {
				audience: jsBadgeAudience(pkg),
				fixTarget: 'badges',
				name: typeof pkg?.name === 'string' ? pkg.name : undefined,
			},
			// Same `scripts` gating the fixer applies, or the workflow doctor
			// compares against would reference steps the fixer never writes (#364).
			presetWorkflow: renderJsCiWorkflow(await inferCiConfig(pkg, targetDir), {
				scripts: scriptsOf(pkg),
				bin: hasBin(pkg),
				commitlint: hasCommitlint(pkg),
				nodeFloor: nodeFloorOf(pkg),
			}),
			presetRelease: renderReleaseWorkflow(await inferCiConfig(pkg, targetDir), {
				scripts: scriptsOf(pkg),
			}),
			language,
			offline,
			codeqlLanguages: languageModule.codeqlLanguages,
			staleRecord: lock ? staleRecordFields(lock.record.config, pkg, targetDir) : undefined,
		}))
	)

	return applyExceptions(demoteDeclined(results, lock), lock)
}

const STATUS_ICONS: Record<CheckStatus, string> = {
	ok: chalk.green('✅'),
	drift: chalk.yellow('⚠️ '),
	missing: chalk.red('❌'),
	'optional-missing': chalk.gray('➖'),
	declared: chalk.blue('📝'),
	skipped: chalk.gray('⏭️ '),
}

function statusLabel(status: CheckStatus): string {
	switch (status) {
		case 'ok':
			return chalk.green('ok')
		case 'drift':
			return chalk.yellow('drift')
		case 'missing':
			return chalk.red('missing')
		case 'optional-missing':
			return chalk.gray('not configured')
		case 'declared':
			return chalk.blue('declared')
		case 'skipped':
			return chalk.gray('skipped')
	}
}

const MAX_NEXT_STEP_SUGGESTIONS = 8

export function nextStepSuggestions(
	results: CheckResult[],
	language?: string,
	{ fresh = false }: { fresh?: boolean } = {}
): string[] {
	// `fix` refuses an empty dir, so the per-check list would only lead into that
	// refusal — the one command that builds the project is `setup` (#827).
	if (fresh) {
		return [
			`Run \`npx @rtorcato/repo-tooling setup --preset <${PRESET_NAMES.join('|')}>\` to scaffold the project`,
		]
	}
	const fixable = results.filter(
		(r) => r.status === 'drift' || r.status === 'missing' || r.status === 'optional-missing'
	)
	const lines: string[] = []
	let overflow = 0
	for (const r of fixable) {
		const target = language ? registeredFixTarget(r.check, language) : getFixTargetForCheck(r.check)
		if (!target) continue
		if (lines.length >= MAX_NEXT_STEP_SUGGESTIONS) {
			overflow++
			continue
		}
		const verb = r.status === 'drift' ? 'align' : 'scaffold'
		lines.push(`Run \`npx @rtorcato/repo-tooling fix ${target}\` to ${verb} ${r.check}`)
	}
	if (overflow > 0) {
		lines.push(
			`...and ${overflow} more — run \`npx @rtorcato/repo-tooling fix\` to walk all findings`
		)
	} else if (lines.length > 0) {
		lines.push('Run `npx @rtorcato/repo-tooling fix` to walk all findings interactively')
	}
	return lines
}

export function summarize(results: CheckResult[]): {
	ok: number
	drift: number
	missing: number
	optionalMissing: number
	declared: number
	skipped: number
} {
	return {
		ok: results.filter((r) => r.status === 'ok').length,
		drift: results.filter((r) => r.status === 'drift').length,
		missing: results.filter((r) => r.status === 'missing').length,
		optionalMissing: results.filter((r) => r.status === 'optional-missing').length,
		declared: results.filter((r) => r.status === 'declared').length,
		skipped: results.filter((r) => r.status === 'skipped').length,
	}
}

/** Drift and missing always fail; a skipped check fails only under `--strict` (#1005). */
export function doctorExitCode(summary: ReturnType<typeof summarize>, strict?: boolean): 0 | 1 {
	return summary.drift > 0 || summary.missing > 0 || (strict && summary.skipped > 0) ? 1 : 0
}

/** Who `gh` authenticates as, or null when it can't say (no gh, not logged in). */
export async function ghLogin(exec: GhExec): Promise<string | null> {
	const r = await exec(['api', 'user', '--jq', '.login'])
	const login = r.stdout.trim()
	return r.ok && login ? login : null
}

/**
 * The checks that did not run, and who doctor ran as (#1005). A skipped check
 * is not a pass: on shared-docs the skipped one was the misconfiguration.
 */
export function skippedReport(results: CheckResult[], ranAs: string | null) {
	const skipped = results
		.filter((r) => r.status === 'skipped')
		.map((r) => ({ check: r.check, reason: r.detail }))
	const who = ranAs ? ` as ${ranAs}` : ''
	const needsAdmin = skipped.some((s) => /admin/i.test(s.reason))
	const names = skipped.map((s) => s.check).join(', ')
	const line =
		skipped.length === 0
			? null
			: `${skipped.length} check${skipped.length === 1 ? '' : 's'} could not run${who}${needsAdmin ? ' (needs admin)' : ''}: ${names}${needsAdmin ? ' — re-run as a repo admin' : ''}`
	return { ranAs, skipped, line }
}

/**
 * Print the `--rules-from` comparison (#563). Deliberately not a CheckResult:
 * two repos legitimately differ, so a difference is never a finding about either
 * one, and keeping it out of `results` is what makes "never affects the exit
 * code" structural rather than a promise the next check has to remember.
 */
function printRulesComparison(comparison: RulesComparison) {
	console.log(
		chalk.cyan(`\n📐 Rules vs ${comparison.reference}`),
		chalk.gray('(informational — differences are not drift and do not affect the exit code)\n')
	)
	if (!comparison.compared) {
		console.log(`  ${chalk.gray('➖')} ${chalk.gray(`not compared — ${comparison.reason}`)}\n`)
		return
	}
	const differences = comparison.differences ?? []
	if (differences.length === 0) {
		console.log(`  ${chalk.green('✅')} ${chalk.gray('identical — no differences to report')}\n`)
		return
	}
	const show = (v: unknown) => (v === undefined ? chalk.dim('(absent)') : JSON.stringify(v))
	for (const d of differences) {
		console.log(`  ${chalk.bold(d.path)}`)
		console.log(`     ${chalk.gray('here:')} ${show(d.local)}`)
		console.log(`     ${chalk.gray(`${comparison.reference}:`)} ${show(d.reference)}`)
	}
	console.log(chalk.gray(`\n  ${differences.length} difference(s).\n`))
}

/**
 * `doctor --snapshot` (#863): read the live GitHub settings and merge them into
 * `rules.github`, for the human to review and commit. Runs no checks.
 */
async function snapshotCommand(dir: string, options: DoctorOptions) {
	const fail = (error: string) => {
		if (options.json) console.log(JSON.stringify({ error }, null, 2))
		else console.error(chalk.red(`\n❌ ${error}\n`))
		process.exitCode = 1
	}
	if (options.offline) return fail('--snapshot reads live GitHub state, so it cannot run --offline')
	const target = path.resolve(dir)
	const snap = await readGithubSnapshot(target)
	if ('skip' in snap) return fail(`could not read GitHub settings: ${snap.skip}`)
	setWriteRoot((await gitRoot(target)) ?? target)
	let file: string
	try {
		file = await writeGithubRules(target, snap.github)
	} catch (error) {
		return fail(error instanceof Error ? error.message : String(error))
	}
	const { lock, report } = await readEffectiveLockfile(target)
	const departures = departuresFromStandard(
		snap.github,
		await opensReleasePr(target, lock?.record.config.changesets)
	)
	if (options.json) {
		console.log(
			JSON.stringify(
				{
					directory: target,
					file,
					repo: snap.nwo,
					github: snap.github,
					omitted: snap.omitted,
					departures,
					...(report && { extends: report }),
				},
				null,
				2
			)
		)
		return
	}
	console.log(
		chalk.cyan(`\n📸 Wrote ${snap.nwo}'s live GitHub settings to rules.github in ${file}\n`)
	)
	for (const line of JSON.stringify(snap.github, null, 2).split('\n')) console.log(`  ${line}`)
	if (snap.omitted.length) {
		console.log(chalk.gray('\n  Not written (a declared value stays as it was):'))
		for (const o of snap.omitted) console.log(chalk.gray(`    - ${o}`))
	}
	if (report) {
		console.log(chalk.gray(`\n  extends ${report.detail}`))
		for (const p of report.inherited)
			console.log(chalk.gray(`    - rules.${p} (from the base, not written)`))
	}
	if (departures.length) {
		console.log(
			chalk.yellow(
				'\n  Differs from the standard. Committing it declares it, and doctor stops flagging it:'
			)
		)
		for (const d of departures) console.log(chalk.yellow(`    - ${d}`))
	}
	console.log(chalk.gray('\n  Review the diff, then commit it.\n'))
}

export async function doctorCommand(options: DoctorOptions = {}) {
	const dir = options.directory ?? process.cwd()
	if (options.snapshot) return snapshotCommand(dir, options)
	const results = await runDoctor(dir, { offline: options.offline })
	const ranAs = options.offline
		? null
		: await ghLogin((args, stdin) => realGhExec(args, stdin, path.resolve(dir)))
	const skippedInfo = skippedReport(results, ranAs)
	const comparison = options.rulesFrom
		? await compareRulesWithReference(dir, options.rulesFrom)
		: null

	if (options.json) {
		console.log(
			JSON.stringify(
				{
					directory: path.resolve(dir),
					results,
					ranAs: skippedInfo.ranAs,
					skipped: skippedInfo.skipped,
					...(comparison ? { rulesReference: comparison } : {}),
				},
				null,
				2
			)
		)
	} else {
		console.log(chalk.cyan(`\n🩺 Diagnosing ${path.resolve(dir)} against ${PACKAGE} presets...\n`))
		for (const r of results) {
			console.log(`  ${STATUS_ICONS[r.status]} ${chalk.bold(r.check)} — ${statusLabel(r.status)}`)
			console.log(`     ${chalk.gray(r.detail)}`)
			if (r.hint && r.status !== 'ok') {
				console.log(`     ${chalk.dim('hint:')} ${chalk.dim(r.hint)}`)
			}
		}
		const summary = summarize(results)
		console.log()
		console.log(
			`  Summary: ${chalk.green(`${summary.ok} ok`)}, ${chalk.yellow(`${summary.drift} drift`)}, ${chalk.red(`${summary.missing} missing`)}, ${chalk.gray(`${summary.optionalMissing} not configured`)}, ${chalk.blue(`${summary.declared} declared`)}${summary.skipped ? `, ${chalk.gray(`${summary.skipped} skipped`)}` : ''}\n`
		)
		if (skippedInfo.line) console.log(chalk.yellow(`  ${skippedInfo.line}\n`))
		const suggestions = nextStepSuggestions(results, await detectAuditLanguage(dir), {
			fresh: await isFreshDir(dir),
		})
		if (suggestions.length > 0) {
			console.log(chalk.bold('  Next steps:'))
			for (const s of suggestions) {
				console.log(`    ${chalk.gray('-')} ${s}`)
			}
			console.log()
		}
		if (comparison) printRulesComparison(comparison)
	}

	const summary = summarize(results)
	process.exitCode = doctorExitCode(summary, options.strict)
}
