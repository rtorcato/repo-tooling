import { spawn } from 'node:child_process'
import { listWorkflows, scanWorkflows } from './workflows.js'
import { glob } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import chalk from 'chalk'
import fs from './safe-fs.js'
import { workspaceGlobs } from '../cli/generators/agent-rules.js'
import { parseWorkspacePackages } from '../cli/generators/misc.js'
import type { GithubRules } from '../cli/utils/lockfile.js'
import { RELEASE_JOB_GATE, RELEASE_WORKFLOW_HEADER } from './ci.js'
import { packageManagerCommands } from './package-manager.js'
import { FixerAbort } from './fixer-abort.js'
import type { CheckResult } from './types.js'

/**
 * Machine-checks the GitHub side of the repo-tooling standard — branch
 * protection, merge settings, workflow permissions — which doctor's
 * file-on-disk checks can't see (#137). Read-only. Shells out to `gh` via an
 * injectable seam (no octokit, zero deps, auth for free), modeled on
 * install.ts's resolve-never-reject style. The applying fixer is a follow-up
 * (#138); these checks only report.
 */

export interface GhResult {
	ok: boolean
	stdout: string
	stderr: string
	/** Process exit code, or null when gh never ran / timed out. */
	code: number | null
}

/** `stdin`, when given, is written to gh's stdin (for `--input -` bodies). */
export type GhExec = (args: string[], stdin?: string) => Promise<GhResult>

const GH_TIMEOUT_MS = 10_000

/**
 * Real `gh` runner — never rejects; a missing/failing gh resolves ok:false.
 * `cwd` scopes gh's repo resolution to the target dir so `-d/--directory` is
 * honored (gh otherwise resolves the remote from process.cwd()). Not annotated
 * `: GhExec` so the optional cwd stays callable; still assignable where GhExec
 * is expected.
 */
export const realGhExec = (
	args: string[],
	stdin?: string,
	cwd?: string,
	env?: NodeJS.ProcessEnv
): Promise<GhResult> =>
	new Promise((resolve) => {
		let settled = false
		const done = (r: GhResult) => {
			if (settled) return
			settled = true
			clearTimeout(timer)
			resolve(r)
		}
		// gh args are internal/derived from gh itself (never user free-text), so
		// shell:false + an args array keeps this injection-safe.
		const child = spawn('gh', args, {
			cwd,
			env: env && { ...process.env, ...env },
			stdio: [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
		})
		let stdout = ''
		let stderr = ''
		const timer = setTimeout(() => {
			child.kill()
			done({ ok: false, stdout: '', stderr: 'gh timed out', code: null })
		}, GH_TIMEOUT_MS)
		child.stdout?.on('data', (d) => {
			stdout += d
		})
		child.stderr?.on('data', (d) => {
			stderr += d
		})
		child.on('close', (code) => done({ ok: code === 0, stdout, stderr, code }))
		child.on('error', (err) => done({ ok: false, stdout: '', stderr: String(err), code: null }))
		if (stdin !== undefined && child.stdin) {
			child.stdin.write(stdin)
			child.stdin.end()
		}
	})

/** The standard doctor checks these settings against. */
const GITHUB_STANDARD = {
	// Required status contexts on the default branch (strict off — see below).
	// Only the `ci` gate job, which needs every other job (#816): requiring a
	// matrix leg such as `test (22)` strands every PR at BLOCKED the day the leg
	// stops existing, with all checks green (js-common#364).
	requiredContexts: ['ci'],
} as const

/** The suffix a delta gets when a declared `rules.github` field, not the standard, set the bar. */
const declaredBy = (field: keyof GithubRules, value: unknown) =>
	` (rules.github.${field}: ${JSON.stringify(value)})`
const onOff = (b: boolean) => (b ? 'on' : 'off')
/**
 * The lockfile is only type-checked on write, so a hand-edited `"false"` or `0`
 * reaches here. `!== false` and `?? true` both read that as on (#956).
 */
const nonBooleanMergeToggle = (rules: GithubRules): string | null => {
	for (const field of ['autoMerge', 'deleteOnMerge'] as const) {
		const value: unknown = rules[field]
		if (value !== undefined && typeof value !== 'boolean')
			return `rules.github.${field} must be true or false in .repo-tooling.json, not ${JSON.stringify(value)}`
	}
	return null
}
/**
 * Alerts off means fixes off: GitHub refuses security fixes without alerts, so
 * an undeclared `automatedSecurityFixes` follows a declared-false alerts value
 * rather than the standard's `true` (#817).
 */
const withDerivedDefaults = (rules: GithubRules): GithubRules =>
	rules.automatedSecurityFixes === undefined && rules.vulnerabilityAlerts === false
		? { ...rules, automatedSecurityFixes: false }
		: rules
const EMPTY_REVIEWERS =
	'rules.github.releaseReviewers is empty, and a release environment with no reviewers holds nothing. List at least one login, or drop the field'
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/
/** Lowercased and sorted, so a list compares by membership: GitHub logins are case-insensitive. */
const normalizeReviewers = (logins: string[]) =>
	logins
		.filter(Boolean)
		.map((l) => l.toLowerCase())
		.sort()

const CODE_SCANNING_CHECK = 'Code-scanning gate'
export const RELEASE_GATE_CHECK = 'Release gate'
export const RELEASE_ENV_CHECK = 'Release environment'
const RELEASE_SECRETS_CHECK = 'Release secrets'
export const RELEASE_REVIEWERS_CHECK = 'Release reviewers'
const SECURITY_UPDATES_CHECK = 'Security updates'
export const GITHUB_SETTINGS_CHECKS = [
	'Branch protection',
	'Merge settings',
	'Workflow permissions',
	SECURITY_UPDATES_CHECK,
	CODE_SCANNING_CHECK,
	RELEASE_GATE_CHECK,
	RELEASE_ENV_CHECK,
	RELEASE_SECRETS_CHECK,
	RELEASE_REVIEWERS_CHECK,
] as const

// Recommended CodeQL alert thresholds — GitHub's UI defaults. This is the
// override surface: bump them here for a stricter/looser fleet-wide baseline.
// ponytail: module constants, not per-repo config, until a repo actually needs to differ.
const CODE_SCANNING_THRESHOLDS = {
	security_alerts_threshold: 'high_or_higher',
	alerts_threshold: 'errors',
} as const

const CODE_SCANNING_RULESET_NAME = 'code-scanning-main'

/** The branch ruleset POSTed to require code-scanning results before merge (#269). */
const CODE_SCANNING_RULESET_BODY = JSON.stringify({
	name: CODE_SCANNING_RULESET_NAME,
	target: 'branch',
	enforcement: 'active',
	// ~DEFAULT_BRANCH keeps this branch-name-agnostic across the fleet.
	conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } },
	rules: [
		{
			type: 'code_scanning',
			parameters: {
				code_scanning_tools: [{ tool: 'CodeQL', ...CODE_SCANNING_THRESHOLDS }],
			},
		},
	],
})

/** Every check as `skipped` — never a finding, never `ok`, so a missing gh doesn't read as all-green. */
function skipAll(reason: string): CheckResult[] {
	return GITHUB_SETTINGS_CHECKS.map((check) => ({
		check,
		status: 'skipped',
		detail: `skipped — ${reason}`,
	}))
}

function skip(check: string, reason: string): CheckResult {
	return { check, status: 'skipped', detail: `skipped — ${reason}` }
}

interface RepoInfo {
	nwo: string
	branch: string
	autoMerge: boolean
	squashMerge: boolean
	deleteOnMerge: boolean
	/** Squash must be the *only* method — see checkMergeSettings (#410). */
	mergeCommit: boolean
	rebaseMerge: boolean
	// The merge-setting booleans are only returned when the token has admin:read.
	// A read/write token (e.g. CI's default GITHUB_TOKEN) omits them entirely, so
	// we track visibility to skip the check rather than read `undefined` as "off".
	mergeVisible: boolean
	/** The token is a repo admin. Absent `permissions` reads as no. */
	admin: boolean
}

/**
 * One combined probe: proves gh is installed + authed + has a GitHub remote +
 * online, and carries identity, default branch, and the merge settings. Reads
 * the REST repo endpoint (gh resolves the `{owner}/{repo}` placeholder from the
 * remote) rather than `gh repo view --json` because auto-merge (`allow_auto_merge`)
 * is not a `gh repo view` field at all — requesting it fails the whole call.
 */
async function probeRepo(exec: GhExec): Promise<{ info: RepoInfo } | { skip: string }> {
	const r = await exec(['api', 'repos/{owner}/{repo}'])
	if (!r.ok) return { skip: probeFailureReason(r) }
	let d: Record<string, any>
	try {
		d = JSON.parse(r.stdout)
	} catch {
		return { skip: 'could not parse gh output' }
	}
	const nwo = typeof d.full_name === 'string' ? d.full_name : undefined
	if (!nwo) return { skip: 'no GitHub remote' }
	return {
		info: {
			nwo,
			branch: typeof d.default_branch === 'string' ? d.default_branch : 'main',
			autoMerge: d.allow_auto_merge === true,
			squashMerge: d.allow_squash_merge === true,
			deleteOnMerge: d.delete_branch_on_merge === true,
			mergeCommit: d.allow_merge_commit === true,
			rebaseMerge: d.allow_rebase_merge === true,
			mergeVisible: [
				'allow_auto_merge',
				'allow_squash_merge',
				'delete_branch_on_merge',
				'allow_merge_commit',
				'allow_rebase_merge',
			].every((k) => typeof d[k] === 'boolean'),
			admin: d.permissions?.admin === true,
		},
	}
}

export async function checkGitHubSettings(
	target: string,
	exec?: GhExec,
	rules: GithubRules = {},
	changesets?: boolean
): Promise<CheckResult[]> {
	// Cheap gate first: no .git → never spawn (keeps tmp-dir doctor runs offline).
	// `-d packages/x` audits from the repo root, where the workflows live (#811).
	const dir = await gitRoot(target)
	if (!dir) return skipAll('not a git repository')

	// Bind gh's cwd to the target dir so its repo resolution honors `-d` (#218).
	const gh: GhExec = exec ?? ((args, stdin) => realGhExec(args, stdin, dir))
	const probe = await probeRepo(gh)
	if ('skip' in probe) return skipAll(probe.skip)
	const { info } = probe
	return [
		await checkBranchProtection(gh, info.nwo, info.branch, dir, rules),
		checkMergeSettings(info, rules),
		await checkWorkflowPermissions(gh, info.nwo, rules, await opensReleasePr(dir, changesets)),
		await checkSecurityUpdates(gh, info.nwo, rules),
		await checkCodeScanningRuleset(gh, info.nwo, info.branch, dir),
		...(await checkReleaseGate(gh, info.nwo, dir, rules, info.branch)),
		await checkReleaseReviewers(gh, info.nwo, rules),
	]
}

/** What `doctor --snapshot` writes (#863). */
export interface GithubSnapshot {
	nwo: string
	/** The live settings, in the shape `rules.github` declares them. */
	github: GithubRules
	/** Fields left out, each with why. A field already declared keeps its value. */
	omitted: string[]
}

/**
 * Read the repo's live GitHub settings as `rules.github` (#863), so declaring
 * them doesn't mean typing them out. Read-only. A field the token can't see is
 * omitted, never guessed: writing `false` for an unreadable toggle would
 * declare it off.
 */
export async function readGithubSnapshot(
	target: string,
	exec?: GhExec
): Promise<GithubSnapshot | { skip: string }> {
	const dir = await gitRoot(target)
	if (!dir) return { skip: 'not a git repository' }
	const gh: GhExec = exec ?? ((args, stdin) => realGhExec(args, stdin, dir))
	const probe = await probeRepo(gh)
	if ('skip' in probe) return probe
	const { info } = probe
	const github: GithubRules = {}
	const omitted: string[] = []

	const prot = await readProtection(gh, info.nwo, info.branch)
	if (prot === 'unprotected') omitted.push(`requiredChecks, strict: ${info.branch} is unprotected`)
	else if ('skip' in prot) omitted.push(`requiredChecks, strict: ${prot.skip}`)
	else {
		github.requiredChecks = prot.p.required_status_checks?.contexts ?? []
		if (prot.partial) omitted.push('strict: needs admin to read')
		else github.strict = prot.p.required_status_checks?.strict === true
	}

	if (info.mergeVisible) {
		github.autoMerge = info.autoMerge
		github.deleteOnMerge = info.deleteOnMerge
	} else omitted.push('autoMerge, deleteOnMerge: token lacks admin:read for merge settings')

	// GitHub answers a non-admin 404 on the alerts and fixes endpoints, the same
	// as "off", so only an admin's read is written. Otherwise a snapshot would
	// declare them false and the next `fix github-settings` would turn them off.
	const sec = info.admin
		? await readSecurityUpdates(gh, info.nwo)
		: { skip: 'needs admin to read (a non-admin gets 404, which reads as off)' }
	if ('skip' in sec)
		omitted.push(
			`vulnerabilityAlerts, automatedSecurityFixes, privateVulnerabilityReporting: ${sec.skip}`
		)
	else {
		github.vulnerabilityAlerts = sec.alerts
		github.automatedSecurityFixes = sec.fixes
		if (sec.reporting === undefined)
			omitted.push('privateVulnerabilityReporting: unreadable (private repo, or no admin)')
		else github.privateVulnerabilityReporting = sec.reporting
	}

	const wp = await readWorkflowPermissions(gh, info.nwo)
	if ('skip' in wp) omitted.push(`actionsCanCreatePullRequests: ${wp.skip}`)
	else github.actionsCanCreatePullRequests = wp.p.can_approve_pull_request_reviews === true

	const envs = await readEnvironments(gh, info.nwo)
	const users = envs === 'skip' ? [] : (envs.get(RELEASE_ENVIRONMENT)?.users ?? [])
	if (envs === 'skip') omitted.push('releaseReviewers: could not read environments')
	else if (users.length) github.releaseReviewers = users
	else
		omitted.push(`releaseReviewers: no \`${RELEASE_ENVIRONMENT}\` environment with user reviewers`)

	return { nwo: info.nwo, github, omitted }
}

/** The standard's value for each toggle `rules.github` can declare. */
const STANDARD_TOGGLES = {
	strict: false,
	autoMerge: true,
	deleteOnMerge: true,
	vulnerabilityAlerts: true,
	automatedSecurityFixes: true,
	privateVulnerabilityReporting: true,
} as const

