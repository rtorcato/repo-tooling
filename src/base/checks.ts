import path from 'node:path'
import fs from 'fs-extra'
import { BLOCK_START, hasStaleAgentBlock } from '../cli/generators/agent-rules.js'
import { BADGE_START, hasPublicOnlyBadges } from '../cli/generators/badges.js'
import {
	DEPENDABOT_CONFIG_PATHS,
	dependabotConfigDeltas,
	dependabotEcosystemFor,
	dependabotIgnoreRules,
	detectContainerEcosystems,
} from '../cli/generators/security.js'
import { type DetectedLanguage, detectNestedLanguages } from '../cli/utils/detect-language.js'
import { behindShaPins, dependabotAutomergeWorkflowFor } from '../cli/generators/security.js'
import type { McpRecommendation } from '../cli/utils/lockfile.js'
import { CHANGESET_JOB, CI_GATE_JOB, hasDenyListGate } from './ci.js'
import { findCodeQLWorkflow, missingCodeQLLanguages } from './codeql.js'
import { detectPackageManagerIn } from './package-manager.js'
import {
	isTwoJobChangesetsRelease,
	migrateReleaseJob,
	pushReleaseJob,
	semanticReleaseJob,
	workflowJobs,
} from './github-settings.js'
import type { CheckResult } from './types.js'

/**
 * Root-only detection is the decision (#317), not an oversight — but it used to
 * be a *silent* one: a Swift repo with a TypeScript docs app audited as Swift
 * and never mentioned the half it skipped. This says so.
 *
 * Always `ok`. Nesting a second language is a legitimate repo shape, so failing
 * on it would break every monorepo's CI to report a limitation of ours.
 */
export async function checkNestedLanguages(
	dir: string,
	rootLanguage: DetectedLanguage
): Promise<CheckResult> {
	const check = 'Monorepo'
	// A Python project beside a JS (or Swift/Perl) root *is* audited — by
	// `checkNestedPython`, one row each (#1089) — so it isn't listed as skipped.
	const nested = (await detectNestedLanguages(dir, rootLanguage)).filter(
		(n) => !(n.language === 'python' && rootLanguage !== 'unknown')
	)
	if (nested.length === 0) {
		return { check, status: 'ok', detail: 'single-language repo' }
	}
	const summary = nested.map((n) => `${n.dir} (${n.language})`).join(', ')
	return {
		check,
		status: 'ok',
		detail: `auditing the root only — ${summary} ${nested.length === 1 ? 'is' : 'are'} not audited`,
		hint: 'Run doctor with `--directory <path>` to audit a nested project on its own',
	}
}

/**
 * "Is one of these files present, and does it look like ours?" — the shape most
 * config checks take, in any language. Lives in base so the JS and Swift modules
 * share one implementation instead of two regex-and-fs loops (#286).
 */
export interface FileCheck {
	check: string
	candidates: string[]
	/** Phrased to read after the filename: `.swiftlint.yml ${expected}`. */
	expected: string
	/**
	 * A regex over the raw text, or — where presence of a marker isn't enough to
	 * conclude the config is still ours — a predicate that parses it (#378).
	 */
	matcher: RegExp | ((contents: string) => boolean)
	optional?: boolean
	hint?: string
}

/** Applies a `FileCheck` matcher of either form to a file's contents. */
export function matches(matcher: FileCheck['matcher'], contents: string): boolean {
	return typeof matcher === 'function' ? matcher(contents) : matcher.test(contents)
}

export async function checkFile(dir: string, spec: FileCheck): Promise<CheckResult> {
	for (const candidate of spec.candidates) {
		const filepath = path.join(dir, candidate)
		if (!(await fs.pathExists(filepath))) continue

		const contents = await fs.readFile(filepath, 'utf-8')
		if (matches(spec.matcher, contents)) {
			return {
				check: spec.check,
				status: 'ok',
				detail: `${candidate} ${spec.expected}`,
			}
		}
		return {
			check: spec.check,
			status: 'drift',
			detail: `${candidate} found but does not ${spec.expected}`,
			hint: spec.hint,
		}
	}

	return {
		check: spec.check,
		status: spec.optional ? 'optional-missing' : 'missing',
		detail: `no ${spec.candidates.join(' / ')} found`,
		hint: spec.hint,
	}
}

export async function checkEditorConfig(dir: string): Promise<CheckResult> {
	const exists = await fs.pathExists(path.join(dir, '.editorconfig'))
	return {
		check: 'EditorConfig',
		status: exists ? 'ok' : 'optional-missing',
		detail: exists ? '.editorconfig found' : 'no .editorconfig',
		hint: exists ? undefined : 'Add an .editorconfig for cross-editor formatting consistency',
	}
}

export async function checkCodeowners(dir: string): Promise<CheckResult> {
	for (const candidate of ['CODEOWNERS', '.github/CODEOWNERS', 'docs/CODEOWNERS']) {
		if (await fs.pathExists(path.join(dir, candidate))) {
			return {
				check: 'CODEOWNERS',
				status: 'ok',
				detail: `${candidate} found`,
			}
		}
	}
	return {
		check: 'CODEOWNERS',
		status: 'optional-missing',
		detail: 'no CODEOWNERS file',
		hint: 'Run `npx @rtorcato/repo-tooling fix codeowners` to scaffold .github/CODEOWNERS',
	}
}

export async function checkCommunityHealth(dir: string): Promise<CheckResult> {
	const anchors = ['CONTRIBUTING.md', 'SECURITY.md']
	const present = await Promise.all(anchors.map((f) => fs.pathExists(path.join(dir, f))))
	if (present.every(Boolean)) {
		return {
			check: 'Community health',
			status: 'ok',
			detail: 'CONTRIBUTING.md and SECURITY.md found',
		}
	}
	return {
		check: 'Community health',
		status: 'optional-missing',
		detail: 'missing community-health files (CONTRIBUTING/SECURITY/templates)',
		hint: 'Run `npx @rtorcato/repo-tooling fix community-health` to scaffold them',
	}
}

/**
 * `org/action@vN`, or `org/action@<sha> # vN.x.y` once pinned (#985). Same shape as the scan in
 * tests/cli/generators/action-pins.test.ts — major-only, because that's the
 * granularity every emitted pin uses.
 */
const ACTION_PIN =
	/\b([a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*)@(?:v(\d+)|[0-9a-f]{40}[ \t]*#[ \t]*v(\d+))/g

function actionPins(yaml: string): Map<string, string> {
	const pins = new Map<string, string>()
	for (const [, action, tagMajor, shaMajor] of yaml.matchAll(ACTION_PIN)) {
		const major = tagMajor ?? shaMajor
		if (action && major) pins.set(action, major)
	}
	return pins
}

const PRESET_DRIFT = 'workflows disagree with the preset: '
const RELEASE_CANCELS_PUBLISH =
	'release.yml: a newer release request can cancel one already publishing (preset cancels only a run still waiting for approval)'
const RELEASE_NO_SUPERSEDE =
	'release.yml: a newer release request does not supersede a waiting one (preset cancels a run still waiting for approval)'

const GATE_DENY_LIST = `ci.yml: the \`${CI_GATE_JOB}\` gate passes any result but \`failure\` and \`cancelled\`, so a job that never ran (\`abandoned\`) reads as green (preset passes only \`success\` and \`skipped\`)`

const CHANGESETS_ONE_JOB =
	'release.yml: one job opens the Version Packages PR and publishes, both behind the approval (preset: an ungated `version` job opens it on every push, a gated `publish` job publishes once it merges)'
const CHANGESETS_HINT =
	'Run `npx @rtorcato/repo-tooling fix github-actions --diff` to review, then `fix github-actions`: it rewrites release.yml from the two-job template and leaves ci.yml alone. Steps only the old job had (a pinned pnpm version, custom scripts) are not carried over. Keep the file name and the `release` environment: npm trusted publishing is bound to both'

/**
 * Is this finding the single-job Changesets release, plus at most release.yml
 * pins? Then `fix github-actions` rewrites release.yml alone (#938), leaving
 * ci.yml and its own jobs as they are.
 */
export function onlyChangesetsReleaseDrift(detail: string): boolean {
	if (!detail.startsWith(PRESET_DRIFT)) return false
	const deltas = detail.slice(PRESET_DRIFT.length).split('; ')
	return deltas.includes(CHANGESETS_ONE_JOB) && deltas.every((d) => d.startsWith('release.yml: '))
}

/**
 * Is this GitHub Actions finding only about release.yml's concurrency? Then
 * `fix github-actions` adds the gate in place instead of regenerating both
 * workflows, which would drop each file's own jobs and steps (#871).
 */
export function onlyReleaseConcurrencyDrift(detail: string): boolean {
	if (!detail.startsWith(PRESET_DRIFT)) return false
	return detail
		.slice(PRESET_DRIFT.length)
		.split('; ')
		.every((d) => d === RELEASE_CANCELS_PUBLISH || d === RELEASE_NO_SUPERSEDE)
}

/**
 * Is this GitHub Actions finding only the deny-list gate (#1129)? Then the fix
 * swaps that one line in ci.yml instead of regenerating the file.
 */
export function onlyGateDenyListDrift(detail: string): boolean {
	if (!detail.startsWith(PRESET_DRIFT)) return false
	return detail
		.slice(PRESET_DRIFT.length)
		.split('; ')
		.every((d) => d === GATE_DENY_LIST)
}

/**
 * @param preset the ci.yml this repo's generator would render right now, or null
 * for a language whose CI generator isn't wired up. Supplied by the caller
 * rather than rendered here: the JS preset needs a ProjectConfig and the Swift
 * one needs Package.swift, neither of which belongs in a base check.
 */
export async function checkGitHubActions(
	dir: string,
	preset: string | null = null,
	/** The release.yml the generator would render, or null when this repo releases nothing. */
	presetRelease: string | null = null
): Promise<CheckResult> {
	const workflowsDir = path.join(dir, '.github', 'workflows')
	if (!(await fs.pathExists(workflowsDir))) {
		return {
			check: 'GitHub Actions',
			status: 'optional-missing',
			detail: 'no .github/workflows/',
			hint: 'Run `npx @rtorcato/repo-tooling setup` to scaffold a CI workflow',
		}
	}

	try {
		const files = await fs.readdir(workflowsDir)
		const workflows = files.filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'))
		if (workflows.length === 0) {
			return {
				check: 'GitHub Actions',
				status: 'optional-missing',
				detail: '.github/workflows/ is empty',
				hint: 'Add a workflow file (e.g. ci.yml) under .github/workflows/',
			}
		}

		// "A workflow exists" said nothing about whether it still matches the preset,
		// so doctor reported ok on a ci.yml that had drifted arbitrarily far — the
		// blind half of #349/#340. Compare action pins rather than the whole file: a
		// consuming repo is *expected* to add jobs and steps, so a byte diff is noise
		// on every customized repo, while a pin major that disagrees with the preset
		// is exactly the drift that loops (a bump here, a sync there, forever).
		const read = async (f: string) => {
			const p = path.join(workflowsDir, f)
			return (await fs.pathExists(p)) ? await fs.readFile(p, 'utf-8') : null
		}
		const deltas: string[] = []
		let hint =
			'Run `npx @rtorcato/repo-tooling fix github-actions --diff` to see the delta before overwriting — a pin *ahead* of the preset means regenerating would downgrade it'
		/** Only the intersection is comparable — an action the preset never emits is the consumer's own business. */
		const pinDeltas = (file: string, actual: string, expected: string) => {
			const ours = actionPins(expected)
			for (const [action, major] of actionPins(actual)) {
				const want = ours.get(action)
				if (want && want !== major)
					deltas.push(`${file}: ${action}@v${major} (preset emits @v${want})`)
			}
		}
		const ci = preset ? await read('ci.yml') : null
		if (preset && ci !== null) {
			// The preset publishes from release.yml, never from CI (#753). Only a
			// semantic-release job moves; Changesets / Release Please stay (#775).
			const ciRelease = presetRelease ? semanticReleaseJob(ci) : null
			if (ciRelease) {
				deltas.push(
					`ci.yml: \`${ciRelease}\` publishes from CI (preset releases from release.yml, where a newer request supersedes a waiting one)`
				)
				// `fix github-actions` refuses on these (#775), so say what to do.
				const needs = migrateReleaseJob(ci, ciRelease)?.needs ?? []
				if (needs.length > 0) {
					hint = `Remove the \`needs.\` references from \`${ciRelease}\` — ${needs.join(', ')} — then run \`fix github-actions\`; release.yml has no other job to read them from`
				}
			}
			// The gate is the one check protection requires (#816); without it, a
			// matrix change strands PRs on a check that never reports.
			if (workflowJobs(preset).has(CI_GATE_JOB) && !workflowJobs(ci).has(CI_GATE_JOB)) {
				deltas.push(
					`ci.yml: no \`${CI_GATE_JOB}\` gate job (preset gates every job behind it, and branch protection requires only \`${CI_GATE_JOB}\`)`
				)
			}
			// A gate from before #1127 lets an `abandoned` job through (#1129).
			if (workflowJobs(preset).has(CI_GATE_JOB) && hasDenyListGate(ci)) {
				// Alone, the fix is one line; say so rather than the default regenerate warning.
				if (deltas.length === 0) {
					hint =
						'Run `npx @rtorcato/repo-tooling fix github-actions`: for this finding alone it replaces just the gate line and leaves the rest of ci.yml as it is'
				}
				deltas.push(GATE_DENY_LIST)
			}
			// The preset renders it only for a Changesets repo (#968).
			if (workflowJobs(preset).has(CHANGESET_JOB) && !workflowJobs(ci).has(CHANGESET_JOB)) {
				deltas.push(
					`ci.yml: no \`${CHANGESET_JOB}\` job (preset fails a PR that changes published source without a changeset)`
				)
			}
			pinDeltas('ci.yml', ci, preset)
		}
		const release = presetRelease ? await read('release.yml') : null
		if (presetRelease?.includes('changesets/action') && release !== null) {
			// Changesets runs on every push, but only its gated job publishes, and
			// only once the Version Packages PR merges (#938).
			if (!isTwoJobChangesetsRelease(release)) {
				deltas.push(CHANGESETS_ONE_JOB)
				hint = CHANGESETS_HINT
			}
			pinDeltas('release.yml', release, presetRelease)
		} else if (presetRelease && release !== null) {
			// The preset releases on dispatch / milestone close only (#740).
			const pushJob = pushReleaseJob(release)
			if (pushJob) {
				deltas.push(
					`release.yml: \`${pushJob}\` publishes on push to main (preset releases on workflow_dispatch or a closed milestone)`
				)
			}
			// The preset cancels only while nothing is publishing (#790): a bare
			// `true` kills a release mid-publish, `false` leaves a stale waiting run
			// holding the group (#753).
			if (/^[ \t]*cancel-in-progress:[ \t]*true\b/m.test(release)) {
				deltas.push(RELEASE_CANCELS_PUBLISH)
			} else if (!/^[ \t]*cancel-in-progress:[ \t]*\$\{\{/m.test(release)) {
				deltas.push(RELEASE_NO_SUPERSEDE)
			}
			pinDeltas('release.yml', release, presetRelease)
		}
		if (deltas.length > 0) {
			return {
				check: 'GitHub Actions',
				status: 'drift',
				detail: `${PRESET_DRIFT}${deltas.join('; ')}`,
				hint,
			}
		}

		return {
			check: 'GitHub Actions',
			status: 'ok',
			detail: `${workflows.length} workflow${workflows.length === 1 ? '' : 's'} in .github/workflows/`,
		}
	} catch {
		return {
			check: 'GitHub Actions',
			status: 'optional-missing',
			detail: 'unable to read .github/workflows/',
		}
	}
}

/** The text of the workflow's safe-tier step (id: merge), up to the next step. */
function mergeStep(workflow: string): string {
	const start = workflow.indexOf('        id: merge')
	const end = workflow.indexOf('\n      # ', start)
	return start < 0 ? '' : workflow.slice(start, end < 0 ? undefined : end)
}

export async function checkDependabot(dir: string): Promise<CheckResult> {
	// GitHub lists security updates as not supported for bun (#1185), and its
	// dependency graph reads no Bun lockfile, so alerts see package.json alone (#1199).
	const bunNote =
		(await detectPackageManagerIn(dir)) === 'bun'
			? ' — Dependabot opens no security-update PRs for bun, only version updates, and GitHub does not read bun.lock, so alerts miss transitive dependencies: run `bun audit`, and act on alerts by hand'
			: ''
	for (const candidate of DEPENDABOT_CONFIG_PATHS) {
		const candidatePath = path.join(dir, candidate)
		if (await fs.pathExists(candidatePath)) {
			// The canonical standard (apps/docs/docs/guides/dependabot-strategy.md) is
			// the safe-tier + major-tier grouping plus the auto-merge workflow that
			// depends on it. Flag any config that predates it so `fix dependabot` can
			// bring the pair up to standard.
			const content = await fs.readFile(candidatePath, 'utf8')
			const deltas = dependabotConfigDeltas(
				content,
				await dependabotEcosystemFor(dir),
				await detectContainerEcosystems(dir)
			)
			const automergePath = path.join(dir, '.github', 'workflows', 'dependabot-automerge.yml')
			let behind: string[] = []
			if (await fs.pathExists(automergePath)) {
				// Pre-#423 workflows gated on the semver type alone, so production
				// bumps of a published package merged with nobody in the loop. The
				// canonical gate also requires the dev-minor group.
				const automerge = await fs.readFile(automergePath, 'utf8')
				if (!automerge.includes("dependency-group == 'dev-minor'")) {
					deltas.push('auto-merge workflow merges production bumps (missing dev-minor group gate)')
				}
				// #458: the group gate alone lets peerDependencies through, because
				// Dependabot files a package that is both dev and peer under
				// "development". The canonical workflow re-checks the names against the
				// manifests; a workflow without that step is the #423 hole reopened.
				if (!automerge.includes("steps.gate.outputs.safe == 'true'")) {
					deltas.push(
						'auto-merge workflow trusts the dev-minor group name (missing peerDependencies check)'
					)
				}
				// #452: a repo that took the #423 pair has CI action bumps waiting on a
				// human for no benefit — they reach no consumer. Drift in the
				// convenience direction, not the safety one, but still drift.
				if (!automerge.includes("package-ecosystem == 'github-actions'")) {
					deltas.push('auto-merge workflow leaves CI action bumps to a human')
				}
				// #694: a declined PR used to get only a log notice — no assignee, no
				// comment — and could sit green and ownerless indefinitely.
				if (!automerge.includes("steps.merge.outcome == 'skipped'")) {
					deltas.push('auto-merge workflow leaves declined PRs with no owner')
				}
				// #746: the configured mode (`rules.dependabot.onPr`) decides what the
				// safe tier does. Compare that one step, not the whole file, so a
				// repo's own edits elsewhere are not drift.
				const expected = await dependabotAutomergeWorkflowFor(dir)
				if (mergeStep(automerge) !== mergeStep(expected)) {
					deltas.push('auto-merge workflow does not match rules.dependabot.onPr')
				}
				// #886: `fix dependabot` keeps a SHA pin rather than trade it for the
				// preset's mutable tag, so a pin behind the preset is reported here
				// instead, for Dependabot (or a hand re-pin) to move.
				behind = behindShaPins(expected, automerge)
				if (behind.length > 0) {
					deltas.push(`auto-merge workflow SHA pins behind the preset: ${behind.join(', ')}`)
				}
				// #819: label mode never writes repo contents, so a `contents: write`
				// grant left over from before it is surplus token scope.
				if (!/contents: write/.test(expected) && /^\s*contents:\s*write\b/m.test(automerge)) {
					deltas.push('label-mode auto-merge workflow grants surplus contents: write')
				}
			} else {
				deltas.push('missing dependabot-automerge workflow')
			}
			// Repo-local `ignore:` rules aren't drift — they're deliberate, and the
			// canonical config has no way to express them. Report them anyway so the
			// reason `fix dependabot` refuses is visible before anyone runs it (#422).
			const ignored = dependabotIgnoreRules(content)
			const ignoreNote =
				ignored.length === 0
					? ''
					: ` — ${ignored.length} local \`ignore:\` rule(s) the canonical config cannot express (${ignored.join(', ')}); \`fix dependabot\` refuses rather than drop them`
			if (deltas.length > 0) {
				return {
					check: 'Dependabot',
					status: 'drift',
					detail: `${candidate} drifts from canonical (${deltas.join('; ')})${ignoreNote}${bunNote}`,
					hint:
						ignored.length > 0
							? 'Run `npx @rtorcato/repo-tooling fix dependabot --diff` — it will refuse until the `ignore:` block is dealt with by hand'
							: behind.length === deltas.length
								? "Merge Dependabot's github-actions bump, or re-pin each action to a commit of the preset's major by hand. `fix dependabot` keeps SHA pins, so it won't change them"
								: 'Run `npx @rtorcato/repo-tooling fix dependabot` to apply the canonical grouping + auto-merge workflow',
				}
			}
			return {
				check: 'Dependabot',
				status: 'ok',
				detail: `${candidate} + auto-merge workflow${ignoreNote}${bunNote}`,
			}
		}
	}
	for (const candidate of [
		'renovate.json',
		'renovate.json5',
		'.github/renovate.json',
		'.github/renovate.json5',
		'.renovaterc',
		'.renovaterc.json',
	]) {
		if (await fs.pathExists(path.join(dir, candidate))) {
			return {
				check: 'Dependabot',
				status: 'ok',
				detail: `${candidate} found (Renovate)`,
			}
		}
	}
	return {
		check: 'Dependabot',
		status: 'optional-missing',
		detail: `no Dependabot or Renovate config${bunNote}`,
		hint: 'Run `npx @rtorcato/repo-tooling fix dependabot` (or `fix renovate`) to scaffold weekly dep updates',
	}
}

/**
 * `languages` is the detected module's `codeqlLanguages`. An empty list means
 * CodeQL ships no analyzer for this language at all (Perl, #289) — reporting it
 * as missing would send the user to `fix codeql`, whose generator correctly
 * writes nothing for an empty matrix, so they'd get a silent no-op and a check
 * that never goes green.
 */
export async function checkCodeQL(dir: string, languages: readonly string[]): Promise<CheckResult> {
	if (languages.length === 0) {
		return {
			check: 'CodeQL',
			status: 'ok',
			detail: 'not applicable — CodeQL has no analyzer for this language',
		}
	}

	const workflowsDir = path.join(dir, '.github', 'workflows')
	if (!(await fs.pathExists(workflowsDir))) {
		return {
			check: 'CodeQL',
			status: 'optional-missing',
			detail: 'no .github/workflows/',
			hint: 'Run `npx @rtorcato/repo-tooling fix codeql` to scaffold CodeQL security scanning',
		}
	}
	// A workflow that names its languages must cover every one the repo has: a
	// `package.json` beside a `go.mod` is two languages, and a matrix of one
	// still reports green while the other goes unscanned (#1142).
	let found: Awaited<ReturnType<typeof findCodeQLWorkflow>> = null
	try {
		found = await findCodeQLWorkflow(dir)
	} catch {
		// fall through to optional-missing
	}
	if (found) {
		const file = path.basename(found.file)
		const missing = missingCodeQLLanguages(found.content, languages)
		if (missing.length > 0) {
			return {
				check: 'CodeQL',
				status: 'drift',
				detail: `${file} does not scan ${missing.join(', ')}`,
				hint: 'Run `npx @rtorcato/repo-tooling fix codeql` to add the missing language(s) to the matrix; the languages already there stay',
			}
		}
		return {
			check: 'CodeQL',
			status: 'ok',
			detail: /^codeql\.ya?ml$/.test(file)
				? `.github/workflows/${file} found`
				: `codeql-action referenced in ${file}`,
		}
	}
	return {
		check: 'CodeQL',
		status: 'optional-missing',
		detail: 'no codeql workflow found',
		hint: 'Run `npx @rtorcato/repo-tooling fix codeql` to scaffold CodeQL security scanning',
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
 * Every CI file's text pooled, since a repo may lint in one workflow and test in
 * another, or null when it has none. Comment lines are dropped, so a comment
 * that names a command doesn't count as running it.
 */
export async function readCiText(dir: string): Promise<string | null> {
	const files = await ciFiles(dir)
	if (files.length === 0) return null
	const contents = await Promise.all(files.map((f) => fs.readFile(path.join(dir, f), 'utf-8')))
	return contents.join('\n').replace(/^\s*#.*$/gm, '')
}

const PINNED_SHA = /^[0-9a-f]{40}$/
const STEP_USES = /^\s*-?\s*uses:\s*['"]?([^'"\s#]+)/

export const ACTION_PINS_CHECK = 'Action pins'

/**
 * How many third-party `uses:` in `.github/workflows/` pin a commit SHA, and
 * which don't, as `file:line (ref)`. Null when there is no workflows directory.
 * Local actions (`./…`) and `docker://` images are out of scope.
 */
export async function readActionPins(
	dir: string
): Promise<{ pinned: number; unpinned: string[] } | null> {
	const workflowsDir = path.join(dir, '.github', 'workflows')
	if (!(await fs.pathExists(workflowsDir))) return null

	const files = (await fs.readdir(workflowsDir))
		.filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'))
		.sort()
	let pinned = 0
	const unpinned: string[] = []
	for (const file of files) {
		const lines = (await fs.readFile(path.join(workflowsDir, file), 'utf-8')).split('\n')
		for (const [i, line] of lines.entries()) {
			const ref = STEP_USES.exec(line)?.[1]
			if (!ref || ref.startsWith('./') || ref.startsWith('docker://')) continue
			const at = ref.lastIndexOf('@')
			if (at > 0 && PINNED_SHA.test(ref.slice(at + 1))) pinned++
			else unpinned.push(`${file}:${i + 1} (${ref})`)
		}
	}
	return { pinned, unpinned }
}

/**
 * Every third-party action pinned to a commit SHA (#985's rule, for repos the
 * generator didn't write). A tag can be moved to point at other code; a SHA
 * can't.
 */
export async function checkActionPins(dir: string): Promise<CheckResult> {
	const check = ACTION_PINS_CHECK
	const pins = await readActionPins(dir)
	if (!pins) return { check, status: 'ok', detail: 'not applicable — no .github/workflows/' }

	const { pinned, unpinned } = pins
	if (unpinned.length > 0) {
		return {
			check,
			status: 'drift',
			detail: `actions not pinned to a commit SHA: ${unpinned.join(', ')}`,
			hint: "`fix action-pins` re-pins every workflow from repo-tooling's table. Pin anything it doesn't list to its tag's commit SHA with a `# vX.Y.Z` comment (Dependabot keeps those current)",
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

export const REUSABLE_PINS_CHECK = 'Reusable workflow pins'

/** A `uses:` value on one line, quoted or bare, up to a comment or the end. */
const USES_LINE = /^\s*(?:-\s*)?uses:\s*(['"]?)([^\s'"#]+)\1/
/** A call to one of repo-tooling's reusable workflows; group 1 is the ref, if any. */
const REPO_TOOLING_REUSABLE = /^rtorcato\/repo-tooling\/\.github\/workflows\/[^@]+(?:@(.*))?$/i
const FULL_SHA = /^[0-9a-f]{40}$/i

/**
 * Every call to a repo-tooling reusable workflow pins a full commit SHA (#1038).
 * A branch (`@main`) or a tag can move, so one repo-tooling change would run in
 * every consumer's CI, release jobs included. A short SHA is refused too: GitHub
 * rejects it for `uses:`, and it is not the immutable form Dependabot keeps.
 * Comment lines run nothing, so they are skipped.
 */
export async function checkReusableWorkflowPins(dir: string): Promise<CheckResult> {
	const workflowsDir = path.join(dir, '.github', 'workflows')
	let files: string[] = []
	try {
		files = (await fs.readdir(workflowsDir)).filter((f) => /\.ya?ml$/.test(f)).sort()
	} catch {
		// No workflows directory: nothing calls a reusable workflow.
	}
	let pinned = 0
	const unpinned: string[] = []
	for (const f of files) {
		const content = await fs.readFile(path.join(workflowsDir, f), 'utf-8')
		content.split('\n').forEach((line, i) => {
			if (line.trimStart().startsWith('#')) return
			const target = USES_LINE.exec(line)?.[2]
			if (!target) return
			const ref = REPO_TOOLING_REUSABLE.exec(target)
			if (!ref) return
			if (ref[1] && FULL_SHA.test(ref[1])) pinned++
			else unpinned.push(`${f}:${i + 1} (${ref[1] ? `@${ref[1]}` : 'no ref'})`)
		})
	}
	if (unpinned.length > 0) {
		return {
			check: REUSABLE_PINS_CHECK,
			status: 'drift',
			detail: `repo-tooling reusable workflow not pinned to a full commit SHA: ${unpinned.join(', ')}`,
			hint: "Pin each call to a full 40-character commit SHA with a version comment, e.g. `uses: rtorcato/repo-tooling/.github/workflows/js-ci.yml@<full sha> # vX.Y.Z`. A branch or tag can move, so one repo-tooling change would run in this repo's CI. Dependabot (github-actions) keeps the SHA current",
		}
	}
	return {
		check: REUSABLE_PINS_CHECK,
		status: 'ok',
		detail:
			pinned > 0
				? `${pinned} repo-tooling reusable workflow call${pinned === 1 ? '' : 's'} pinned to a full commit SHA`
				: 'not applicable — no workflow calls a repo-tooling reusable workflow',
	}
}

export const DOCS_CHECK = 'Docs check'

/**
 * A PR docs-drift gate is wired up (#1060): a job calls `docs-check.yml`, or
 * `js-ci.yml` with `docs-check: true`. Offline, reads workflow files only.
 * `optional-missing` rather than drift while repos adopt it; a caller whose
 * `pull_request.types` lacks `labeled` is flagged because the `no-docs-needed`
 * label would never re-run the check.
 */
export async function checkDocsCheck(dir: string): Promise<CheckResult> {
	const hasDocs =
		(await fs.pathExists(path.join(dir, 'README.md'))) ||
		(await fs.pathExists(path.join(dir, 'docs'))) ||
		(await fs.pathExists(path.join(dir, 'apps', 'docs')))
	if (!hasDocs) {
		return {
			check: DOCS_CHECK,
			status: 'ok',
			detail: 'not applicable — no README or docs directory',
		}
	}
	const workflowsDir = path.join(dir, '.github', 'workflows')
	let files: string[] = []
	try {
		files = (await fs.readdir(workflowsDir)).filter((f) => /\.ya?ml$/.test(f)).sort()
	} catch {
		// No workflows: nothing wires the check.
	}
	for (const f of files) {
		const content = (await fs.readFile(path.join(workflowsDir, f), 'utf-8'))
			.split('\n')
			.filter((l) => !l.trimStart().startsWith('#'))
			.join('\n')
		const standalone =
			/uses:\s*['"]?rtorcato\/repo-tooling\/\.github\/workflows\/docs-check\.yml/i.test(content)
		const viaJsCi =
			/uses:\s*['"]?rtorcato\/repo-tooling\/\.github\/workflows\/js-ci\.yml/i.test(content) &&
			/^\s*docs-check:\s*['"]?true['"]?\s*$/m.test(content)
		if (!standalone && !viaJsCi) continue
		if (!/\blabeled\b/.test(content)) {
			return {
				check: DOCS_CHECK,
				status: 'optional-missing',
				detail: `${f} runs the docs check but its pull_request types lack \`labeled\``,
				hint: 'Add `labeled, unlabeled, edited` to `on.pull_request.types` so adding the no-docs-needed label (or its reason) re-runs the check',
			}
		}
		return { check: DOCS_CHECK, status: 'ok', detail: `${f} runs the PR docs check` }
	}
	return {
		check: DOCS_CHECK,
		status: 'optional-missing',
		detail: 'no PR docs check (a feature, export, CLI or skill change can merge without docs)',
		hint: 'Call rtorcato/repo-tooling/.github/workflows/docs-check.yml@<full sha> from a PR job, or set `docs-check: true` on js-ci.yml, and add the job to your `ci` gate',
	}
}

export const CI_PERMISSIONS_CHECK = 'CI token permissions'

/**
 * The jobs of a generated ci.yml (it has the `check-skip` job) that run with the
 * repo's default `GITHUB_TOKEN`: no top-level `permissions:` and none of their
 * own (#1123). Empty for a hand-written workflow.
 */
export function jobsOnDefaultToken(yaml: string): [id: string, body: string][] {
	if (/^permissions:/m.test(yaml)) return []
	const jobs = workflowJobs(yaml)
	if (!jobs.has('check-skip')) return []
	return [...jobs].filter(([, body]) => {
		// The job's own keys sit at the indent of its first line; a deeper
		// `permissions:` is a step input, not the job's grant.
		const indent = /^([ \t]+)[^\s#]/m.exec(body)?.[1] ?? ''
		return !new RegExp(`^${indent}permissions:`, 'm').test(body)
	})
}

/** A generated ci.yml limits its token, which `doctor` otherwise never notices (#1123). */
export async function checkCiPermissions(dir: string): Promise<CheckResult> {
	const check = CI_PERMISSIONS_CHECK
	let ci = ''
	try {
		ci = await fs.readFile(path.join(dir, '.github', 'workflows', 'ci.yml'), 'utf-8')
	} catch {
		// No ci.yml: nothing to limit.
	}
	const jobs = jobsOnDefaultToken(ci).map(([id]) => `\`${id}\``)
	if (jobs.length === 0) {
		return { check, status: 'ok', detail: 'no generated ci.yml job inherits the default token' }
	}
	return {
		check,
		status: 'drift',
		detail: `ci.yml has no top-level \`permissions:\`, so ${jobs.join(', ')} ${jobs.length === 1 ? 'gets' : 'get'} the repo's default GITHUB_TOKEN`,
		hint: 'Run `npx @rtorcato/repo-tooling fix ci-permissions` to add `permissions: contents: read` above `jobs:` without touching your jobs. A job that writes needs its own `permissions:`',
	}
}

export async function checkAiSetup(dir: string): Promise<CheckResult> {
	// Consider AI setup present if one of the block-managed files carries the
	// agent block or the Claude skill is installed — the markers `fix ai` writes.
	let blockFile: string | null = null
	const stale: string[] = []
	const unmanaged: string[] = []
	for (const rel of ['AGENTS.md', 'CLAUDE.md', path.join('.github', 'copilot-instructions.md')]) {
		const filepath = path.join(dir, rel)
		if (!(await fs.pathExists(filepath))) continue
		const content = await fs.readFile(filepath, 'utf8')
		if (!content.includes(BLOCK_START)) {
			unmanaged.push(rel)
			continue
		}
		blockFile ??= rel
		if (hasStaleAgentBlock(content)) stale.push(rel)
	}
	const hasSkill = await fs.pathExists(
		path.join(dir, '.claude', 'skills', 'repo-tooling', 'SKILL.md')
	)
	// Flat files from older releases, which Claude Code doesn't load (#823).
	const flatSkill = hasSkill
		? undefined
		: ['repo-tooling.md', 'js-tooling.md'].find((f) =>
				fs.pathExistsSync(path.join(dir, '.claude', 'skills', f))
			)
	if (stale.length > 0) {
		return {
			check: 'AI setup',
			status: 'drift',
			detail: `${stale.join(', ')} still point agents at the dead \`js-tooling\` package/bin`,
			hint: 'Run `npx @rtorcato/repo-tooling fix ai` to refresh the agent instructions in place',
		}
	}
	if (flatSkill) {
		return {
			check: 'AI setup',
			status: 'optional-missing',
			detail: `.claude/skills/${flatSkill} is a flat file, which Claude Code doesn't load as a skill`,
			hint: 'Run `npx @rtorcato/repo-tooling fix claude-skill` to move it to .claude/skills/repo-tooling/SKILL.md',
		}
	}
	if (blockFile || hasSkill) {
		return {
			check: 'AI setup',
			status: 'ok',
			detail: blockFile ? `${blockFile} has the agent block` : '.claude skill installed',
		}
	}
	if (unmanaged.length > 0) {
		return {
			check: 'AI setup',
			status: 'optional-missing',
			detail: `${unmanaged.join(', ')} present but carry no repo-tooling agent block`,
			hint: 'Run `npx @rtorcato/repo-tooling fix ai` to add the agent block in place (existing content is kept)',
		}
	}
	return {
		check: 'AI setup',
		status: 'optional-missing',
		detail: 'no AI agent files (AGENTS.md, CLAUDE.md, Cursor/Copilot rules, Claude skill)',
		hint: 'Run `npx @rtorcato/repo-tooling fix ai` to scaffold agent rules for every AI tool',
	}
}

/**
 * The MCP servers this repo's workflow assumes — `mcp.recommended` in
 * `.repo-tooling.json` (#534). Informational in the strongest sense: it reports
 * which recommended names the repo-scoped `.mcp.json` does not declare, and
 * stops there.
 *
 * Never `drift`, never a CI failure, and deliberately no fixer — MCP servers
 * execute code, so installing one from committed repo config would be an install
 * directive rather than a recommendation. `.mcp.json` carries Claude Code's own
 * first-use consent prompt; that is where the decision belongs.
 *
 * User-scoped MCP config is not probed at all. It is machine-private, and a
 * server configured there is none of this repo's business.
 */
export async function checkRecommendedMcp(
	dir: string,
	recommended: McpRecommendation[]
): Promise<CheckResult> {
	const check = 'Recommended MCP'
	// Absent, malformed or unreadable all mean the same thing here — nothing is
	// declared — and none of them is worth its own finding on an advisory check.
	const declared = await fs
		.readJson(path.join(dir, '.mcp.json'))
		.then((raw: { mcpServers?: Record<string, unknown> }) => Object.keys(raw?.mcpServers ?? {}))
		.catch(() => [] as string[])

	const absent = recommended.filter((entry) => !declared.includes(entry.name))
	if (absent.length === 0) {
		return {
			check,
			status: 'ok',
			detail: `.mcp.json declares all ${recommended.length} recommended server(s): ${recommended.map((e) => e.name).join(', ')}`,
		}
	}
	return {
		check,
		status: 'optional-missing',
		detail: absent.map((e) => `${e.name} (${e.importance}) — ${e.why}`).join('; '),
		hint: 'Advisory only. Add what you want to `.mcp.json` by hand; nothing here installs or enables an MCP server.',
	}
}

/**
 * Conventional Commits is a repo convention, not a JavaScript one — the config
 * file is the same in any repo that has node available to run commitlint, so
 * the spec lives here rather than in the JS module's FILE_CHECKS (#309).
 */
export const COMMITLINT_FILE_CHECK: FileCheck = {
	check: 'Commitlint',
	candidates: ['commitlint.config.js', 'commitlint.config.mjs', 'commitlint.config.cjs'],
	expected: 'exports "@rtorcato/repo-tooling/commitlint/config"',
	matcher: /@rtorcato\/(?:js|repo)-tooling\/commitlint\/config/,
	optional: true,
}

/**
 * How one language wires git hooks (#309). Hooks and a pre-push gate are repo
 * concerns — the *evidence* differs per language, the requirement doesn't — so
 * the check bodies live here and each module supplies the shape.
 */
export interface GitHooksProfile {
	/** Committed hooks directory this language's tooling installs into. */
	dir: string
	/**
	 * Committed wiring that makes git run the hooks on a fresh clone, or null
	 * when the language has none. Swift points git at `.githooks` with
	 * `core.hooksPath` — per-clone local config, not repo drift — so it passes
	 * null rather than making doctor fail CI on an unconfigured checkout.
	 */
	install: { present: boolean; label: string } | null
	/** The gate a pre-push hook must run — and what the check greps for. */
	verifyCommand: string
	/** Another spelling of the gate that the check also passes. */
	alsoAccepts?: string
	/** `fix` target that scaffolds/aligns the hooks. */
	fixTarget: string
}

/**
 * True when a shell hook has an uncommented line matching `pattern`. A
 * commented-out line (e.g. `# pnpm verify`) doesn't count — the command never
 * runs, so it isn't real wiring.
 */
export function hookHasUncommented(contents: string, pattern: RegExp): boolean {
	return contents.split('\n').some((line) => {
		const trimmed = line.trim()
		return trimmed.length > 0 && !trimmed.startsWith('#') && pattern.test(trimmed)
	})
}

/** `swift test` → /\bswift\s+test\b/, so extra whitespace in a hook still matches. */
function commandMatcher(command: string): RegExp {
	const escaped = command.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')
	return new RegExp(`\\b${escaped}\\b`)
}

export async function checkGitHooks(dir: string, p: GitHooksProfile): Promise<CheckResult> {
	const check = 'Git hooks'
	const hint = `Run \`npx @rtorcato/repo-tooling fix ${p.fixTarget}\` to enable git hooks`
	const hooksDir = await fs.pathExists(path.join(dir, p.dir))
	// With no committed install signal, the hooks directory itself is the whole
	// answer — there's no second half that can drift out of sync with it.
	const installed = p.install === null ? hooksDir : p.install.present

	if (hooksDir && installed) {
		return {
			check,
			status: 'ok',
			detail: p.install ? `${p.dir}/ and ${p.install.label} configured` : `${p.dir}/ found`,
		}
	}
	if (hooksDir || installed) {
		return {
			check,
			status: 'drift',
			detail: hooksDir
				? `${p.dir}/ exists but no ${p.install?.label}`
				: `${p.install?.label} set but no ${p.dir}/ directory`,
			hint: `${hint} (scaffolds both halves)`,
		}
	}
	return { check, status: 'optional-missing', detail: 'git hooks not configured', hint }
}

/**
 * The pre-push gate. Only asserts that the hook runs the language's verify
 * command — whether that command itself is well-formed is the language module's
 * business (JS keeps a `verify script` check for exactly that).
 */
export async function checkPrePushHook(dir: string, p: GitHooksProfile): Promise<CheckResult> {
	const check = 'Pre-push hook'
	if (!(await fs.pathExists(path.join(dir, p.dir)))) {
		return {
			check,
			status: 'optional-missing',
			detail: 'git hooks not configured',
			hint: `Run \`npx @rtorcato/repo-tooling fix ${p.fixTarget}\` to enable git hooks (includes pre-push)`,
		}
	}
	const hookPath = path.join(dir, p.dir, 'pre-push')
	if (!(await fs.pathExists(hookPath))) {
		return {
			check,
			status: 'optional-missing',
			detail: `no ${p.dir}/pre-push`,
			hint: `Run \`npx @rtorcato/repo-tooling fix ${p.fixTarget}\` to scaffold a pre-push hook that runs \`${p.verifyCommand}\``,
		}
	}
	const contents = await fs.readFile(hookPath, 'utf-8')
	const runs = [p.verifyCommand, p.alsoAccepts].find(
		(command) => command && hookHasUncommented(contents, commandMatcher(command))
	)
	if (runs) {
		return { check, status: 'ok', detail: `${p.dir}/pre-push runs \`${runs}\`` }
	}
	return {
		check,
		status: 'drift',
		detail: `${p.dir}/pre-push exists but does not run \`${p.verifyCommand}\``,
		hint: `Run \`npx @rtorcato/repo-tooling fix ${p.fixTarget}\` to align the hook with \`${p.verifyCommand}\``,
	}
}

/**
 * Who the README's badges are for. The language module decides: a private npm
 * package and a SwiftPM library disagree on whether npm badges would
 * 404, but "does the README carry status badges" is the same question either way.
 */
export type BadgeAudience = 'public' | 'private' | 'not-applicable'

export async function checkReadmeBadges(
	dir: string,
	audience: BadgeAudience,
	/** `fix` target that rebuilds the badge block, or null when the language has none. */
	fixTarget: string | null,
	/** The repo's own package name — only its badges can 404; others' resolve fine (#634). */
	name?: string
): Promise<CheckResult> {
	const check = 'README badges'
	const hint = fixTarget
		? `Run \`npx @rtorcato/repo-tooling fix ${fixTarget}\` to add CI/npm/license badges`
		: 'Add CI and license badges to README.md'
	const readmePath = path.join(dir, 'README.md')
	const readme = (await fs.pathExists(readmePath)) ? await fs.readFile(readmePath, 'utf8') : ''

	if (audience === 'private') {
		// Only a problem if a private/app repo carries badges that would 404.
		if (readme && hasPublicOnlyBadges(readme, name)) {
			return {
				check,
				status: 'drift',
				detail: 'README has npm badges but the package is private (they 404)',
				hint: fixTarget
					? `Run \`npx @rtorcato/repo-tooling fix ${fixTarget}\` to rebuild badges for a private repo`
					: 'Remove the npm badges — they 404 for a private package',
			}
		}
		return { check, status: 'ok', detail: 'not applicable (private package)' }
	}
	if (audience === 'not-applicable') {
		return { check, status: 'ok', detail: 'not applicable (no published exports)' }
	}

	const hasBadges =
		readme.includes(BADGE_START) || /img\.shields\.io|badge\.svg|badge\.fury\.io/.test(readme)
	if (hasBadges) {
		return { check, status: 'ok', detail: 'README carries status badges' }
	}
	return { check, status: 'optional-missing', detail: 'no status badges in README', hint }
}

export async function checkGitLabCI(dir: string): Promise<CheckResult> {
	for (const candidate of ['.gitlab-ci.yml', '.gitlab-ci.yaml']) {
		if (await fs.pathExists(path.join(dir, candidate))) {
			return {
				check: 'GitLab CI',
				status: 'ok',
				detail: `${candidate} found`,
			}
		}
	}
	return {
		check: 'GitLab CI',
		status: 'optional-missing',
		detail: 'no .gitlab-ci.yml',
		hint: 'Run `npx @rtorcato/repo-tooling fix gitlab-ci` to scaffold a starter GitLab pipeline',
	}
}