/**
 * Where declared settings depart from the standard. Declaring a value is what
 * stops doctor flagging it, so `--snapshot` names these rather than quietly
 * freezing a weakened repo as its stated rules.
 */
export function departuresFromStandard(
	rules: GithubRules,
	releasePr: boolean | null = false
): string[] {
	const out: string[] = []
	const missing = GITHUB_STANDARD.requiredContexts.filter((c) => !rules.requiredChecks?.includes(c))
	if (rules.requiredChecks && missing.length)
		out.push(`requiredChecks leaves out ${missing.join(', ')}`)
	for (const [field, standard] of Object.entries(STANDARD_TOGGLES) as [
		keyof typeof STANDARD_TOGGLES,
		boolean,
	][]) {
		const value = rules[field]
		if (value !== undefined && value !== standard)
			out.push(`${field}: ${value} (standard: ${standard})`)
	}
	const prs = rules.actionsCanCreatePullRequests
	if (releasePr !== null && prs !== undefined && prs !== releasePr)
		out.push(`actionsCanCreatePullRequests: ${prs} (standard: ${releasePr})`)
	return out
}

/**
 * The standard for `actionsCanCreatePullRequests` (#946): on when the repo
 * releases with Changesets, since `changesets/action` opens the Version
 * Packages PR from a workflow and GitHub refuses it with the setting off.
 * `changesets` is the lockfile's `config.changesets`; a workflow using the
 * action counts too. Null when no readable workflow uses it but one that can't
 * be read might: a guess of "off" would turn off a setting the release needs.
 */
export async function opensReleasePr(
	target: string,
	changesets?: boolean
): Promise<boolean | null> {
	if (changesets) return true
	const workflowsDir = path.join((await gitRoot(target)) ?? target, '.github', 'workflows')
	let scan: Awaited<ReturnType<typeof scanWorkflows>>
	try {
		scan = await scanWorkflows(workflowsDir)
	} catch (error) {
		const { code } = error as NodeJS.ErrnoException
		return code === 'ENOENT' || code === 'ENOTDIR' ? false : null
	}
	for (const f of scan.files)
		if (
			/changesets\/action/.test(
				withoutComments(await fs.readFile(path.join(workflowsDir, f), 'utf-8'))
			)
		)
			return true
	return scan.hidden ? null : false
}

export function probeFailureReason(probe: GhResult): string {
	if (probe.code === null) return 'gh not installed'
	if (/not logged|gh auth login|authentication/i.test(probe.stderr)) return 'gh not authenticated'
	return 'not a GitHub repo or gh unavailable'
}

/**
 * The default branch's protection. `partial` means a non-admin token read it
 * from the branch endpoint, which carries the required checks but not `strict`.
 */
async function readProtection(
	exec: GhExec,
	nwo: string,
	branch: string
): Promise<{ p: Record<string, any>; partial: boolean } | 'unprotected' | { skip: string }> {
	const r = await exec(['api', `repos/${nwo}/branches/${branch}/protection`])
	if (r.ok) {
		try {
			return { p: JSON.parse(r.stdout), partial: false }
		} catch {
			return { skip: 'could not parse protection response' }
		}
	}
	if (/403|forbidden/i.test(r.stderr)) return { skip: 'token lacks admin access' }
	if (!/404|not found/i.test(r.stderr)) return { skip: 'could not read branch protection' }
	// A non-admin token gets a 404 here even on a protected branch, which read
	// as "unprotected" and hid js-common#364's stale required check (#816). The
	// branch endpoint shows any reader whether it is protected, and its checks.
	const b = await exec(['api', `repos/${nwo}/branches/${branch}`])
	if (!b.ok) return { skip: 'could not read branch protection' }
	try {
		const branchInfo = JSON.parse(b.stdout)
		if (branchInfo.protected !== true) return 'unprotected'
		return { p: branchInfo.protection ?? {}, partial: true }
	} catch {
		return { skip: 'could not parse branch response' }
	}
}

async function checkBranchProtection(
	exec: GhExec,
	nwo: string,
	branch: string,
	dir: string,
	rules: GithubRules = {}
): Promise<CheckResult> {
	const check = 'Branch protection'
	const required: readonly string[] = rules.requiredChecks ?? GITHUB_STANDARD.requiredContexts
	const strict = rules.strict ?? false
	const unprotected: CheckResult = {
		check,
		status: 'optional-missing',
		detail: `${branch} is unprotected`,
		hint: `Protect ${branch}: require checks ${required.join(', ')}, no force-push/deletions`,
	}
	const read = await readProtection(exec, nwo, branch)
	if (read === 'unprotected') return unprotected
	if ('skip' in read) return skip(check, read.skip)
	const { p, partial } = read

	const deltas: string[] = []
	const contexts: string[] = p.required_status_checks?.contexts ?? []
	deltas.push(...(await requiredContextDeltas(contexts, dir, required)))
	// Only a declared list is exhaustive: the standard is a floor, so extra
	// contexts pass, but a check added in the dashboard is exactly the drift a
	// committed list exists to surface (#817).
	if (rules.requiredChecks) {
		const extra = contexts.filter((ctx) => !required.includes(ctx))
		if (extra.length)
			deltas.push(
				`undeclared required checks: ${extra.join(', ')}${declaredBy('requiredChecks', required)}`
			)
	}
	// The branch endpoint a non-admin falls back to doesn't carry `strict`.
	const liveStrict = p.required_status_checks?.strict === true
	if (!partial && liveStrict !== strict)
		deltas.push(
			rules.strict === undefined
				? 'strict status checks on (should be off)'
				: `strict status checks ${onOff(liveStrict)}${declaredBy('strict', strict)}`
		)
	// enforce_admins must stay off so the App/RELEASE_TOKEN can bypass protection
	// to push semantic-release's version commit (see Release-token doctor check).
	if (p.enforce_admins?.enabled === true) deltas.push('enforce_admins on (blocks release bypass)')
	if (p.allow_force_pushes?.enabled === true) deltas.push('force pushes allowed')
	if (p.allow_deletions?.enabled === true) deltas.push('branch deletions allowed')
	// Required human review deadlocks solo Dependabot auto-merge.
	if (p.required_pull_request_reviews) deltas.push('required PR reviews on (deadlocks auto-merge)')

	const scope = partial ? ' (required checks only — the rest needs admin to read)' : ''
	if (deltas.length)
		return {
			check,
			status: 'drift',
			detail: `${deltas.join('; ')}${scope}`,
			hint: `Align ${branch} protection with ${rules.requiredChecks || rules.strict !== undefined ? 'rules.github' : 'the standard'}: require only ${required.map((c) => `\`${c}\``).join(', ')} (\`fix github-settings\`, needs admin)`,
		}
	return { check, status: 'ok', detail: `${branch} protected per standard${scope}` }
}

/** `test (22)`, `test (node 24)`: one leg of a matrix job, gone when the matrix changes. */
const MATRIX_LEG = /^\S.* \(.+\)$/

/**
 * What's wrong with the required status checks (#816): the standard's own
 * missing, a matrix leg required by name, or a check no CI job produces. The
 * last two are the js-common#364 trap: a required context that never reports
 * leaves every PR BLOCKED while every check is green.
 */
async function requiredContextDeltas(
	contexts: string[],
	dir: string,
	required: readonly string[] = GITHUB_STANDARD.requiredContexts
): Promise<string[]> {
	const deltas: string[] = []
	const missing = required.filter((c) => !contexts.includes(c))
	if (missing.length) deltas.push(`missing required checks: ${missing.join(', ')}`)
	const legs = contexts.filter((c) => MATRIX_LEG.test(c) && !required.includes(c))
	if (legs.length)
		deltas.push(
			`requires matrix legs by name: ${legs.join(', ')} (require the \`ci\` gate instead)`
		)
	const produced = await workflowCheckNames(dir)
	if (produced) {
		// A `/` marks a context no local job id makes: a status-API app
		// (`codecov/patch`, `license/cla`) or a reusable workflow (`caller / inner`).
		// ponytail: a slash-free external check (`Vercel`) is still flagged; read the
		// commit's check runs on the default branch if that bites.
		const orphans = contexts.filter(
			(c) => !MATRIX_LEG.test(c) && !c.includes('/') && !produced.has(c)
		)
		if (orphans.length) deltas.push(`requires checks no CI job produces: ${orphans.join(', ')}`)
	}
	return deltas
}

/**
 * Every bare check name the repo's workflows can report. A job reports its
 * `name:` when it has one and its id otherwise; a matrix job reports only its
 * legs (`test (node 22)`), never the bare id or name (#865). Null when there are
 * no workflows to read, so a repo whose CI we can't see is never told its checks
 * are orphaned.
 *
 * ponytail: legs and templated names (`test (\${{ matrix.node }})`) are skipped,
 * not expanded; those are matrix legs, which `requiredContextDeltas` flags anyway.
 */
async function workflowCheckNames(dir: string): Promise<Set<string> | null> {
	const workflowsDir = path.join(dir, '.github', 'workflows')
	let scan: Awaited<ReturnType<typeof scanWorkflows>>
	try {
		scan = await scanWorkflows(workflowsDir)
	} catch {
		return null
	}
	// A workflow it may not read could be the one that reports a check.
	const { files, hidden } = scan
	if (files.length === 0 || hidden) return null
	const names = new Set<string>()
	for (const file of files) {
		const yaml = await fs.readFile(path.join(workflowsDir, file), 'utf-8')
		for (const [id, body] of workflowJobs(yaml)) {
			const jobIndent = body.split('\n').find((l) => l.trim() !== '' && !l.trim().startsWith('#'))
			const indent = jobIndent ? jobIndent.length - jobIndent.trimStart().length : 0
			if (hasMatrix(body, indent)) continue
			const name = new RegExp(`^ {${indent}}name:[ \\t]*(.+?)[ \\t]*(?:[ \\t]#.*)?$`, 'm').exec(
				body
			)?.[1]
			if (!name) names.add(id)
			else if (!name.includes('${{')) names.add(name.replace(/^(['"])(.*)\1$/, '$2'))
		}
	}
	return names
}

/** Whether a job body (its keys at `indent`) sets `strategy.matrix`. */
function hasMatrix(body: string, indent: number): boolean {
	const lines = body.split('\n')
	const at = lines.findIndex((l) => new RegExp(`^ {${indent}}strategy:`).test(l))
	if (at === -1) return false
	if (/\bmatrix\b/.test(lines[at] ?? '')) return true // flow style: `strategy: { matrix: ... }`
	for (const l of lines.slice(at + 1)) {
		if (l.trim() === '' || l.trim().startsWith('#')) continue
		if (indentOf(l) <= indent) return false
		if (/^\s+matrix:/.test(l)) return true
	}
	return false
}

/**
 * Squash is required *and exclusive* (#410). Leaving merge-commit or rebase
 * enabled only makes them available on the merge button, and one mis-click puts
 * every intermediate branch commit on the default branch: semantic-release then
 * reads subjects nobody reviewed (a stray `fix:` inside a docs PR cuts a
 * release), and repo-ai's `ai-loop` cleanup stops finding the `(#N)` squash subject
 * it uses to confirm work landed, so worktrees leak. Observed on `js-common`
 * #204, whose CONTRIBUTING already said squash-only — the rule existed, nothing
 * enforced it.
 */
function checkMergeSettings(info: RepoInfo, rules: GithubRules = {}): CheckResult {
	const check = 'Merge settings'
	const invalid = nonBooleanMergeToggle(rules)
	if (invalid)
		return {
			check,
			status: 'drift',
			// The row is named for the setting; say it's the file that's wrong (#959).
			detail: `config error: ${invalid}`,
			hint: 'Set it to true or false, then re-run doctor',
		}
	// The token can't see the merge-setting fields (no admin:read) — skip rather
	// than misreport the absent booleans as "disabled" (a false-positive drift).
	if (!info.mergeVisible) return skip(check, 'token lacks admin:read for merge settings')
	const deltas: string[] = []
	const autoMerge = rules.autoMerge ?? true
	const deleteOnMerge = rules.deleteOnMerge ?? true
	const toggle = (live: boolean, want: boolean, field: keyof GithubRules, name: string) => {
		if (live === want) return
		const state = live ? 'enabled' : 'disabled'
		deltas.push(`${name} ${state}${rules[field] === undefined ? '' : declaredBy(field, want)}`)
	}
	toggle(info.autoMerge, autoMerge, 'autoMerge', 'auto-merge')
	if (!info.squashMerge) deltas.push('squash-merge disabled')
	toggle(info.deleteOnMerge, deleteOnMerge, 'deleteOnMerge', 'delete-branch-on-merge')
	if (info.mergeCommit) deltas.push('merge commits allowed (squash only)')
	if (info.rebaseMerge) deltas.push('rebase merging allowed (squash only)')
	if (deltas.length)
		return {
			check,
			status: 'drift',
			detail: deltas.join('; '),
			hint:
				rules.autoMerge === undefined && rules.deleteOnMerge === undefined
					? 'Enable auto-merge and delete-branch-on-merge, and make squash the only merge method'
					: 'Run `npx @rtorcato/repo-tooling fix github-settings` to apply rules.github, and make squash the only merge method',
		}
	if (autoMerge && deleteOnMerge)
		return { check, status: 'ok', detail: 'squash-only, auto-merge and delete-on-merge on' }
	return {
		check,
		status: 'ok',
		detail: `squash-only, auto-merge ${onOff(autoMerge)}, delete-on-merge ${onOff(deleteOnMerge)} per rules.github`,
	}
}

async function readWorkflowPermissions(
	exec: GhExec,
	nwo: string
): Promise<{ p: Record<string, any> } | { skip: string }> {
	const r = await exec(['api', `repos/${nwo}/actions/permissions/workflow`])
	if (!r.ok) {
		if (/403|forbidden/i.test(r.stderr)) return { skip: 'token lacks admin access' }
		return { skip: 'could not read workflow permissions' }
	}
	try {
		return { p: JSON.parse(r.stdout) }
	} catch {
		return { skip: 'could not parse permissions response' }
	}
}

/**
 * Read-only default token, and "Allow GitHub Actions to create and approve pull
 * requests" (`can_approve_pull_request_reviews`) off, unless the repo releases
 * with Changesets (`releasePr`) or rules.github says otherwise (#946).
 */
async function checkWorkflowPermissions(
	exec: GhExec,
	nwo: string,
	rules: GithubRules,
	releasePr: boolean | null
): Promise<CheckResult> {
	const check = 'Workflow permissions'
	const read = await readWorkflowPermissions(exec, nwo)
	if ('skip' in read) return skip(check, read.skip)
	const { p } = read
	const declared = rules.actionsCanCreatePullRequests
	// Unknown standard: whatever GitHub has now is not drift.
	const want = declared ?? releasePr ?? p.can_approve_pull_request_reviews === true
	const unknown = declared === undefined && releasePr === null
	const why =
		declared !== undefined
			? declaredBy('actionsCanCreatePullRequests', declared)
			: want
				? ' (should be on: the Changesets release opens the Version Packages PR)'
				: ' (should be off)'
	const deltas: string[] = []
	if (p.default_workflow_permissions !== 'read')
		deltas.push(`default permissions '${p.default_workflow_permissions}' (should be read)`)
	if ((p.can_approve_pull_request_reviews === true) !== want)
		deltas.push(`workflows ${want ? 'cannot' : 'can'} create and approve PRs${why}`)
	if (deltas.length)
		return {
			check,
			status: 'drift',
			detail: deltas.join('; '),
			hint: `Run \`npx @rtorcato/repo-tooling fix github-settings\`, or in Settings → Actions → General → Workflow permissions pick "Read repository contents and packages permissions", turn "Allow GitHub Actions to create and approve pull requests" ${onOff(want)} → Save`,
		}
	return {
		check,
		status: 'ok',
		detail: unknown
			? "read-only default; workflow PR approvals not checked, since a file in .github/workflows can't be read"
			: want
				? `read-only default, workflows can create PRs${declared === undefined ? ' (Changesets)' : ' per rules.github'}`
				: 'read-only default, no workflow PR approvals',
	}
}

/**
 * Dependabot vulnerability alerts and automated security fixes (#692). A
 * `dependabot.yml` only schedules version bumps; these two repo toggles are what
 * surface and patch advisories, and both default off on a new repo. Neither
 * endpoint has a body worth reading for alerts: 204 is on, 404 is off.
 *
 * Private vulnerability reporting (#904) rides along: it is what makes the
 * generated SECURITY.md's "Report a vulnerability" button exist. `reporting` is
 * undefined when it can't be read, which leaves it unchecked rather than off.
 */
async function readSecurityUpdates(
	exec: GhExec,
	nwo: string
): Promise<{ alerts: boolean; fixes: boolean; reporting?: boolean } | { skip: string }> {
	const enabled = async (endpoint: string): Promise<boolean | { skip: string }> => {
		const r = await exec(['api', `repos/${nwo}/${endpoint}`])
		if (!r.ok) {
			if (/404|not found/i.test(r.stderr)) return false
			if (/403|forbidden/i.test(r.stderr)) return { skip: 'token lacks admin access' }
			return { skip: `could not read ${endpoint}` }
		}
		if (endpoint === 'vulnerability-alerts') return true
		try {
			return JSON.parse(r.stdout).enabled === true
		} catch {
			return { skip: `could not parse ${endpoint} response` }
		}
	}
	const alerts = await enabled('vulnerability-alerts')
	if (typeof alerts !== 'boolean') return alerts
	const fixes = await enabled('automated-security-fixes')
	if (typeof fixes !== 'boolean') return fixes
	// ponytail: any failure leaves it unchecked. 404 covers private repos, where
	// GitHub doesn't offer the feature, and 403 a token without admin.
	const pvr = await exec(['api', `repos/${nwo}/private-vulnerability-reporting`])
	let reporting: boolean | undefined
	if (pvr.ok)
		try {
			reporting = JSON.parse(pvr.stdout).enabled === true
		} catch {}
	return { alerts, fixes, reporting }
}

async function checkSecurityUpdates(
	exec: GhExec,
	nwo: string,
	rules: GithubRules = {}
): Promise<CheckResult> {
	const check = SECURITY_UPDATES_CHECK
	rules = withDerivedDefaults(rules)
	const s = await readSecurityUpdates(exec, nwo)
	if ('skip' in s) return skip(check, s.skip)
	const deltas: string[] = []
	const declared: string[] = []
	const toggle = (live: boolean, field: keyof GithubRules, name: string) => {
		const want = rules[field]
		if (want === undefined) {
			if (!live) deltas.push(`${name} disabled`)
		} else if (live !== want) {
			declared.push(`${name} ${live ? 'enabled' : 'disabled'}${declaredBy(field, want)}`)
		}
	}
	toggle(s.alerts, 'vulnerabilityAlerts', 'vulnerability alerts')
	toggle(s.fixes, 'automatedSecurityFixes', 'automated security fixes')
	if (s.reporting !== undefined)
		toggle(s.reporting, 'privateVulnerabilityReporting', 'private vulnerability reporting')
	// A declared value the repo doesn't match is drift outright (#817).
	if (declared.length)
		return {
			check,
			status: 'drift',
			detail: [...declared, ...deltas].join('; '),
			hint: 'Run `npx @rtorcato/repo-tooling fix github-settings` to apply rules.github',
		}
	// optional-missing, not drift: doctor promotes it when the lock records
	// securityAutomation: true, and demotes it when the lock records false.
	if (deltas.length)
		return {
			check,
			status: 'optional-missing',
			detail: deltas.join('; '),
			hint: 'Run `npx @rtorcato/repo-tooling fix github-settings` to enable Dependabot alerts, security updates and private vulnerability reporting',
		}
	if (s.alerts && s.fixes && s.reporting !== false)
		return {
			check,
			status: 'ok',
			detail: s.reporting
				? 'vulnerability alerts, automated security fixes and private vulnerability reporting on'
				: 'vulnerability alerts and automated security fixes on',
		}
	const reporting =
		s.reporting === undefined ? '' : `, private vulnerability reporting ${onOff(s.reporting)}`
	return {
		check,
		status: 'ok',
		detail: `vulnerability alerts ${onOff(s.alerts)}, automated security fixes ${onOff(s.fixes)}${reporting} per rules.github`,
	}
}

/**
 * True when CodeQL/code-scanning is enabled for the repo. Covers both ways it
 * ships: an advanced-setup workflow on disk (what `fix codeql` scaffolds) or
 * GitHub's default setup (no file — ask the code-scanning API). Mirrors doctor's
 * on-disk CodeQL check; kept inline to avoid a doctor↔settings import cycle.
 */
async function codeqlEnabled(gh: GhExec, nwo: string, dir: string): Promise<boolean> {
	const workflowsDir = path.join(dir, '.github', 'workflows')
	if (await fs.pathExists(workflowsDir)) {
		try {
			for (const f of await listWorkflows(workflowsDir)) {
				const content = await fs.readFile(path.join(workflowsDir, f), 'utf-8')
				if (/github\/codeql-action/.test(content)) return true
			}
		} catch {
			// fall through to the API probe
		}
	}
	// Default setup leaves no workflow file — the API is the only signal.
	const r = await gh(['api', `repos/${nwo}/code-scanning/default-setup`])
	if (!r.ok) return false
	try {
		return (JSON.parse(r.stdout) as { state?: string }).state === 'configured'
	} catch {
		return false
	}
}

/** True when a ruleset's ref_name conditions cover the default branch. */
function rulesetTargetsBranch(
	conditions: Record<string, any> | undefined,
	branch: string
): boolean {
	const include: string[] = conditions?.ref_name?.include ?? []
	return include.some(
		(ref) => ref === '~DEFAULT_BRANCH' || ref === '~ALL' || ref === `refs/heads/${branch}`
	)
}

/**
 * Does an active branch ruleset enforce a code_scanning rule on the default
 * branch? The list endpoint omits rules/conditions, so active branch rulesets
 * are fetched by id to inspect them. 'skip' on any read failure (self-skips like
 * the other checks).
 */
async function hasCodeScanningRuleset(
	gh: GhExec,
	nwo: string,
	branch: string
): Promise<'yes' | 'no' | 'skip'> {
	const list = await gh(['api', `repos/${nwo}/rulesets`])
	if (!list.ok) return 'skip'
	let rulesets: Array<{ id?: number; target?: string; enforcement?: string }>
	try {
		rulesets = JSON.parse(list.stdout)
	} catch {
		return 'skip'
	}
	if (!Array.isArray(rulesets)) return 'skip'
	const active = rulesets.filter(
		(r) => r.target === 'branch' && r.enforcement === 'active' && typeof r.id === 'number'
	)
	for (const rs of active) {
		const detail = await gh(['api', `repos/${nwo}/rulesets/${rs.id}`])
		if (!detail.ok) continue
		let full: { rules?: Array<{ type?: string }>; conditions?: Record<string, any> }
		try {
			full = JSON.parse(detail.stdout)
		} catch {
			continue
		}
		const enforcesCodeScanning = (full.rules ?? []).some((r) => r.type === 'code_scanning')
		if (enforcesCodeScanning && rulesetTargetsBranch(full.conditions, branch)) return 'yes'
	}
	return 'no'
}

/** Release config filenames semantic-release picks up that we can import. */
const RELEASE_CONFIG_FILES = ['release.config.mjs', 'release.config.js'] as const

/** How to stop the GH013 collision, wherever it is reported. */
const GIT_PLUGIN_REMEDY =
	'Drop `@semantic-release/git` and `@semantic-release/changelog` from the release config (rtorcato/repo-tooling#417) — the shipped `semantic-release/github` preset already has, so a bare re-export of it is enough. Do NOT add a bypass actor to the ruleset: it exempts the one commit nobody reviews'

/**
 * Does the repo's release config still resolve `@semantic-release/git`?
 *
 * That plugin pushes the release commit straight to the default branch, which a
 * `code_scanning` ruleset rejects with GH013 — a commit created seconds earlier
 * can never carry CodeQL results (#417). The two are individually correct and
 * jointly unwinnable, and the failure is silent, because a merge that produces
 * no release goes green either way.
 *
 * The config is imported rather than grepped, because every cheaper signal is
 * wrong on a config we ship or recommend: a bare re-export names no plugin at
 * all; a pinned older repo-tooling re-exports a preset that *does* have it; the
 * current preset mentions it in a comment explaining its absence; and the
 * documented way to drop it lists the name in a filter. Only the resolved
 * `plugins` array distinguishes those. Importing config is what semantic-release
 * itself does with this file.
 *
 * `false` on anything unreadable — a false negative is a missed warning, a false
 * positive is a wrong one.
 */
export async function releaseUsesGitPlugin(dir: string): Promise<boolean> {
	return (await releasePlugins(dir))?.includes('@semantic-release/git') ?? false
}

/**
 * The plugin names the repo's release config resolves to, imported for the
 * reasons above. `null` when there is no config, it throws on import, or it
 * has no `plugins` array: callers can't tell what the release does, so they
 * keep their default.
 */
export async function releasePlugins(dir: string): Promise<string[] | null> {
	const file = await releaseConfigFile(dir)
	if (!file) return null
	try {
		const mod = await import(pathToFileURL(file).href)
		const plugins: unknown = mod.default?.plugins
		if (!Array.isArray(plugins)) return null
		return plugins.map((p) => (Array.isArray(p) ? p[0] : p))
	} catch {
		return null
	}
}

/** The repo's release config path, found without importing it. `null` when there is none. */
export async function releaseConfigFile(dir: string): Promise<string | null> {
	for (const name of RELEASE_CONFIG_FILES) {
		const file = path.join(dir, name)
		if (await fs.pathExists(file)) return file
	}
	return null
}

/**
 * The #269 gap: CodeQL results are advisory by default — a High alert still
 * merges unless a branch ruleset requires the code-scanning check. Only
 * meaningful where CodeQL is actually on, so it no-ops otherwise.
 *
 * It also reports the #419 collision: a gate that is correctly in place is still
 * drift when the release config pushes to the branch it guards.
 */
async function checkCodeScanningRuleset(
	gh: GhExec,
	nwo: string,
	branch: string,
	dir: string
): Promise<CheckResult> {
	const check = CODE_SCANNING_CHECK
	if (!(await codeqlEnabled(gh, nwo, dir))) {
		return { check, status: 'ok', detail: 'CodeQL not enabled — no code-scanning gate needed' }
	}
	const found = await hasCodeScanningRuleset(gh, nwo, branch)
	if (found === 'skip') return skip(check, 'could not read rulesets')
	const gitPlugin = await releaseUsesGitPlugin(dir)
	if (found === 'yes') {
		if (gitPlugin) {
			return {
				check,
				status: 'drift',
				detail: `active ruleset requires code-scanning on ${branch}, but the release config still uses \`@semantic-release/git\` — its push to ${branch} will be rejected with GH013, and the release fails silently`,
				hint: GIT_PLUGIN_REMEDY,
			}
		}
		return { check, status: 'ok', detail: `active ruleset requires code-scanning on ${branch}` }
	}
	return {
		check,
		status: 'drift',
		detail: `CodeQL is on but no active ruleset requires code-scanning on ${branch} (High alerts stay advisory)`,
		hint: gitPlugin
			? `Run \`npx @rtorcato/repo-tooling fix github-settings\` to add a code_scanning branch ruleset that blocks merge on High+ CodeQL alerts. That ruleset will reject this repo's release commit with GH013 while the config uses \`@semantic-release/git\`. ${GIT_PLUGIN_REMEDY}`
			: 'Run `npx @rtorcato/repo-tooling fix github-settings` to add a code_scanning branch ruleset that blocks merge on High+ CodeQL alerts',
	}
}

// --- Release environment gate (#429) --------------------------------------

/** The environment name the standard reserves for the publish gate. */
const RELEASE_ENVIRONMENT = 'release'

/**
 * What a job has to run for a merge to the default branch to reach a registry.
 * `semantic-release` counts on its own — the shipped preset publishes with it.
 * Shared with the npm OIDC checks so the two can't drift apart (#811).
 */
export const PUBLISH_COMMAND =
	/semantic-release|changesets\/action|changeset\s+publish|(?:npm|pnpm|yarn)\s+publish/

/**
 * Does this job (or workflow) text publish? A `changesets/action` step with no
 * `publish` / `publish-script` input only opens the Version Packages PR, so on
 * its own it reaches no registry (#938).
 */
export function publishes(text: string): boolean {
	const t = /^[ \t]*publish(?:-script)?:/m.test(text)
		? text
		: text.replace(/changesets\/action/g, '')
	return PUBLISH_COMMAND.test(t)
}

/**
 * A release with no registry behind it (#1031): a GitHub Release, or a tag
 * pushed from the job. A SwiftPM release *is* a tag, and a firmware repo ships
 * its binaries as Release assets, so either one is as permanent as a publish.
 */
export const RELEASE_COMMAND =
	/gh\s+release\s+create|softprops\/action-gh-release|actions\/create-release|ncipollo\/release-action|github-tag-action|git\s+push\b[^\n]*(?:--tags|--follow-tags|refs\/tags\/)/

/** Does this job text cut a GitHub Release or push a tag? See {@link RELEASE_COMMAND}. */
export function cutsRelease(text: string): boolean {
	if (RELEASE_COMMAND.test(text)) return true
	// `git tag v1.2.3` then `git push origin v1.2.3`: the push names no `--tags`.
	return (
		/\bgit\s+tag\s+(?!-l\b|--list\b|-d\b|--delete\b)\S/.test(text) && /\bgit\s+push\b/.test(text)
	)
}

/** Publishes to a registry, or cuts a release without one (#1031). */
export function releases(text: string): boolean {
	return publishes(text) || cutsRelease(text)
}

/** Does this workflow fire on a tag push? Only the trigger section, above `jobs:`, counts. */
export function tagTriggered(yaml: string): boolean {
	return /^\s+tags:/m.test(withoutComments(yaml.split(/^jobs:/m)[0] ?? ''))
}

const NOTHING_RELEASES =
	'no workflow job publishes to a registry, creates a GitHub Release or pushes a tag'

const GATE_HINT =
	'Run `npx @rtorcato/repo-tooling fix release-environment` to create the `release` environment with required reviewers (you) and add `environment: release` to the releasing job — the run then waits for a reviewer instead of publishing or cutting the release'

const ENV_HINT =
	'Add `environment: release` to the publishing job, or delete the environment — whichever was meant. An environment nothing references still lists under Settings → Environments as though it gates something'

const unquote = (s: string) => s.replace(/^['"]|['"]$/g, '')

/**
 * A workflow's `jobs:` blocks, keyed by job id.
 *
 * Hand-split rather than parsed: this package ships no YAML dependency, and the
 * only question asked of the result is whether *one particular job* carries an
 * `environment:` key. A whole-file grep would answer that wrong on any repo with
 * a `github-pages` deploy job — which is the exact false negative this check
 * exists to avoid. Jobs sit one indent level under `jobs:` and their keys one
 * level below that, which holds for every workflow Actions accepts.
 */
export function workflowJobs(yaml: string): Map<string, string> {
	const lines = yaml.split('\n')
	const jobs = new Map<string, string>()
	for (const { id, start, end } of jobSpans(lines)) {
		jobs.set(id, lines.slice(start + 1, end).join('\n'))
	}
	return jobs
}

const indentOf = (l: string) => l.length - l.trimStart().length
const isBlankOrComment = (l: string | undefined) => /^\s*(#.*)?$/.test(l ?? '')

/** Each job's line range in `lines`: `start` is its header line, `end` is exclusive. */
function jobSpans(lines: string[]): { id: string; start: number; end: number }[] {
	const spans: { id: string; start: number; end: number }[] = []
	const start = lines.findIndex((l) => /^jobs:\s*$/.test(l))
	if (start === -1) return spans

	// The block runs until the next top-level key. A column-0 comment is not one —
	// it ends nothing, so skipping it keeps a stray comment between `jobs:` and its
	// first job from truncating the block and hiding every job below it.
	let end = lines.length
	for (let i = start + 1; i < lines.length; i++) {
		const l = lines[i] ?? ''
		if (!isBlankOrComment(l) && indentOf(l) === 0) {
			end = i
			break
		}
	}
	const first = lines.slice(start + 1, end).find((l) => !isBlankOrComment(l))
	if (first === undefined) return spans
	const jobIndent = indentOf(first)

	for (let i = start + 1; i < end; i++) {
		const line = lines[i] ?? ''
		const header =
			line.trim() !== '' && indentOf(line) === jobIndent
				? /^([\w.-]+):/.exec(line.trim())?.[1]
				: undefined
		if (!header) continue
		const prev = spans.at(-1)
		if (prev) prev.end = i
		spans.push({ id: header, start: i, end })
	}
	return spans
}

/**
 * `yaml` with job `id` cut out and every other line left byte-for-byte (#761),
 * apart from the `needs:` entries that named it and the `workflow_dispatch` /
 * `milestone` triggers only it referred to. Blank and comment lines trailing the
 * job stay — they usually introduce the next job.
 *
 * ponytail: line surgery like `workflowJobs`, no YAML parser. A flow-style
 * `on: [push, workflow_dispatch]` keeps its entries; only block-form triggers
 * are pruned.
 */
export function removeWorkflowJob(yaml: string, id: string): string {
	let lines = yaml.split('\n')
	const span = jobSpans(lines).find((s) => s.id === id)
	if (!span) return yaml
	let end = span.end
	while (end > span.start + 1 && isBlankOrComment(lines[end - 1])) end--
	const removed = withoutComments(lines.slice(span.start, end).join('\n'))
	lines.splice(span.start, end - span.start)
	// Don't leave a double blank where the job sat between two blank lines.
	if (lines[span.start - 1]?.trim() === '' && lines[span.start]?.trim() === '') {
		lines.splice(span.start, 1)
	}

	const named = (s: string) => unquote(s.trim()) === id
	// The block-form `needs:` we are inside, if any: its key's indent, its index
	// in `out`, and whether an item was dropped / kept — a key whose every item
	// named the job goes too, or Actions sees a bare `needs:` (#763).
	let block: { indent: number; at: number; dropped: boolean; kept: boolean } | null = null
	const out: string[] = []
	const closeBlock = () => {
		if (block?.dropped && !block.kept) out.splice(block.at, 1)
		block = null
	}
	for (const line of lines) {
		if (block && line.trim() !== '' && indentOf(line) <= block.indent) closeBlock()
		if (/^\s*needs:\s*$/.test(line)) {
			block = { indent: indentOf(line), at: out.length, dropped: false, kept: false }
		}
		const item = block ? /^\s*-\s*(\S+)\s*$/.exec(line) : null
		if (block && item) {
			if (named(item[1] ?? '')) {
				block.dropped = true
				continue
			}
			block.kept = true
		}
		const scalar = /^\s*needs:\s*([^\s[]\S*)\s*$/.exec(line)
		if (scalar && named(scalar[1] ?? '')) continue
		const flow = /^(\s*needs:\s*)\[(.*)\]\s*$/.exec(line)
		const all = flow ? (flow[2] ?? '').split(',').map((s) => s.trim()) : []
		const keep = all.filter((s) => !named(s))
		if (!flow || keep.length === all.length) out.push(line)
		else if (keep.length) out.push(`${flow[1]}[${keep.join(', ')}]`)
	}
	closeBlock()
	lines = out

	for (const event of ['workflow_dispatch', 'milestone']) {
		if (!removed.includes(event)) continue
		const rest = [...workflowJobs(lines.join('\n')).values()]
		if (rest.some((body) => withoutComments(body).includes(event))) continue
		lines = removeTrigger(lines, event)
	}
	return lines.join('\n')
}

/** Drops a block-form `on:` trigger and anything nested under it. */
function removeTrigger(lines: string[], event: string): string[] {
	const on = lines.findIndex((l) => /^['"]?on['"]?:\s*$/.test(l))
	if (on === -1) return lines
	for (let i = on + 1; i < lines.length; i++) {
		const l = lines[i] ?? ''
		if (!isBlankOrComment(l) && indentOf(l) === 0) break
		if (!new RegExp(`^\\s+${event}:`).test(l)) continue
		let j = i + 1
		while (j < lines.length && (lines[j]?.trim() === '' || indentOf(lines[j] ?? '') > indentOf(l)))
			j++
		// A blank line that separated the trigger block from what follows stays.
		while (j > i + 1 && lines[j - 1]?.trim() === '') j--
		return [...lines.slice(0, i), ...lines.slice(j)]
	}
	return lines
}

/**
 * The environment a job runs in, in either form Actions accepts: the scalar
 * `environment: release`, or a block whose `name:` names it. Null when the job
 * declares none.
 */
export function jobEnvironment(body: string): string | null {
	const inline = /^[ \t]*environment:[ \t]*(\S+)[ \t]*$/m.exec(body)
	if (inline?.[1]) return unquote(inline[1])
	const at = body.search(/^[ \t]*environment:[ \t]*$/m)
	if (at === -1) return null
	// Step names are list items (`- name:`), so the first bare `name:` after the
	// block opener is the environment's.
	const name = /^[ \t]*name:[ \t]*(\S+)/m.exec(body.slice(at))?.[1]
	return name ? unquote(name) : null
}

/**
 * A job body with whole-line comments dropped. Same reasoning as
 * `hookHasUncommented` in base/checks.ts: a `#` line runs nothing, so matching
 * it is a false positive. Observed on this repo's own ci.yml, where a `varcheck`
 * job carrying `# npm publish uses OIDC trusted publishing` was reported as the
 * publishing job. Comments are stripped rather than pattern-tested because
 * `jobEnvironment` needs the same treatment — a commented-out `environment:`
 * would otherwise read as a live gate, the exact inversion of this check.
 */
function withoutComments(body: string): string {
	return body
		.split('\n')
		.filter((line) => !line.trimStart().startsWith('#'))
		.join('\n')
}

/**
 * The id of a publishing job a push can fire, or null (#740). A workflow on
 * `push` whose publishing job is not gated to `workflow_dispatch` / `milestone`
 * queues a release per merge, each stale once the next merge lands.
 *
 * ponytail: text heuristic over the job body, not an expression evaluator. A
 * gate spelled some other way reads as push-triggered; good enough for drift.
 */
export function pushReleaseJob(yaml: string): string | null {
	if (!/^[ \t]*push:/m.test(yaml)) return null
	for (const [job, raw] of workflowJobs(yaml)) {
		const body = withoutComments(raw)
		if (!publishes(body)) continue
		const onDemand = /event_name == '(?:workflow_dispatch|milestone)'/.test(body)
		if (!onDemand || /event_name == 'push'/.test(body)) return job
	}
	return null
}

/**
 * Is this release.yml the two-job Changesets shape (#938)? An ungated job runs
 * `changesets/action` without publishing (it opens the Version Packages PR),
 * and the publishing job sits behind an environment.
 */
export function isTwoJobChangesetsRelease(yaml: string): boolean {
	const jobs = [...workflowJobs(yaml).values()].map(withoutComments)
	return (
		jobs.some((b) => /changesets\/action/.test(b) && !publishes(b) && jobEnvironment(b) === null) &&
		jobs.some((b) => publishes(b) && jobEnvironment(b) !== null)
	)
}

/**
 * The id of the first job that runs semantic-release, or null (#775). Only
 * such a job moves to release.yml: one publishing with `changesets/action` or
 * Release Please is the repo's own release flow, and is left where it is. A
 * `uses:` or `name:` that merely mentions it does not count.
 */
export function semanticReleaseJob(yaml: string): string | null {
	for (const [job, raw] of workflowJobs(yaml)) {
		const lines = withoutComments(raw).split('\n')
		if (lines.some((l) => !/^\s*(?:-\s+)?(?:uses|name):/.test(l) && /semantic-release/.test(l)))
			return job
	}
	return null
}

/** The line after the block that the key on `lines[at]` opens (its deeper-indented lines). */
function blockEnd(lines: string[], at: number): number {
	const indent = indentOf(lines[at] ?? '')
	let end = at + 1
	while (
		end < lines.length &&
		(isBlankOrComment(lines[end]) || indentOf(lines[end] ?? '') > indent)
	)
		end++
	// Blank and comment lines trailing the block introduce what follows.
	while (end > at + 1 && isBlankOrComment(lines[end - 1])) end--
	return end
}

/** The `[start, end)` of each list item under the `steps:` key on `lines[at]`. */
function stepRanges(lines: string[], at: number): [number, number][] {
	const end = blockEnd(lines, at)
	const first = lines.slice(at + 1, end).find((l) => !isBlankOrComment(l))
	if (first === undefined) return []
	const item = indentOf(first)
	const starts: number[] = []
	for (let i = at + 1; i < end; i++) {
		const l = lines[i] ?? ''
		if (indentOf(l) === item && l.trim().startsWith('-')) starts.push(i)
	}
	return starts.map((s, n) => {
		let e = starts[n + 1] ?? end
		while (e > s + 1 && isBlankOrComment(lines[e - 1])) e--
		return [s, e]
	})
}

/** A step's label: its `name:`, else its `uses:`, else the first line of its `run:`. */
function stepLabel(text: string): string {
	for (const key of ['name', 'uses', 'run']) {
		const v = new RegExp(`^\\s*(?:-\\s+)?${key}:[ \\t]*(.*)$`, 'm').exec(text)?.[1]?.trim()
		if (v && !/^[|>][-+]?$/.test(v)) return unquote(v)
	}
	return '(unnamed step)'
}

const DISPATCHED_REF =
	"${{ github.event_name == 'workflow_dispatch' && github.ref || github.event.repository.default_branch }}"

/** The template release job's grants, for a ci.yml that declares none at all. */
const DEFAULT_PERMISSIONS = ['contents: write', 'issues: write', 'pull-requests: write']

/**
 * `release.yml` holding job `id` of `ci` as is (#775) — its steps, names,
 * `env:`, `environment:`, comments and indent style — under the standard
 * release header, with only what cannot survive outside ci.yml rewritten:
 *
 * - its `needs:`, job-level `if:` and `concurrency:` go; the triggers and
 *   {@link RELEASE_JOB_GATE} replace them (#790);
 * - it is re-indented to the header's two-space job indent;
 * - an `actions/cache` step keyed on `needs.*` becomes a `pnpm install`, or a
 *   `bun install` in a job that sets Bun up;
 * - the checkout releases the dispatched branch's tip, with full history;
 * - it gets ci.yml's top-level `permissions:` when it has none, plus
 *   `id-token: write` for OIDC publishing.
 *
 * `needs` lists what still reads `needs.` afterwards — a step's label, or the
 * job id for a job-level key. Non-empty means the move cannot work.
 *
 * ponytail: line surgery like `removeWorkflowJob`, no YAML parser. A `read-all`
 * permissions scalar is kept as written, without `id-token: write`.
 */
export function migrateReleaseJob(
	ci: string,
	id: string
): { release: string; needs: string[] } | null {
	const all = ci.split('\n')
	const span = jobSpans(all).find((s) => s.id === id)
	if (!span) return null
	let end = span.end
	while (end > span.start + 1 && isBlankOrComment(all[end - 1])) end--
	const lines = all.slice(span.start, end)
	const keyIndent = indentOf(lines.slice(1).find((l) => !isBlankOrComment(l)) ?? '')
	const pad = (n: number) => ' '.repeat(n)
	const keyAt = (key: string) =>
		lines.findIndex((l, i) => i > 0 && indentOf(l) === keyIndent && l.trim().startsWith(`${key}:`))

	for (const key of ['needs', 'if', 'concurrency']) {
		const at = keyAt(key)
		if (at !== -1) lines.splice(at, blockEnd(lines, at) - at)
	}

	if (keyAt('permissions') === -1) {
		const top = all.findIndex((l) => /^permissions:/.test(l))
		const block =
			top === -1
				? ['permissions:', ...DEFAULT_PERMISSIONS.map((p) => `  ${p}`)]
				: all.slice(top, blockEnd(all, top))
		const steps = keyAt('steps')
		lines.splice(
			steps === -1 ? lines.length : steps,
			0,
			...block.map((l) => (l.trim() ? pad(keyIndent) + l : l))
		)
	}
	const perm = keyAt('permissions')
	const inline = (lines[perm] ?? '').replace(/^\s*permissions:\s*/, '').trim()
	if (inline === '') {
		const permEnd = blockEnd(lines, perm)
		const child = lines.slice(perm + 1, permEnd).find((l) => !isBlankOrComment(l))
		const at = lines.findIndex((l, i) => i > perm && i < permEnd && /^\s*id-token:/.test(l))
		const line = `${pad(child ? indentOf(child) : keyIndent + 2)}id-token: write`
		if (at === -1) lines.splice(permEnd, 0, line)
		else lines[at] = line
	} else if (inline.startsWith('{')) {
		const flow = /id-token:/.test(inline)
			? inline.replace(/id-token:\s*\w+/, 'id-token: write')
			: inline.replace(/\s*\}$/, (_, i) => `${i > 1 ? ', ' : ' '}id-token: write }`)
		lines[perm] = `${pad(keyIndent)}permissions: ${flow}`
	}

	const steps = keyAt('steps')
	// What the job sets up is what's on its runner, whatever the repo is moving to.
	const pm = /uses:\s*['"]?oven-sh\/setup-bun@/.test(withoutComments(lines.join('\n')))
		? 'bun'
		: 'pnpm'
	// Back to front, so a rewrite never shifts a range still to come.
	for (const [start, stop] of steps === -1 ? [] : stepRanges(lines, steps).reverse()) {
		const text = withoutComments(lines.slice(start, stop).join('\n'))
		const dash = /^\s*-\s+/.exec(lines[start] ?? '')?.[0] ?? `${pad(keyIndent + 2)}- `
		const inner = dash.length
		if (/uses:\s*['"]?actions\/cache(?:\/restore)?@/.test(text) && /needs\./.test(text)) {
			lines.splice(
				start,
				stop - start,
				`${dash}name: 📦 Install dependencies`,
				`${pad(inner)}run: ${packageManagerCommands(pm).frozenInstall}`
			)
		} else if (/uses:\s*['"]?actions\/checkout@/.test(text)) {
			const w = lines.findIndex(
				(l, i) => i > start && i < stop && indentOf(l) === inner && /^with:\s*$/.test(l.trim())
			)
			if (w === -1) {
				lines.splice(
					stop,
					0,
					`${pad(inner)}with:`,
					`${pad(inner + 2)}ref: ${DISPATCHED_REF}`,
					`${pad(inner + 2)}fetch-depth: 0`
				)
				continue
			}
			const withEnd = blockEnd(lines, w)
			const child = lines.slice(w + 1, withEnd).find((l) => !isBlankOrComment(l))
			const c = child ? indentOf(child) : inner + 2
			const has = (key: string) =>
				lines.findIndex(
					(l, i) => i > w && i < withEnd && indentOf(l) === c && l.trim().startsWith(`${key}:`)
				)
			if (has('fetch-depth') === -1) lines.splice(withEnd, 0, `${pad(c)}fetch-depth: 0`)
			const ref = has('ref')
			if (ref === -1) lines.splice(w + 1, 0, `${pad(c)}ref: ${DISPATCHED_REF}`)
			else lines.splice(ref, blockEnd(lines, ref) - ref, `${pad(c)}ref: ${DISPATCHED_REF}`)
		}
	}

	const needs: string[] = []
	const ranges = steps === -1 ? [] : stepRanges(lines, keyAt('steps'))
	const inStep = (i: number) => ranges.some(([s, e]) => i >= s && i < e)
	if (/needs\./.test(withoutComments(lines.filter((_, i) => !inStep(i)).join('\n')))) {
		needs.push(id)
	}
	for (const [s, e] of ranges) {
		const text = withoutComments(lines.slice(s, e).join('\n'))
		if (/needs\./.test(text)) needs.push(stepLabel(text))
	}
	// After the `needs.` scan: the gate's own `needs.in-flight` is no blocker.
	const shift = 2 - indentOf(lines[0] ?? '')
	const job = lines.map((l) =>
		!l.trim() ? l : shift >= 0 ? pad(shift) + l : l.slice(Math.min(-shift, indentOf(l)))
	)
	job.splice(1, 0, ...RELEASE_JOB_GATE.map((l) => pad(keyIndent + shift) + l))
	return { release: `${RELEASE_WORKFLOW_HEADER}${job.join('\n')}\n`, needs }
}

/**
 * `release.yml` with the preset's supersede gate added in place (#871): the
 * `in-flight` job from {@link RELEASE_WORKFLOW_HEADER} goes first under
 * `jobs:`, the publishing job gets {@link RELEASE_JOB_GATE}, and the top-level
 * or job-level `concurrency:` they replace goes. Every other line stays as the
 * repo wrote it; regenerating from the template dropped its own steps.
 *
 * Null when there is nothing safe to patch: no publishing job, an `in-flight`
 * job already there, or a publishing job with its own `needs:`, which the
 * gate's `needs: in-flight` would replace.
 *
 * ponytail: line surgery like `migrateReleaseJob`, no YAML parser.
 */
export function gateReleaseWorkflow(yaml: string): string | null {
	const id = publishingJob(yaml)
	if (!id || workflowJobs(yaml).has('in-flight')) return null
	const lines = yaml.split('\n')

	// A top-level `concurrency:` goes with the comment lines right above it, and
	// the blank lines after it, so `jobs:` keeps the spacing it had.
	const top = lines.findIndex((l) => /^concurrency:/.test(l))
	if (top !== -1) {
		let start = top
		while (start > 0 && /^#/.test(lines[start - 1] ?? '')) start--
		let end = blockEnd(lines, top)
		while (end < lines.length && lines[end]?.trim() === '') end++
		lines.splice(start, end - start)
	}

	const span = jobSpans(lines).find((s) => s.id === id)
	if (!span) return null
	const job = lines.slice(span.start, span.end)
	const keyIndent = indentOf(job.slice(1).find((l) => !isBlankOrComment(l)) ?? '')
	const keyAt = (key: string) =>
		job.findIndex((l, i) => i > 0 && indentOf(l) === keyIndent && l.trim().startsWith(`${key}:`))
	if (keyAt('needs') !== -1) return null
	const own = keyAt('concurrency')
	if (own !== -1) job.splice(own, blockEnd(job, own) - own)
	job.splice(1, 0, ...RELEASE_JOB_GATE.map((l) => ' '.repeat(keyIndent) + l))
	lines.splice(span.start, span.end - span.start, ...job)

	// The header's `in-flight` job, shifted to this file's job indent. Shifted, not
	// scaled: a `- ` item's keys sit two past its dash at any indent step.
	const jobsAt = lines.findIndex((l) => /^jobs:\s*$/.test(l))
	const shift = indentOf(lines[span.start] ?? '') - 2
	const inFlight = RELEASE_WORKFLOW_HEADER.slice(RELEASE_WORKFLOW_HEADER.indexOf('\njobs:\n') + 7)
		.trimEnd()
		.split('\n')
		.map((l) => (!l.trim() ? l : shift >= 0 ? ' '.repeat(shift) + l : l.slice(-shift)))
	lines.splice(jobsAt + 1, 0, ...inFlight, '')
	return lines.join('\n')
}

/** The id of the first job in this workflow that publishes, or null. */
export function publishingJob(yaml: string): string | null {
	for (const [job, raw] of workflowJobs(yaml)) {
		if (publishes(withoutComments(raw))) return job
	}
	return null
}

/**
 * `private: true` — nothing reaches a registry, so no gate is owed. A private
 * monorepo root doesn't count when a workspace package isn't private (#808): a
 * pnpm/Changesets repo always marks its root private while `packages/*` publish.
 */
export async function isPrivatePackage(dir: string): Promise<boolean> {
	try {
		const pkg = await fs.readJson(path.join(dir, 'package.json'))
		if (pkg?.private !== true) return false
	} catch {
		return false
	}
	return (await publicWorkspacePackages(dir)).length === 0
}

export interface WorkspacePackage {
	/** Relative to the workspace root, `/`-separated. */
	dir: string
	pkg: Record<string, unknown>
}

/** The `package.json` of every directory the globs match, `node_modules` aside. */
async function workspaceManifests(dir: string, globs: string[]): Promise<string[]> {
	const found: string[] = []
	if (globs.length === 0) return found
	for await (const match of glob(
		globs.map((g) => path.posix.join(g, 'package.json')),
		{ cwd: dir, exclude: (p) => p.split(/[\\/]/).includes('node_modules') }
	)) {
		found.push(match)
	}
	return found
}

/** What the workspace's `!` globs match. `workspaceGlobs` leaves those globs out. */
async function excludedManifests(dir: string): Promise<Set<string>> {
	const yamlFile = path.join(dir, 'pnpm-workspace.yaml')
	const yaml = (await fs.pathExists(yamlFile)) ? await fs.readFile(yamlFile, 'utf-8') : ''
	const pkg = await fs.readJson(path.join(dir, 'package.json')).catch(() => null)
	const field = Array.isArray(pkg?.workspaces) ? pkg.workspaces : pkg?.workspaces?.packages
	const negated = [...parseWorkspacePackages(yaml), ...(Array.isArray(field) ? field : [])]
		.filter((g): g is string => typeof g === 'string' && g.startsWith('!'))
		.map((g) => g.slice(1))
	return new Set(await workspaceManifests(dir, negated))
}

/**
 * Workspace packages (`pnpm-workspace.yaml` / `workspaces`) not marked `private: true`
 * and not excluded by a `!` glob, sorted by dir.
 */
export async function publicWorkspacePackages(dir: string): Promise<WorkspacePackage[]> {
	const excluded = await excludedManifests(dir)
	const found: WorkspacePackage[] = []
	for (const match of await workspaceManifests(dir, await workspaceGlobs(dir))) {
		if (excluded.has(match)) continue
		const ws = await fs.readJson(path.join(dir, match)).catch(() => null)
		if (ws && typeof ws === 'object' && !Array.isArray(ws) && ws.private !== true) {
			found.push({ dir: path.dirname(match).split(path.sep).join('/'), pkg: ws })
		}
	}
	return found.sort((a, b) => a.dir.localeCompare(b.dir))
}

/**
 * The nearest of `dir` and its ancestors that holds `.git`, or null. A package
 * audited with `-d packages/x` keeps its workflows at the repo root (#811).
 */
export async function gitRoot(dir: string): Promise<string | null> {
	let d = path.resolve(dir)
	for (;;) {
		if (await fs.pathExists(path.join(d, '.git'))) return d
		const up = path.dirname(d)
		if (up === d) return null
		d = up
	}
}

interface PublishJob {
	file: string
	job: string
	/** The `environment:` the job declares, or null. */
	environment: string | null
	/** `secrets.NAME` the job references, GITHUB_TOKEN excluded. */
	secrets: string[]
	/**
	 * Of those, the ones an ungated job in the same workflow also reads (#1030),
	 * e.g. the release credentials a Changesets `version` job opens the Version
	 * Packages PR with. Moving them onto the environment would break that job.
	 */
	sharedUngated: string[]
	/** The workflow fires on a tag push, so the gate must admit tag refs (#1031). */
	tags: boolean
}

/**
 * The first workflow job that releases, or null if none does (#1031): one that
 * publishes to a registry, creates a GitHub Release or pushes a tag. With
 * `registry` false (a private package) only the last two count, since a
 * private package never reaches a registry but can still cut a Release.
 *
 * `'skip'` when the directory exists but can't be read — a permission error or a
 * broken symlink must not read as "nothing publishes", which would report the
 * gate as `ok` on a repo whose workflows were never inspected. Same shape as
 * `readEnvironments`: absent is an answer, unreadable is not.
 */
async function findPublishJob(dir: string, registry = true): Promise<PublishJob | null | 'skip'> {
	const matches = registry ? releases : cutsRelease
	const workflowsDir = path.join(dir, '.github', 'workflows')
	if (!(await fs.pathExists(workflowsDir))) return null
	try {
		for (const f of (await fs.readdir(workflowsDir)).sort()) {
			if (!/\.ya?ml$/.test(f)) continue
			const content = await fs.readFile(path.join(workflowsDir, f), 'utf-8')
			if (!matches(content)) continue
			for (const [job, raw] of workflowJobs(content)) {
				const body = withoutComments(raw)
				if (matches(body)) {
					const secrets = new Set(
						[...body.matchAll(/secrets\.([A-Za-z_]\w*)/g)].map((m) => m[1] as string)
					)
					secrets.delete('GITHUB_TOKEN')
					const ungated = new Set<string>()
					for (const [other, otherRaw] of workflowJobs(content)) {
						const otherBody = withoutComments(otherRaw)
						if (other === job || jobEnvironment(otherBody)) continue
						for (const m of otherBody.matchAll(/secrets\.([A-Za-z_]\w*)/g)) {
							ungated.add(m[1] as string)
						}
					}
					return {
						file: f,
						job,
						environment: jobEnvironment(body),
						secrets: [...secrets],
						sharedUngated: [...secrets].filter((n) => ungated.has(n)),
						tags: tagTriggered(content),
					}
				}
			}
		}
	} catch {
		return 'skip'
	}
	return null
}

/** Environment name → whether it carries a `required_reviewers` protection rule. */
interface Environment {
	/** Carries a `required_reviewers` rule — a real gate. */
	gated: boolean
	/** Reviewer logins (users) or slugs (teams), lowercased, sorted. */
	reviewers: string[]
	/** Just the user logins, as `rules.github.releaseReviewers` holds them (#863). */
	users: string[]
	/** User reviewers GitHub types as `Bot`, or whose login is an app's `[bot]` login (#1043). */
	bots: string[]
	/** Reviewers as a PUT takes them back, so a policy-only write keeps the gate (#960). */
	reviewerIds: Array<{ type: string; id: number }>
	/**
	 * `deployment_branch_policy` (#960): `null` lets any branch deploy. Undefined
	 * when the response left the key out, which reads as unknown, not unrestricted.
	 */
	branchPolicy?: BranchPolicy | null
	/** Settings a PUT resets when left out, so every PUT resends them (#962). */
	preventSelfReview?: boolean
	waitTimer?: number
}
type Environments = Map<string, Environment>
type BranchPolicy = { protected_branches: boolean; custom_branch_policies: boolean }

interface ReviewerRule {
	type?: string
	prevent_self_review?: boolean
	wait_timer?: number
	reviewers?: Array<{
		type?: string
		reviewer?: { id?: number; login?: string; slug?: string; type?: string }
	}>
}

async function readEnvironments(gh: GhExec, nwo: string): Promise<Environments | 'skip'> {
	const r = await gh(['api', `repos/${nwo}/environments`])
	// A repo with no environments can answer 404 — that's "none", not unreadable.
	if (!r.ok) return /404|not found/i.test(r.stderr) ? new Map() : 'skip'
	try {
		const parsed = JSON.parse(r.stdout) as {
			environments?: Array<{
				name?: string
				protection_rules?: ReviewerRule[]
				deployment_branch_policy?: BranchPolicy | null
			}>
		}
		const envs: Environments = new Map()
		for (const e of parsed.environments ?? []) {
			if (typeof e.name !== 'string') continue
			const rule = (e.protection_rules ?? []).find((p) => p.type === 'required_reviewers')
			const timer = (e.protection_rules ?? []).find((p) => p.type === 'wait_timer')
			envs.set(e.name, {
				gated: rule !== undefined,
				reviewers: normalizeReviewers(
					(rule?.reviewers ?? []).map((x) => x.reviewer?.login ?? x.reviewer?.slug ?? '')
				),
				users: normalizeReviewers((rule?.reviewers ?? []).map((x) => x.reviewer?.login ?? '')),
				bots: normalizeReviewers(
					(rule?.reviewers ?? []).map((x) => {
						const login = x.reviewer?.login ?? ''
						return x.reviewer?.type === 'Bot' || login.endsWith('[bot]') ? login : ''
					})
				),
				reviewerIds: (rule?.reviewers ?? []).flatMap((x) =>
					typeof x.reviewer?.id === 'number' ? [{ type: x.type ?? 'User', id: x.reviewer.id }] : []
				),
				branchPolicy: e.deployment_branch_policy,
				preventSelfReview: rule?.prevent_self_review,
				waitTimer: timer?.wait_timer,
			})
		}
		return envs
	} catch {
		return 'skip'
	}
}

/** The branches `release` must be limited to (#960): declared, else the default branch. */
const releaseBranches = (rules: GithubRules, defaultBranch: string) =>
	rules.releaseBranches?.length ? rules.releaseBranches : [defaultBranch]

/**
 * Which of `wanted` the environment's deployment branch policy leaves out (#960).
 * `unrestricted` is the null policy: any branch, an unmerged one included, can
 * run in the environment and request the release approval. A protected-branches
 * policy counts as restricted. A custom one is read back and matched by exact
 * name, so a wildcard pattern reads as missing.
 *
 * `noTag` (#1031): the policy is custom and admits no tag at all, so a
 * tag-triggered release is rejected before it reaches the reviewer. Only the
 * caller knows whether the workflow fires on tags, so it decides if that matters.
 */
async function releaseBranchGap(
	gh: GhExec,
	nwo: string,
	env: Environment | undefined,
	wanted: string[]
): Promise<{ unrestricted: boolean; missing: string[]; noTag: boolean } | 'skip'> {
	const policy = env ? env.branchPolicy : null
	if (policy === undefined || policy?.protected_branches)
		return { unrestricted: false, missing: [], noTag: false }
	if (policy === null) return { unrestricted: true, missing: wanted, noTag: true }
	const r = await gh([
		'api',
		`repos/${nwo}/environments/${RELEASE_ENVIRONMENT}/deployment-branch-policies?per_page=100`,
	])
	if (!r.ok) return 'skip'
	try {
		const d = JSON.parse(r.stdout) as { branch_policies?: Array<{ name?: string; type?: string }> }
		const all = d.branch_policies ?? []
		const names = new Set(all.flatMap((b) => ((b.type ?? 'branch') === 'branch' ? [b.name] : [])))
		return {
			unrestricted: false,
			missing: wanted.filter((b) => !names.has(b)),
			noTag: !all.some((b) => b.type === 'tag'),
		}
	} catch {
		return 'skip'
	}
}

/**
 * The tag rule `fix release-environment` adds for a tag-triggered release
 * (#1031). Any tag: the required reviewer is the gate, and a narrower pattern
 * would silently reject a tag scheme this package didn't anticipate.
 */
const RELEASE_TAG_PATTERN = '*'

const CUSTOM_BRANCH_POLICY: BranchPolicy = {
	protected_branches: false,
	custom_branch_policies: true,
}

/**
 * The gap between merging the default branch and publishing to npm (#429). On
 * the shipped semantic-release preset those are one event: nothing stands
 * between a squash-merge and a new version on the registry.
 *
 * Two checks, because they fail differently and want different answers:
 *
 * - **Release gate** — the publishing job runs behind no environment at all, or
 *   behind one that isn't really a gate (absent, or with no required reviewers).
 * - **Release environment** — the repo *has* a `release` environment and no job
 *   references it. That's the failure mode worth catching: an unreferenced
 *   environment gates nothing while reading as a gate in the GitHub UI.
 *
 * The two never both fire on one repo. "No `environment:` and no `release`
 * environment" is the gate check's; "no `environment:` but a `release`
 * environment exists" is the environment check's, and the gate check defers.
 *
 * "Publishing" covers any release (#1031): a registry publish, a GitHub
 * Release, or a tag pushed from the job. A SwiftPM release is only a tag, and
 * without the gate anyone who can push one releases.
 *
 * A repo that releases nothing is `ok` — not applicable, not drift. The fixer
 * is `fix release-environment` (`applyReleaseEnvironment` below), which uses
 * the authenticated user as the required reviewer.
 */
async function checkReleaseGate(
	gh: GhExec,
	nwo: string,
	dir: string,
	rules: GithubRules = {},
	defaultBranch = 'main'
): Promise<[CheckResult, CheckResult, CheckResult]> {
	const publish = await findPublishJob(dir, !(await isPrivatePackage(dir)))
	if (publish === 'skip') {
		const reason = 'could not read .github/workflows'
		return [
			skip(RELEASE_GATE_CHECK, reason),
			skip(RELEASE_ENV_CHECK, reason),
			skip(RELEASE_SECRETS_CHECK, reason),
		]
	}
	if (!publish) {
		const detail = `not applicable — ${NOTHING_RELEASES}`
		return [
			{ check: RELEASE_GATE_CHECK, status: 'ok', detail },
			{ check: RELEASE_ENV_CHECK, status: 'ok', detail },
			{ check: RELEASE_SECRETS_CHECK, status: 'ok', detail },
		]
	}

	const secrets = await checkReleaseSecrets(gh, nwo, publish)
	const envs = await readEnvironments(gh, nwo)
	if (envs === 'skip') {
		const reason = 'could not read environments'
		return [skip(RELEASE_GATE_CHECK, reason), skip(RELEASE_ENV_CHECK, reason), secrets]
	}

	const named = publish.environment
	const where = `${publish.file} \`${publish.job}\``
	const hasRelease = envs.has(RELEASE_ENVIRONMENT)

	let gate: CheckResult
	if (named === null) {
		gate = hasRelease
			? {
					check: RELEASE_GATE_CHECK,
					status: 'ok',
					detail: `${where} declares no environment — reported by the ${RELEASE_ENV_CHECK} check`,
				}
			: {
					check: RELEASE_GATE_CHECK,
					status: 'drift',
					detail: `${where} releases with no \`environment:\` and the repo has no \`${RELEASE_ENVIRONMENT}\` environment — ${publish.tags ? 'anyone who can push a tag cuts a release' : 'anything that lands on the default branch publishes'}`,
					hint: GATE_HINT,
				}
	} else if (!envs.has(named)) {
		gate = {
			check: RELEASE_GATE_CHECK,
			status: 'drift',
			detail: `${where} names the \`${named}\` environment, which the repo does not have — Actions creates it unprotected on first run, so the publish is never held`,
			hint: GATE_HINT,
		}
	} else if (!envs.get(named)?.gated) {
		gate = {
			check: RELEASE_GATE_CHECK,
			status: 'drift',
			detail: `the \`${named}\` environment has no required_reviewers — ${where} passes straight through it`,
			hint: GATE_HINT,
		}
	} else {
		gate = {
			check: RELEASE_GATE_CHECK,
			status: 'ok',
			detail: `${where} runs behind the \`${named}\` environment (required reviewers)`,
		}
	}

	// Declared reviewers (#817): the gate is real, but is it the people the repo
	// says it is? Only meaningful once the gate itself is ok.
	const wanted = rules.releaseReviewers && normalizeReviewers(rules.releaseReviewers)
	const live = named && envs.get(named)?.reviewers
	if (wanted?.length === 0) {
		gate = { check: RELEASE_GATE_CHECK, status: 'drift', detail: EMPTY_REVIEWERS }
	} else if (gate.status === 'ok' && wanted && live && live.join() !== wanted.join()) {
		gate = {
			check: RELEASE_GATE_CHECK,
			status: 'drift',
			detail: `the \`${named}\` environment's reviewers are ${live.join(', ') || 'none'}${declaredBy('releaseReviewers', rules.releaseReviewers)}`,
			hint: 'Run `npx @rtorcato/repo-tooling fix release-environment` to apply rules.github.releaseReviewers',
		}
	}

	// A real gate can still be reached from any branch (#960).
	if (gate.status === 'ok' && named === RELEASE_ENVIRONMENT) {
		const wantedBranches = releaseBranches(rules, defaultBranch)
		const gap = await releaseBranchGap(gh, nwo, envs.get(named), wantedBranches)
		const hint = `Run \`npx @rtorcato/repo-tooling fix release-environment\` to limit \`${RELEASE_ENVIRONMENT}\` to ${wantedBranches.map((b) => `\`${b}\``).join(', ')}`
		if (gap === 'skip') {
			gate = skip(
				RELEASE_GATE_CHECK,
				`could not read the \`${named}\` environment's branch policies`
			)
		} else if (gap.unrestricted) {
			gate = {
				check: RELEASE_GATE_CHECK,
				status: 'drift',
				detail: `the \`${named}\` environment has no deployment branch policy — a run from any branch, an unmerged one included, can request the release approval`,
				hint,
			}
		} else if (gap.missing.length) {
			gate = {
				check: RELEASE_GATE_CHECK,
				status: 'drift',
				detail: `the \`${named}\` environment's branch policy does not allow ${gap.missing.map((b) => `\`${b}\``).join(', ')}${rules.releaseBranches ? declaredBy('releaseBranches', rules.releaseBranches) : ''}`,
				hint,
			}
		} else if (publish.tags && gap.noTag) {
			gate = {
				check: RELEASE_GATE_CHECK,
				status: 'drift',
				detail: `${where} fires on a tag push, but the \`${named}\` environment's deployment policy admits no tag — the release is rejected before it reaches the reviewer`,
				hint: `Run \`npx @rtorcato/repo-tooling fix release-environment\` to add a \`${RELEASE_TAG_PATTERN}\` tag rule to \`${RELEASE_ENVIRONMENT}\``,
			}
		}
	}

	let environment: CheckResult
	if (!hasRelease) {
		environment = {
			check: RELEASE_ENV_CHECK,
			status: 'ok',
			detail: `no \`${RELEASE_ENVIRONMENT}\` environment — nothing to reference`,
		}
	} else if (named === RELEASE_ENVIRONMENT) {
		environment = {
			check: RELEASE_ENV_CHECK,
			status: 'ok',
			detail: `${where} references the \`${RELEASE_ENVIRONMENT}\` environment`,
		}
	} else {
		environment = {
			check: RELEASE_ENV_CHECK,
			status: 'drift',
			detail: named
				? `the repo has a \`${RELEASE_ENVIRONMENT}\` environment but ${where} runs in \`${named}\` — \`${RELEASE_ENVIRONMENT}\` gates nothing while still reading as a gate in the GitHub UI`
				: `the repo has a \`${RELEASE_ENVIRONMENT}\` environment but ${where} references no environment — it gates nothing while still reading as a gate in the GitHub UI`,
			hint: ENV_HINT,
		}
	}

	return [gate, environment, secrets]
}

/**
 * Who can approve a release (#1043). The required reviewer on `release` is the
 * one human gate: an agent or bot account on that list can dispatch a release
 * and approve it itself, which no other check notices.
 *
 * - **drift** when a reviewer is a GitHub `Bot`, or a login listed in
 *   `rules.github.agentAccounts` (a machine *user* types as `User`, so only the
 *   declared list catches it).
 * - **optional-missing** (a warning that never moves the exit code) when
 *   `release` has no required reviewers, or "Prevent self-review" is off.
 * - **skipped** when the environments can't be read, e.g. CI's GITHUB_TOKEN.
 *
 * Runs whether or not a workflow releases: the environment is what reads as a
 * gate in the UI, so a bot on it is wrong either way.
 */
async function checkReleaseReviewers(
	gh: GhExec,
	nwo: string,
	rules: GithubRules = {}
): Promise<CheckResult> {
	const check = RELEASE_REVIEWERS_CHECK
	const envs = await readEnvironments(gh, nwo)
	if (envs === 'skip') return skip(check, 'could not read environments')
	const env = envs.get(RELEASE_ENVIRONMENT)
	if (!env) return { check, status: 'ok', detail: `no \`${RELEASE_ENVIRONMENT}\` environment` }

	const settings = `https://github.com/${nwo}/settings/environments`
	const agents = new Set(normalizeReviewers(rules.agentAccounts ?? []))
	const flagged = [
		...env.bots.map((l) => `${l} (bot)`),
		...env.users
			.filter((l) => agents.has(l) && !env.bots.includes(l))
			.map((l) => `${l} (agent account)`),
	]
	if (flagged.length)
		return {
			check,
			status: 'drift',
			detail: `the \`${RELEASE_ENVIRONMENT}\` environment lists ${flagged.join(', ')} as a required reviewer — that account can dispatch a release and approve it itself`,
			hint: `Remove it at ${settings} (\`${RELEASE_ENVIRONMENT}\` → Required reviewers) and leave only humans on the list`,
		}
	if (!env.gated || env.reviewers.length === 0)
		return {
			check,
			status: 'optional-missing',
			detail: `the \`${RELEASE_ENVIRONMENT}\` environment has no required reviewers`,
			hint: `Add a human reviewer at ${settings}, or run \`npx @rtorcato/repo-tooling fix release-environment\``,
		}
	if (env.preventSelfReview !== true)
		return {
			check,
			status: 'optional-missing',
			detail: `"Prevent self-review" is off on \`${RELEASE_ENVIRONMENT}\` — whoever triggers a release can approve it`,
			hint: `Turn on "Prevent self-review" at ${settings} (\`${RELEASE_ENVIRONMENT}\`), and keep only humans on the reviewer list`,
		}
	return {
		check,
		status: 'ok',
		detail: `\`${RELEASE_ENVIRONMENT}\` reviewers are ${env.reviewers.join(', ')}, none a bot${agents.size ? ' or agent account' : ''}`,
	}
}

/**
 * Secret names at one scope. Null when unreadable; `'not-found'` on a 404,
 * which only means "absent" once another call has proved admin access.
 */
async function readSecretNames(
	gh: GhExec,
	endpoint: string
): Promise<Set<string> | 'not-found' | null> {
	const r = await gh(['api', `${endpoint}?per_page=100`])
	if (!r.ok) return /404|not found/i.test(r.stderr) ? 'not-found' : null
	try {
		const d = JSON.parse(r.stdout) as { secrets?: Array<{ name?: string }> }
		return new Set((d.secrets ?? []).flatMap((s) => (s.name ? [s.name] : [])))
	} catch {
		return null
	}
}

/**
 * Secrets the publishing job reads belong on the `release` environment, not at
 * repo level (#754). A repo secret is readable by every job in every workflow,
 * so an admin PAT stored there walks around the required reviewer — the one
 * human-only step in a release.
 *
 * Listing secrets needs admin; without it the result is `optional-missing`,
 * which never moves the exit code, so CI's GITHUB_TOKEN can't fail on it. No
 * fixer: secret values can't be read back, so moving one is manual.
 */
async function checkReleaseSecrets(
	gh: GhExec,
	nwo: string,
	publish: PublishJob
): Promise<CheckResult> {
	const check = RELEASE_SECRETS_CHECK
	const where = `${publish.file} \`${publish.job}\``
	if (publish.secrets.length === 0) {
		return { check, status: 'ok', detail: `${where} references no secrets` }
	}
	const unverified: CheckResult = {
		check,
		status: 'optional-missing',
		detail: 'could not verify — listing secrets needs admin access',
	}
	// A non-admin can get a 404 here, so only a real listing proves access.
	const repo = await readSecretNames(gh, `repos/${nwo}/actions/secrets`)
	if (!(repo instanceof Set)) return unverified
	const listed = await readSecretNames(
		gh,
		`repos/${nwo}/environments/${RELEASE_ENVIRONMENT}/secrets`
	)
	if (listed === null) return unverified
	// Access is proved above, so a 404 means no `release` environment: holds nothing.
	const env = listed === 'not-found' ? new Set<string>() : listed

	// A secret an ungated job also needs can't move onto the environment, so it
	// is reported, not flagged (#1030).
	const exposed = publish.secrets.filter(
		(n) => repo.has(n) && !env.has(n) && !publish.sharedUngated.includes(n)
	)
	if (exposed.length === 0) {
		const shared = publish.sharedUngated.filter((n) => repo.has(n) && !env.has(n))
		return {
			check,
			status: 'ok',
			detail: shared.length
				? `${shared.join(', ')} ${shared.length === 1 ? 'is a repo secret' : 'are repo secrets'} because an ungated job in ${publish.file} reads ${shared.length === 1 ? 'it' : 'them'} too; no other secret ${where} reads is outside \`${RELEASE_ENVIRONMENT}\``
				: `no secret ${where} reads is a repo secret outside \`${RELEASE_ENVIRONMENT}\``,
		}
	}
	const names = exposed.join(', ')
	const commands = exposed
		.map((n) => `gh secret set ${n} --env ${RELEASE_ENVIRONMENT} && gh secret delete ${n}`)
		.join('; ')
	return {
		check,
		status: 'drift',
		detail: `${names} (read by ${where}) is a repo secret — every job in every workflow can read it, so the \`${RELEASE_ENVIRONMENT}\` environment's required reviewer does not guard it`,
		hint: `Move ${names} to the \`${RELEASE_ENVIRONMENT}\` environment by hand (secret values can't be read back): Settings → Environments → ${RELEASE_ENVIRONMENT} → Environment secrets → Add secret with the value, then delete it under Settings → Secrets and variables → Actions → Repository secrets. Or: ${commands}`,
	}
}

// --- Fixer side (#138): apply the standard via gh api ---------------------

/** Which of the three settings deviate from the standard and so need applying. */
export interface GhApplyState {
	nwo: string
	branch: string
	merge: boolean
	protection: boolean
	workflow: boolean
	/** Dependabot vulnerability alerts off (#692). */
	alerts?: boolean
	/** Automated security fixes off (#692). */
	securityFixes?: boolean
	/** Private vulnerability reporting off (#904). */
	reporting?: boolean
	/**
	 * The repo's declared settings (#817). Sets the values the commands write,
	 * so a flagged `alerts`/`securityFixes` turns the feature *off* when the
	 * rules say false. Absent means the standard.
	 */
	rules?: GithubRules
}

/** A single `gh api` mutation plus the human label reported once it succeeds. */
export interface GhCommand {
	label: string
	args: string[]
	/** JSON body piped to gh stdin (branch protection uses `--input -`). */
	stdin?: string
}

/** The branch-protection body PUT to the API — mirrors the doctor standard, or rules.github. */
const protectionBody = (rules: GithubRules) =>
	JSON.stringify({
		required_status_checks: {
			strict: rules.strict ?? false,
			contexts: rules.requiredChecks ?? GITHUB_STANDARD.requiredContexts,
		},
		// enforce_admins off so the App/RELEASE_TOKEN can bypass to push release commits.
		enforce_admins: false,
		// Required human review would deadlock solo Dependabot auto-merge.
		//
		// Note this is *applied*, not merely tolerated: checkBranchProtection reports
		// any required_pull_request_reviews as drift, so `fix github-settings` PUTs it
		// back to null. A repo that deliberately requires approvals will have that
		// silently reverted by the next unrelated fix run, with nothing in the output
		// naming the rule that was removed. Known downstream case: @rtorcato/repo-ai's
		// ai-loop pipeline works around it with approval labels precisely because of this.
		// Loosen the standard here first if a repo ever genuinely needs review gating.
		required_pull_request_reviews: null,
		restrictions: null,
		allow_force_pushes: false,
		allow_deletions: false,
	})

// GitHub answers a write it won't allow with 404, not 403, so a non-admin token
// looks like a missing repo (#817).
const ADMIN_404 = /404|not found/i
const ADMIN_404_HINT =
	'GitHub returns 404 when the token lacks admin rights on the repo; re-run with an admin token (`gh auth refresh -s repo` as a repo admin)'

/** Pure: the exact `gh api` invocations for whatever deviates ([] when compliant). */
export function buildGhApplyCommands(state: GhApplyState): GhCommand[] {
	const commands: GhCommand[] = []
	const rules = withDerivedDefaults(state.rules ?? {})
	// Refuse, don't coerce: these land in `gh api -F`, which reads `@path` values
	// as files, and nothing checks the lockfile's types at runtime (#949). A
	// coerced `"false"` would turn auto-merge on (#956).
	const invalid = state.merge ? nonBooleanMergeToggle(rules) : null
	if (invalid)
		throw new FixerAbort(
			'invalid-rules',
			invalid,
			'Set it to true or false in .repo-tooling.json, then re-run `fix github-settings`'
		)
	const autoMerge = rules.autoMerge !== false
	const deleteOnMerge = rules.deleteOnMerge !== false
	if (state.merge)
		commands.push({
			label:
				autoMerge && deleteOnMerge
					? 'merge settings (squash-only, auto-merge, delete-on-merge)'
					: `merge settings (squash-only, auto-merge ${onOff(autoMerge)}, delete-on-merge ${onOff(deleteOnMerge)})`,
			args: [
				'api',
				'-X',
				'PATCH',
				`repos/${state.nwo}`,
				'-F',
				`allow_auto_merge=${autoMerge}`,
				'-F',
				'allow_squash_merge=true',
				'-F',
				`delete_branch_on_merge=${deleteOnMerge}`,
				'-F',
				'allow_merge_commit=false',
				'-F',
				'allow_rebase_merge=false',
			],
		})
	if (state.protection)
		commands.push({
			label: `branch protection on ${state.branch}`,
			args: [
				'api',
				'-X',
				'PUT',
				`repos/${state.nwo}/branches/${state.branch}/protection`,
				'--input',
				'-',
			],
			stdin: protectionBody(rules),
		})
	const prs = rules.actionsCanCreatePullRequests === true
	if (state.workflow)
		commands.push({
			label: prs
				? 'workflow permissions (read-only, Actions can create PRs)'
				: 'workflow permissions (read-only)',
			args: [
				'api',
				'-X',
				'PUT',
				`repos/${state.nwo}/actions/permissions/workflow`,
				'-f',
				'default_workflow_permissions=read',
				'-F',
				`can_approve_pull_request_reviews=${prs}`,
			],
		})
	// Alerts first when enabling: GitHub refuses security fixes on a repo with
	// alerts off. Fixes first when disabling, for the same reason.
	const security: GhCommand[] = []
	const toggle = (on: boolean, label: string, endpoint: string) =>
		security.push({
			label: on ? label : `${label} off (rules.github)`,
			args: ['api', '-X', on ? 'PUT' : 'DELETE', `repos/${state.nwo}/${endpoint}`],
		})
	if (state.alerts)
		toggle(rules.vulnerabilityAlerts ?? true, 'vulnerability alerts', 'vulnerability-alerts')
	if (state.securityFixes)
		toggle(
			rules.automatedSecurityFixes ?? true,
			'automated security fixes',
			'automated-security-fixes'
		)
	// Independent of alerts, so the reverse below can't misorder it.
	if (state.reporting)
		toggle(
			rules.privateVulnerabilityReporting ?? true,
			'private vulnerability reporting',
			'private-vulnerability-reporting'
		)
	if (rules.vulnerabilityAlerts === false) security.reverse()
	commands.push(...security)
	return commands
}

/**
 * Re-reads GitHub state and applies only the deltas via `gh api` (idempotent —
 * a compliant repo is a no-op). Returns human labels for what changed, or `[]`
 * on skip (no gh/auth/remote, or already compliant), logging the reason. Mirrors
 * the "no package.json found — skipping" fixer pattern. Read-only unless a delta
 * exists, so re-runs (walk-all hits it up to 3×) are safe.
 *
 * Reached from the `github-settings` fixer, so its advisories go to
 * `console.error` for the same reason the fixers' do (#357): stdout carries the
 * `--json` payload. #358 fixed the fixer files but not this one — it isn't a
 * fixer file, it's just called by one.
 */
export async function applyGithubSettings(
	dir: string,
	exec?: GhExec,
	rules: GithubRules = {},
	changesets?: boolean
): Promise<string[]> {
	if (!(await fs.pathExists(path.join(dir, '.git')))) {
		console.error(chalk.gray('   skipped — not a git repository'))
		return []
	}
	// Bind gh's cwd to the target dir so its repo resolution honors `-d` (#218).
	const gh: GhExec = exec ?? ((args, stdin) => realGhExec(args, stdin, dir))
	const probe = await probeRepo(gh)
	if ('skip' in probe) {
		console.error(chalk.gray(`   skipped — ${probe.skip}`))
		return []
	}
	const { info } = probe

	// Re-read via the same checks so the delta logic stays single-sourced. A 403
	// (no admin) reports `ok` → treated as "nothing to apply", never a failed PUT.
	const bp = await checkBranchProtection(gh, info.nwo, info.branch, dir, rules)
	// The PUT writes the resolved value, so a Changesets repo keeps PR creation on (#946).
	let prs = rules.actionsCanCreatePullRequests ?? (await opensReleasePr(dir, changesets))
	if (prs === null) {
		// Unknown: send back what GitHub has now, so the PUT can't flip it (#1245).
		console.error(
			chalk.yellow(
				"   keeping the Actions pull-request setting — a file in .github/workflows can't be read"
			)
		)
		const live = await readWorkflowPermissions(gh, info.nwo)
		prs = 'p' in live ? live.p.can_approve_pull_request_reviews === true : null
	}
	rules = { ...rules, actionsCanCreatePullRequests: prs ?? undefined }
	const wp = await checkWorkflowPermissions(gh, info.nwo, rules, false)
	const sec = await readSecurityUpdates(gh, info.nwo)
	const protection = bp.status === 'optional-missing' || bp.status === 'drift'
	// Requiring a `ci` check that no workflow reports would block every PR (#816).
	const produced = await workflowCheckNames(dir)
	const unreported = (rules.requiredChecks ?? GITHUB_STANDARD.requiredContexts).filter(
		(c) => !produced?.has(c)
	)
	// Refuse rather than skip quietly: a silent skip exits 0 and reads as success (#1007).
	const checks = unreported.map((c) => `\`${c}\``).join(', ')
	const workflowsDir = path.join(dir, '.github', 'workflows')
	if (protection && unreported.length > 0 && !produced) {
		const scan = await scanWorkflows(workflowsDir).catch(() => null)
		if (scan?.hidden)
			throw new FixerAbort(
				'unproduced-required-check',
				`a file in .github/workflows can't be read, so the required checks can't be verified against the workflows. Nothing was changed.`,
				'Make every workflow readable, then re-run'
			)
	}
	if (protection && unreported.length > 0)
		throw new FixerAbort(
			'unproduced-required-check',
			`no CI job reports ${checks}, so requiring it would leave every PR blocked on a check that never runs. Nothing was changed.`,
			'Scaffold the `ci` gate job with `fix github-actions` and merge it, or declare the checks your workflows do report in `rules.github.requiredChecks`, then re-run'
		)
	const commands = buildGhApplyCommands({
		nwo: info.nwo,
		branch: info.branch,
		merge: checkMergeSettings(info, rules).status === 'drift',
		protection,
		workflow: prs !== null && wp.status === 'drift',
		alerts: !('skip' in sec) && sec.alerts !== (rules.vulnerabilityAlerts ?? true),
		securityFixes:
			!('skip' in sec) && sec.fixes !== (withDerivedDefaults(rules).automatedSecurityFixes ?? true),
		reporting:
			!('skip' in sec) &&
			sec.reporting !== undefined &&
			sec.reporting !== (rules.privateVulnerabilityReporting ?? true),
		rules,
	})

	const applied: string[] = []
	for (const cmd of commands) {
		const r = await gh(cmd.args, cmd.stdin)
		if (r.ok) applied.push(cmd.label)
		else
			console.error(
				chalk.yellow(
					`   could not apply ${cmd.label}: ${r.stderr.trim() || 'gh error'}${ADMIN_404.test(r.stderr) ? ` — ${ADMIN_404_HINT}` : ''}`
				)
			)
	}

	// Code-scanning ruleset (#269): POST only when CodeQL is on and no active gate
	// covers the default branch. Asked directly rather than via the check's
	// status, because that status is also `drift` when the gate is already
	// installed and merely collides with the release config (#419) — keying the
	// POST off it would file a duplicate ruleset.
	const codeql = await codeqlEnabled(gh, info.nwo, dir)
	const ruleset = codeql ? await hasCodeScanningRuleset(gh, info.nwo, info.branch) : 'skip'
	if (ruleset === 'no') {
		const label = `code-scanning ruleset on ${info.branch}`
		const r = await gh(
			['api', '-X', 'POST', `repos/${info.nwo}/rulesets`, '--input', '-'],
			CODE_SCANNING_RULESET_BODY
		)
		if (r.ok) applied.push(label)
		else
			console.error(chalk.yellow(`   could not apply ${label}: ${r.stderr.trim() || 'gh error'}`))
	}

	// #419: the gate is right and the release config is wrong, so say so instead
	// of quietly installing the half that breaks the next release. Warned on
	// `yes` too — that repo is already broken, it just hasn't released yet.
	if (ruleset !== 'skip' && (await releaseUsesGitPlugin(dir))) {
		console.error(
			chalk.yellow(
				`   warning: code-scanning is enforced on ${info.branch}, but the release config still uses \`@semantic-release/git\`.\n` +
					`   Its push to ${info.branch} will be rejected with GH013 and the release will fail silently.\n` +
					`   ${GIT_PLUGIN_REMEDY}.`
			)
		)
	}

	if (applied.length === 0) console.error(chalk.gray('   already configured — nothing to apply'))
	return applied
}

// --- Release environment scaffolding (#429) --------------------------------

/**
 * Insert `environment: <env>` as the first key of job `jobId`. Line-based, same
 * reasoning as `workflowJobs`: this package ships no YAML dependency, and jobs
 * sit one indent level under `jobs:` with their keys one level below. Returns
 * null when the job cannot be found. The caller only reaches this when
 * `jobEnvironment()` was null, so it never doubles an existing key.
 */
export function addJobEnvironment(yaml: string, jobId: string, env: string): string | null {
	const lines = yaml.split('\n')
	const start = lines.findIndex((l) => /^jobs:\s*$/.test(l))
	if (start === -1) return null
	const indentOf = (l: string) => l.length - l.trimStart().length

	// The job headers' indent — from the first real line after `jobs:`, exactly
	// as workflowJobs derives it, so the two agree on what counts as a header.
	let jobIndent = -1
	for (let i = start + 1; i < lines.length; i++) {
		const line = lines[i] ?? ''
		if (line.trim() === '' || line.trimStart().startsWith('#')) continue
		if (indentOf(line) === 0) return null
		jobIndent = indentOf(line)
		break
	}
	if (jobIndent === -1) return null

	for (let i = start + 1; i < lines.length; i++) {
		const line = lines[i] ?? ''
		if (line.trim() === '' || line.trimStart().startsWith('#')) continue
		if (indentOf(line) === 0) return null // left the jobs block
		if (indentOf(line) !== jobIndent || !line.trim().startsWith(`${jobId}:`)) continue
		// Key indent = the job's first real line, so the insert matches whatever
		// indentation the file already uses.
		for (let j = i + 1; j < lines.length; j++) {
			const next = lines[j] ?? ''
			if (next.trim() === '' || next.trimStart().startsWith('#')) continue
			lines.splice(j, 0, `${' '.repeat(indentOf(next))}environment: ${env}`)
			return lines.join('\n')
		}
		return null
	}
	return null
}

/**
 * Scaffold the release environment gate — the fixer half of #429 (the checks
 * shipped with #449). Two writes, each skipped when already in place:
 *
 * 1. `PUT /repos/{nwo}/environments/release` with the **authenticated user** as
 *    the required reviewer. On a solo-maintained repo they are the only human
 *    there is; add or swap reviewers afterwards under Settings → Environments.
 *    An environment that already carries a `required_reviewers` rule keeps its
 *    reviewers — whoever set it up made a richer decision than this default.
 *    The same PUT gives a null deployment branch policy a custom one (#960),
 *    and each missing `rules.github.releaseBranches` entry (default: the
 *    default branch) is then added to it. A protected-branches policy is left
 *    alone, and a custom one only gains branches.
 * 2. `environment: release` on the releasing job, so the merge (or tag push)
 *    leaves the run `waiting` instead of publishing.
 *
 * A tag-triggered release (#1031) also gets a `*` tag rule on a custom branch
 * policy that has none; without one GitHub rejects the run before the reviewer
 * ever sees it.
 *
 * A job already behind some *other* environment is a warning, not a rename —
 * this fixer scaffolds the standard, it does not migrate a custom setup.
 */
export async function applyReleaseEnvironment(
	target: string,
	exec?: GhExec,
	rules: GithubRules = {}
): Promise<string[]> {
	const dir = await gitRoot(target)
	if (!dir) {
		console.error(chalk.gray('   skipped — not a git repository'))
		return []
	}
	const gh: GhExec = exec ?? ((args, stdin) => realGhExec(args, stdin, dir))
	const probe = await probeRepo(gh)
	if ('skip' in probe) {
		console.error(chalk.gray(`   skipped — ${probe.skip}`))
		return []
	}
	const { nwo, branch } = probe.info

	const publish = await findPublishJob(dir, !(await isPrivatePackage(dir)))
	if (publish === 'skip') {
		console.error(chalk.yellow('   skipped — could not read .github/workflows'))
		return []
	}
	if (!publish) {
		console.error(chalk.gray(`   skipped — ${NOTHING_RELEASES}`))
		return []
	}
	if (publish.environment !== null && publish.environment !== RELEASE_ENVIRONMENT) {
		console.error(
			chalk.yellow(
				`   skipped — ${publish.file} \`${publish.job}\` already runs behind \`${publish.environment}\`; not renaming it`
			)
		)
		return []
	}

	const envs = await readEnvironments(gh, nwo)
	if (envs === 'skip') {
		console.error(chalk.yellow('   skipped — could not read environments'))
		return []
	}

	const applied: string[] = []
	const env = envs.get(RELEASE_ENVIRONMENT)
	const declared = rules.releaseReviewers
	// An empty list would PUT `reviewers: []` and remove the gate it describes.
	if (declared?.length === 0) {
		console.error(chalk.yellow(`   ${EMPTY_REVIEWERS}`))
		return applied
	}
	// A declared list is applied over any existing rule (#817); without one, an
	// environment that is already gated stays untouched (see above).
	const stale =
		declared !== undefined && env?.reviewers.join() !== normalizeReviewers(declared).join()
	const wantedBranches = releaseBranches(rules, branch)
	const gap = await releaseBranchGap(gh, nwo, env, wantedBranches)
	if (gap === 'skip') {
		console.error(
			chalk.yellow(`   skipped — could not read the \`${RELEASE_ENVIRONMENT}\` branch policies`)
		)
		return applied
	}
	const needReviewers = !env?.gated || stale
	// An existing policy is resent as is, so a reviewers write never clears it.
	const policy = gap.unrestricted ? CUSTOM_BRANCH_POLICY : env?.branchPolicy
	if (needReviewers || gap.unrestricted) {
		let reviewers: Array<{ type: string; id: number }> = []
		const logins = needReviewers ? (declared ?? [null]) : []
		if (!needReviewers) {
			// A policy-only PUT resends the reviewers; one without an id would drop out.
			if (env.reviewerIds.length !== env.reviewers.length) {
				console.error(
					chalk.yellow(
						`   could not read the \`${RELEASE_ENVIRONMENT}\` reviewer ids — set its deployment branch policy by hand`
					)
				)
				return applied
			}
			reviewers = env.reviewerIds
		}
		for (const login of logins) {
			// The login lands in an API path, so a value like `../x` must not reach it.
			if (login !== null && !GITHUB_LOGIN.test(login)) {
				console.error(
					chalk.yellow(
						`   rules.github.releaseReviewers: ${JSON.stringify(login)} is not a GitHub login`
					)
				)
				return applied
			}
			const user = await gh(['api', login === null ? 'user' : `users/${login}`, '--jq', '.id'])
			const id = user.ok ? Number.parseInt(user.stdout.trim(), 10) : Number.NaN
			if (Number.isNaN(id)) {
				console.error(
					chalk.yellow(
						`   could not resolve ${login ?? 'the authenticated user'} for required_reviewers: ${user.stderr.trim() || 'gh error'}`
					)
				)
				return applied
			}
			reviewers.push({ type: 'User', id })
		}
		const who = declared
			? `rules.github.releaseReviewers (${declared.join(', ')})`
			: 'the authenticated user'
		const parts = [
			...(needReviewers
				? [`${who} as required reviewer${declared && declared.length !== 1 ? 's' : ''}`]
				: []),
			...(gap.unrestricted ? ['a custom deployment branch policy'] : []),
		]
		const label = `\`${RELEASE_ENVIRONMENT}\` environment with ${parts.join(' and ')}`
		const r = await gh(
			['api', '-X', 'PUT', `repos/${nwo}/environments/${RELEASE_ENVIRONMENT}`, '--input', '-'],
			JSON.stringify({
				reviewers,
				...(policy ? { deployment_branch_policy: policy } : {}),
				// The PUT replaces the environment: resend what an owner hardened by hand (#962).
				...(typeof env?.preventSelfReview === 'boolean'
					? { prevent_self_review: env.preventSelfReview }
					: {}),
				...(typeof env?.waitTimer === 'number' ? { wait_timer: env.waitTimer } : {}),
			})
		)
		if (r.ok) applied.push(label)
		else {
			console.error(chalk.yellow(`   could not apply ${label}: ${r.stderr.trim() || 'gh error'}`))
			return applied
		}
	}

	// Additive: a custom policy only gains the missing branches, never loses one.
	for (const name of gap.missing) {
		const label = `\`${name}\` on the \`${RELEASE_ENVIRONMENT}\` deployment branch policy`
		const r = await gh(
			[
				'api',
				'-X',
				'POST',
				`repos/${nwo}/environments/${RELEASE_ENVIRONMENT}/deployment-branch-policies`,
				'--input',
				'-',
			],
			JSON.stringify({ name, type: 'branch' })
		)
		if (r.ok) applied.push(label)
		else {
			console.error(chalk.yellow(`   could not add ${label}: ${r.stderr.trim() || 'gh error'}`))
			return applied
		}
	}

	// A custom policy with no tag rule rejects a tag-triggered run outright (#1031).
	if (publish.tags && gap.noTag) {
		const label = `\`${RELEASE_TAG_PATTERN}\` tags on the \`${RELEASE_ENVIRONMENT}\` deployment policy`
		const r = await gh(
			[
				'api',
				'-X',
				'POST',
				`repos/${nwo}/environments/${RELEASE_ENVIRONMENT}/deployment-branch-policies`,
				'--input',
				'-',
			],
			JSON.stringify({ name: RELEASE_TAG_PATTERN, type: 'tag' })
		)
		if (r.ok) applied.push(label)
		else {
			console.error(chalk.yellow(`   could not add ${label}: ${r.stderr.trim() || 'gh error'}`))
			return applied
		}
	}

	if (publish.environment === null) {
		const file = path.join(dir, '.github', 'workflows', publish.file)
		const updated = addJobEnvironment(
			await fs.readFile(file, 'utf-8'),
			publish.job,
			RELEASE_ENVIRONMENT
		)
		if (updated === null) {
			console.error(
				chalk.yellow(
					`   could not add \`environment:\` to ${publish.file} \`${publish.job}\` — add it by hand`
				)
			)
		} else {
			await fs.writeFile(file, updated)
			applied.push(`environment: ${RELEASE_ENVIRONMENT} on ${publish.file} \`${publish.job}\``)
		}
	}

	if (applied.length === 0) console.error(chalk.gray('   already configured — nothing to apply'))
	return applied
}
