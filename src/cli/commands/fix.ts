import path from 'node:path'
import os from 'node:os'
import chalk from 'chalk'
import { createPatch } from 'diff'
import fs, { setWriteRoot } from '../../base/safe-fs.js'
import inquirer from 'inquirer'
import { generateConfigs } from '../generators/index.js'
import { BIOME_CONFIG, biomeConfigNameFor } from '../generators/linting.js'
import {
	type Lockfile,
	LOCKFILE_NAME,
	readLockfile,
	updateLockfileConfig,
	writeLockfile,
} from '../utils/lockfile.js'
import { readEffectiveLockfile } from '../utils/extends.js'
import type { CheckResult } from './doctor.js'
import { runDoctor } from './doctor.js'
import { declinedInLock, getFixTargetForCheck, lockfilePatchForTarget } from './fix-targets.js'
import { ALL_FIXERS, fixersForLanguage } from './fixers-by-language.js'
import { computeFileList, PRESET_NAMES } from './setup-presets.js'
import { type Fixer, FixerAbort, type FixRiskLevel, type Pkg } from '../../base/fixers.js'
import { gitRoot } from '../../base/github-settings.js'
import { FIXERS, readPackageJson } from '../../languages/js/fixers.js'
import { detectAuditLanguage, isFreshDir } from '../utils/detect-language.js'

export interface FixOptions {
	directory?: string
	yes?: boolean
	dryRun?: boolean
	json?: boolean
	list?: boolean
	resync?: boolean
	diff?: boolean
}

/** @public Documented JSON shape (for-ai-agents.md); knip must not strip it. */
export type FixActionStatus = 'applied' | 'dry-run' | 'skipped' | 'already-ok' | 'unsupported'

export interface FixActionRecord {
	target: string | null
	check: string
	status: FixActionStatus
	doctorStatus: CheckResult['status']
	filesWritten: string[]
	lockfileConflict?: boolean
	/** Why a `skipped` action did not run. Always set when `status` is `skipped` (#1020). */
	reason?: string
}

/** @public Documented JSON shape (for-ai-agents.md); knip must not strip it. */
export interface FixJsonResult {
	directory: string
	target: string | null
	actions: FixActionRecord[]
}

export function getFixers(): Fixer[] {
	return ALL_FIXERS
}

async function ownOutputsPresent(targetDir: string, fixer: Fixer): Promise<boolean> {
	for (const out of fixer.probeOutputs ?? fixer.outputs) {
		// Outputs that reference a package.json field (e.g. "package.json (scripts.verify)")
		// can't be cheaply file-checked here; treat as present so we don't accidentally
		// re-run safe-merge fixers on every targeted invocation.
		if (out.includes('(')) return true
		if (await fs.pathExists(path.join(targetDir, out))) return true
	}
	return false
}

function findFixer(fixers: Fixer[], target: string): Fixer | undefined {
	const normalized = target.toLowerCase()
	return fixers.find((f) => f.target.toLowerCase() === normalized)
}

const LOCKFILE_DOCS_URL = 'https://docs.torcato.dev/repo-tooling/reference/repo-tooling-json'

/**
 * `fix lockfile` is what the docs tell every repo to run, but only the JS module
 * has a fixer by that name; Go, Python, Swift and Rust ship `<lang>-lockfile`
 * (#1144). Resolve the generic name to the detected language's own target, so
 * the documented command works wherever a lockfile fixer exists.
 */
function resolveLockfileAlias(fixers: Fixer[], language: string): Fixer | undefined {
	const target = getFixTargetForCheck('lockfile', language)
	return target ? findFixer(fixers, target) : undefined
}

/** Why `fix lockfile` has nothing to run on this language, and what to do instead. */
function noLockfileFixer(language: string): { message: string; hint: string } {
	const label = language === 'unknown' ? 'this' : language
	return {
		message:
			language === 'unknown'
				? 'fix lockfile: no lockfile fixer applies, because no project language was detected'
				: `fix lockfile: there is no lockfile fixer for ${label} repos (no preset to record)`,
		hint: `Write .repo-tooling.json by hand if you want one. See ${LOCKFILE_DOCS_URL}`,
	}
}

function findFixerForCheck(fixers: Fixer[], checkName: string): Fixer | undefined {
	return fixers.find((f) => f.appliesTo.includes(checkName))
}

function logTargets(fixers: Fixer[]) {
	console.log(chalk.gray('Available fix targets:'))
	for (const f of fixers) {
		console.log(`  ${chalk.green('●')} ${chalk.bold(f.target)}: ${chalk.gray(f.description)}`)
	}
}

export interface FixerSummary {
	target: string
	description: string
	appliesTo: string[]
	outputs: string[]
	riskLevel: FixRiskLevel
	canFixDrift: boolean
}

export function listFixers(): FixerSummary[] {
	return ALL_FIXERS.map((f) => ({
		target: f.target,
		description: f.description,
		appliesTo: f.appliesTo,
		outputs: f.outputs,
		riskLevel: f.riskLevel ?? 'destructive',
		canFixDrift: f.canFixDrift ?? false,
	}))
}

/** `fix --list` and `list` (#828): both read the registry, never a hand-kept copy. */
export function printFixTargets(json: boolean, { legacyTools = false } = {}): void {
	const summary = listFixers()
	if (json) {
		// ponytail: `tools` is the shape `list --json` emitted before #828, kept so
		// existing readers don't break; drop it in the next major.
		const tools = summary.map((f) => ({
			name: f.target,
			description: f.description,
			exports: [],
			fixTarget: f.target,
		}))
		console.log(JSON.stringify({ targets: summary, ...(legacyTools && { tools }) }, null, 2))
		return
	}
	console.log(chalk.cyan('\n🔧 Registered fix targets:\n'))
	for (const f of summary) {
		console.log(`  ${chalk.green('●')} ${chalk.bold(f.target)}`)
		console.log(`     ${chalk.gray(f.description)}`)
		console.log(
			`     ${chalk.dim(`risk=${f.riskLevel}, drift=${f.canFixDrift ? 'yes' : 'no'}, outputs=${f.outputs.join(', ')}`)}`
		)
	}
	console.log()
}

// Fixer outputs sometimes carry annotations like
// "package.json (lint-staged field)" — strip them to get a usable filesystem path.
function outputToRelativePath(output: string): string {
	return output.split(' ')[0] ?? output
}

function shouldColorise(): boolean {
	// Respect NO_COLOR (https://no-color.org) and chalk's own detection.
	if (process.env.NO_COLOR && process.env.NO_COLOR !== '') return false
	return chalk.level > 0
}

function colorisePatch(patch: string): string {
	if (!shouldColorise()) return patch
	return patch
		.split('\n')
		.map((line) => {
			if (line.startsWith('+++') || line.startsWith('---')) return chalk.bold(line)
			if (line.startsWith('@@')) return chalk.cyan(line)
			if (line.startsWith('+')) return chalk.green(line)
			if (line.startsWith('-')) return chalk.red(line)
			return line
		})
		.join('\n')
}

interface PreviewEntry {
	path: string
	kind: 'create' | 'modify' | 'unchanged'
	patch: string | null
}

/**
 * Shadow-run a fixer in a temp copy of the target directory and return per-output
 * diffs. We copy the real target into tmp so fixers that read existing state
 * (e.g. husky reading package.json) still produce realistic output.
 */
async function previewFixer(
	fixer: Fixer,
	result: CheckResult,
	targetDir: string,
	pkg: Pkg,
	lock: Lockfile | null
): Promise<PreviewEntry[]> {
	// Pick a tmp root that is NOT inside targetDir. macOS sometimes hands us a
	// $TMPDIR that lives under the working dir (e.g. when the caller is itself
	// running inside a tempdir tree), which would make fs.copy fail with
	// "subdirectory of itself". Fall back to the parent of targetDir if so.
	const resolvedTarget = path.resolve(targetDir)
	let tmpRoot = path.resolve(os.tmpdir())
	if (tmpRoot === resolvedTarget || tmpRoot.startsWith(resolvedTarget + path.sep)) {
		tmpRoot = path.dirname(resolvedTarget)
	}
	const tmpDir = await fs.mkdtemp(path.join(tmpRoot, 'repo-tooling-fix-preview-'))
	// Under `-d packages/x` the copy keeps its place below a stand-in root, so a
	// fixer that writes at the repo root (#862) previews there too, at the same
	// relative path the real run reports.
	const realRoot = (await gitRoot(resolvedTarget)) ?? resolvedTarget
	const tmpPkg = path.join(tmpDir, path.relative(realRoot, resolvedTarget))
	try {
		await fs.copy(targetDir, tmpPkg, {
			filter: (src) => {
				const rel = path.relative(targetDir, src)
				if (!rel) return true
				const first = rel.split(path.sep)[0]
				// Skip large/derived dirs that fixers never touch — keeps preview fast on
				// big repos.
				return first !== 'node_modules' && first !== 'dist' && first !== 'build' && first !== '.git'
			},
		})
		// Fixers that write at the repo root need to see what is already there (#1114).
		const rootGithub = path.join(realRoot, '.github')
		if (tmpPkg !== tmpDir && (await fs.pathExists(rootGithub))) {
			await fs.copy(rootGithub, path.join(tmpDir, '.github'))
		}
		// assumeYes: a preview must never prompt.
		let written: string[]
		// The copy keeps the repo's symlinks, so guard the shadow run against the copy.
		const outerRoot = setWriteRoot(tmpDir)
		try {
			;({ filesWritten: written } = await fixer.run({
				targetDir: tmpPkg,
				pkg,
				result,
				lock,
				assumeYes: true,
				// Never the real repo root: the copy has no .git, but may sit inside one.
				root: tmpDir,
			}))
		} catch (err) {
			// A fixer that refuses has nothing to preview. Swallow it here rather than
			// reporting it twice — the real run happens moments later and its abort is
			// what the caller prints.
			if (!(err instanceof FixerAbort)) throw err
			return []
		} finally {
			setWriteRoot(outerRoot)
		}

		const previews: PreviewEntry[] = []
		const seen = new Set<string>()
		// Declared outputs miss globbed writes (apps/docs/**), so also take what the
		// shadow run reported writing.
		const candidates = [
			...fixer.outputs,
			...written.map((f) => (path.isAbsolute(f) ? path.relative(tmpPkg, f) : f)),
		]
		for (const output of candidates) {
			const rel = outputToRelativePath(output)
			const tmpPath = path.join(tmpPkg, rel)
			// `..` is fine up to the stand-in root, never past it.
			if (seen.has(rel) || path.relative(tmpDir, tmpPath).startsWith('..')) continue
			seen.add(rel)

			const realPath = path.join(targetDir, rel)
			const stat = await fs.stat(tmpPath).catch(() => null)
			if (!stat?.isFile()) continue

			const newContent = await fs.readFile(tmpPath, 'utf-8')
			const existed = await fs.pathExists(realPath)
			const oldContent = existed ? await fs.readFile(realPath, 'utf-8') : ''

			if (newContent === oldContent) {
				previews.push({ path: rel, kind: 'unchanged', patch: null })
				continue
			}
			const patch = createPatch(rel, oldContent, newContent, undefined, undefined, { context: 3 })
			previews.push({
				path: rel,
				kind: existed ? 'modify' : 'create',
				patch: colorisePatch(patch),
			})
		}
		return previews
	} finally {
		await fs.remove(tmpDir).catch(() => {
			// Best-effort cleanup; tmp dirs get GC'd by the OS eventually.
		})
	}
}

function printPreviews(previews: PreviewEntry[]): void {
	if (previews.length === 0) {
		console.log(chalk.gray('  (no preview available — fixer produced no recognisable outputs)'))
		return
	}
	for (const p of previews) {
		if (p.kind === 'unchanged') {
			console.log(chalk.gray(`  ${p.path} — unchanged`))
			continue
		}
		const label = p.kind === 'create' ? chalk.green('create') : chalk.yellow('modify')
		console.log(`  ${label} ${chalk.bold(p.path)}`)
		if (p.patch) {
			console.log(
				p.patch
					.split('\n')
					.map((l) => `    ${l}`)
					.join('\n')
			)
		}
	}
}

/**
 * What a fixer would actually change. Shadow-runs it like `--diff` does, except
 * for safe-add fixers: some of those write remote state or the home dir, so they
 * are never executed — and since they only create missing files, the declared
 * outputs that already exist are dropped instead.
 */
async function dryRunFiles(
	fixer: Fixer,
	result: CheckResult,
	targetDir: string,
	pkg: Pkg,
	lock: Lockfile | null
): Promise<string[]> {
	if ((fixer.riskLevel ?? 'destructive') === 'safe-add') {
		const missing: string[] = []
		for (const out of fixer.outputs) {
			if (!(await fs.pathExists(path.join(targetDir, outputToRelativePath(out))))) {
				missing.push(out)
			}
		}
		return missing
	}
	const previews = await previewFixer(fixer, result, targetDir, pkg, lock)
	return previews.filter((p) => p.kind !== 'unchanged').map((p) => p.path)
}

async function applyFixer(
	fixer: Fixer,
	result: CheckResult,
	targetDir: string,
	pkg: Pkg,
	lock: Lockfile | null,
	dryRun: boolean,
	silent: boolean,
	opts: { assumeYes: boolean }
): Promise<{ filesWritten: string[]; dryRun: boolean }> {
	if (dryRun) {
		const files = await dryRunFiles(fixer, result, targetDir, pkg, lock)
		if (!silent) {
			console.log(
				chalk.cyan(
					files.length > 0
						? `  [dry-run] would write: ${files.join(', ')}`
						: '  [dry-run] nothing to write'
				)
			)
		}
		return { filesWritten: files, dryRun: true }
	}
	const root = (await gitRoot(targetDir)) ?? targetDir
	const { filesWritten } = await fixer.run({ targetDir, pkg, result, lock, root, ...opts })
	if (!silent && filesWritten.length > 0) {
		console.log(chalk.green(`  ✅ wrote ${filesWritten.join(', ')}`))
	}
	// Auto-resync the lockfile when a fix changes a recorded choice.
	if (lock && fixer.target !== 'lockfile') {
		const patch = lockfilePatchForTarget(fixer.target, lock)
		if (patch) {
			const ok = await updateLockfileConfig(targetDir, patch)
			if (ok && !silent) {
				console.log(chalk.dim(`     ↻ ${LOCKFILE_NAME} updated to reflect the new choice`))
			}
		}
	}
	return { filesWritten, dryRun: false }
}

function promptMessageFor(
	fixer: Fixer,
	result: CheckResult
): { message: string; default: boolean } {
	const risk: FixRiskLevel = fixer.riskLevel ?? 'destructive'
	if (risk === 'safe-merge') {
		return { message: `${fixer.description} (existing fields preserved)?`, default: true }
	}
	if (risk === 'safe-add') {
		return { message: `${fixer.description}?`, default: true }
	}
	// destructive
	if (result.status === 'drift') {
		return {
			message: `⚠️  ${fixer.description} — overwrite existing file? user customizations will be lost`,
			default: false,
		}
	}
	return { message: `Apply ${fixer.description}?`, default: true }
}

async function confirmApply(
	fixer: Fixer,
	result: CheckResult,
	assumeYes: boolean,
	dryRun: boolean
): Promise<boolean> {
	// A dry run writes nothing, so there is nothing to confirm (#637).
	if (assumeYes || dryRun) return true
	// No TTY means no one can answer: inquirer would throw ExitPromptError. Treat it as "no".
	if (!process.stdin.isTTY) return false
	const { message, default: defaultValue } = promptMessageFor(fixer, result)
	const { confirm } = await inquirer.prompt([
		{ type: 'confirm', name: 'confirm', message, default: defaultValue },
	])
	return confirm === true
}

/**
 * A named fixer (or --resync) that needs a confirmation nobody can give must fail,
 * not print "skipped" and exit 0, which reads as "nothing to do" (#1004).
 */
function failNeedsConfirmation(name: string): never {
	console.error(
		chalk.red(`\n❌ ${name} needs confirmation: re-run with --yes (no TTY to prompt)\n`)
	)
	process.exit(1)
}

/** Why `confirmApply` said no: nobody to ask, or the answer was no (#1020). */
function declinedReason(): string {
	return process.stdin.isTTY
		? 'declined at the prompt'
		: 'needs confirmation and there is no TTY to prompt; re-run with --yes'
}

function recordFor(
	target: string | null,
	check: string,
	doctorStatus: CheckResult['status'],
	status: FixActionStatus,
	filesWritten: string[],
	lockfileConflict = false,
	reason?: string
): FixActionRecord {
	const base: FixActionRecord = { target, check, status, doctorStatus, filesWritten }
	if (lockfileConflict) base.lockfileConflict = true
	if (reason) base.reason = reason
	return base
}

export async function fixCommand(target: string | undefined, options: FixOptions = {}) {
	const targetDir = path.resolve(options.directory ?? process.cwd())
	// Every write below must land inside the repo, never through a committed symlink (#908).
	setWriteRoot((await gitRoot(targetDir)) ?? targetDir)
	const dryRun = options.dryRun === true
	const json = options.json === true
	// JSON mode implies --yes so prompts don't corrupt the output stream.
	const assumeYes = options.yes === true || json
	const silent = json
	// Diff preview is interactive-only — suppress in JSON mode.
	const showDiff = options.diff === true && !json

	if (options.list) {
		printFixTargets(json)
		return
	}

	if (options.resync) {
		if (target) {
			console.error(chalk.red('\n❌ --resync cannot be combined with a [target] argument\n'))
			process.exit(1)
		}
		const resyncLock = await readLockfile(targetDir)
		if (!resyncLock) {
			if (json) {
				console.log(
					JSON.stringify(
						{ directory: targetDir, error: 'no-lockfile', hint: 'run `fix lockfile` first' },
						null,
						2
					)
				)
			} else {
				console.error(
					chalk.red(
						`\n❌ No ${LOCKFILE_NAME} found — run \`fix lockfile\` first to record choices\n`
					)
				)
			}
			process.exit(1)
		}
		// The generator writes a lone biome.jsonc in place (#878), so name that, not biome.json (#882).
		const biomeFile = await biomeConfigNameFor(targetDir)
		const files = computeFileList(resyncLock.record.config).map((f) =>
			f === BIOME_CONFIG ? biomeFile : f
		)
		if (!silent) {
			console.log(
				chalk.cyan(`\n🔄 Resync from ${LOCKFILE_NAME} (${files.length} files in scope)\n`)
			)
		}
		if (dryRun) {
			if (json) {
				console.log(
					JSON.stringify({ directory: targetDir, mode: 'resync', dryRun: true, files }, null, 2)
				)
			} else {
				for (const f of files) console.log(chalk.cyan(`  [dry-run] would write: ${f}`))
				console.log()
			}
			return
		}
		if (!assumeYes && !process.stdin.isTTY) failNeedsConfirmation('fix --resync')
		if (!assumeYes) {
			const { confirm } = !process.stdin.isTTY
				? { confirm: false }
				: await inquirer.prompt([
						{
							type: 'confirm',
							name: 'confirm',
							message: `Re-scaffold ${files.length} file(s) from ${LOCKFILE_NAME}? Generators preserve existing customizations where possible, and an existing README.md is kept.`,
							default: false,
						},
					])
			if (!confirm) {
				console.log(chalk.gray('   skipped\n'))
				return
			}
		}
		await generateConfigs(resyncLock.record.config, targetDir)
		await writeLockfile(targetDir, resyncLock.record.config)
		if (json) {
			console.log(
				JSON.stringify({ directory: targetDir, mode: 'resync', dryRun: false, files }, null, 2)
			)
		} else {
			console.log(chalk.green(`  ✅ resynced ${files.length} file(s)\n`))
		}
		return
	}

	// Fixers align an existing project; they can't create one. On an empty dir the
	// bulk walk wrote tsconfig.json and release.config.mjs around a package.json
	// nothing scaffolds, and the stray files then hid the project from doctor (#827).
	// A named target still runs: that is the explicit override.
	if (!target && (await isFreshDir(targetDir))) {
		const hint = `run \`npx @rtorcato/repo-tooling setup --preset <${PRESET_NAMES.join('|')}>\` to scaffold the project first`
		if (json) {
			console.log(JSON.stringify({ directory: targetDir, error: 'no-project', hint }, null, 2))
		} else {
			console.error(chalk.red(`\n❌ ${targetDir} has no project to fix yet`))
			console.error(chalk.gray(`   ${hint}\n`))
		}
		process.exit(1)
	}

	const pkg = await readPackageJson(targetDir)
	// The base is merged in for reading (`rules.github`); no fixer writes it back (#947).
	const { lock } = await readEffectiveLockfile(targetDir)
	const language = await detectAuditLanguage(targetDir)
	const fixers = fixersForLanguage(language)
	const results = await runDoctor(targetDir)
	const actions: FixActionRecord[] = []

	const noteLockConflict = (check: string): boolean => {
		if (!lock) return false
		const conflict = declinedInLock(lock, check)
		if (conflict && !silent) {
			console.log(
				chalk.yellow(
					`  ⚠ ${LOCKFILE_NAME} says this tool was declined — applying anyway will update the lockfile to reflect the new choice.`
				)
			)
		}
		return conflict
	}

	const emitJson = (resolvedTarget: string | null) => {
		const payload: FixJsonResult = { directory: targetDir, target: resolvedTarget, actions }
		console.log(JSON.stringify(payload, null, 2))
	}

	if (target) {
		const lockfileAsked = target.toLowerCase() === 'lockfile'
		const direct = findFixer(fixers, target)
		const aliased = !direct && lockfileAsked ? resolveLockfileAlias(fixers, language) : undefined
		const fixer = direct ?? aliased
		if (aliased && !silent) {
			console.log(
				chalk.gray(`\n   fix lockfile → ${aliased.target} (the ${language} lockfile fixer)`)
			)
		}
		if (!fixer && lockfileAsked) {
			const { message, hint } = noLockfileFixer(language)
			if (json) {
				console.log(
					JSON.stringify(
						{ directory: targetDir, error: 'no-lockfile-fixer', target, language, hint },
						null,
						2
					)
				)
			} else {
				console.error(chalk.red(`\n❌ ${message}`))
				console.error(chalk.gray(`   ${hint}\n`))
			}
			process.exit(1)
		}
		if (!fixer) {
			if (json) {
				console.log(
					JSON.stringify(
						{
							directory: targetDir,
							error: 'unknown-target',
							target,
							available: FIXERS.map((f) => f.target),
						},
						null,
						2
					)
				)
				process.exit(1)
			}
			console.error(chalk.red(`\n❌ Unknown fix target: ${target}\n`))
			logTargets(fixers)
			console.log()
			process.exit(1)
		}
		// A fixer can cover several checks (e.g. husky covers Husky + lint-staged +
		// Husky pre-push). Pick the first that still needs work rather than the
		// first that merely matches — otherwise an `ok` check (Husky wired) masks a
		// sibling drift (pre-push not calling verify) and the fixer no-ops.
		const applicable = results.filter((r) => fixer.appliesTo.includes(r.check))
		const result =
			applicable.find((r) => r.status !== 'ok') ??
			applicable[0] ??
			({ check: fixer.appliesTo[0] ?? fixer.target, status: 'missing', detail: '' } as CheckResult)
		// A check that's `ok` because the lockfile records an opt-out should still be
		// fixable when the user explicitly targets it — treat it as optional-missing
		// so the override + lockfile resync paths run.
		const lockfileDemoted = lock !== null && declinedInLock(lock, result.check)
		// When multiple fixers share a check (e.g. dependabot + renovate both apply to
		// "Dependabot" deps-update coverage), the check can be `ok` from a sibling tool
		// while this fixer's own outputs are still absent. In that case, treat as missing
		// so the targeted scaffold runs.
		const fixerOutputsPresent = await ownOutputsPresent(targetDir, fixer)
		const effectiveResult: CheckResult =
			result.status === 'ok' && (lockfileDemoted || !fixerOutputsPresent)
				? { ...result, status: 'optional-missing' }
				: result
		if (effectiveResult.status === 'ok') {
			actions.push(recordFor(fixer.target, result.check, 'ok', 'already-ok', []))
			if (json) return emitJson(fixer.target)
			console.log(chalk.green(`\n✅ ${result.check} is already configured\n`))
			return
		}
		if (!silent) {
			console.log(
				chalk.cyan(
					`\n🔧 ${fixer.target} — ${chalk.bold(result.check)} is ${effectiveResult.status}\n`
				)
			)
		}
		const conflict = noteLockConflict(result.check)
		if (showDiff && (fixer.riskLevel ?? 'destructive') !== 'safe-add') {
			const previews = await previewFixer(fixer, effectiveResult, targetDir, pkg, lock)
			printPreviews(previews)
		}
		if (!assumeYes && !dryRun && !process.stdin.isTTY) failNeedsConfirmation(fixer.target)
		const ok = await confirmApply(fixer, effectiveResult, assumeYes, dryRun)
		if (!ok) {
			actions.push(
				recordFor(
					fixer.target,
					result.check,
					effectiveResult.status,
					'skipped',
					[],
					conflict,
					declinedReason()
				)
			)
			if (json) return emitJson(fixer.target)
			console.log(chalk.gray('   skipped\n'))
			return
		}
		// A targeted abort is fatal: the user named this fixer, so failing to run it
		// is the whole outcome of the command. The bulk loop below takes the other
		// branch and records a skip, since one refusal must not abandon the rest.
		const outcome = await applyFixer(fixer, effectiveResult, targetDir, pkg, lock, dryRun, silent, {
			assumeYes,
		}).catch((err: unknown) => {
			if (!(err instanceof FixerAbort)) throw err
			if (json) {
				console.log(
					JSON.stringify(
						{ directory: targetDir, target: fixer.target, error: err.code, hint: err.hint },
						null,
						2
					)
				)
			} else {
				console.error(chalk.red(`\n❌ ${fixer.target}: ${err.message}`))
				if (err.hint) console.error(chalk.gray(`   ${err.hint}\n`))
			}
			process.exit(1)
		})
		actions.push(
			recordFor(
				fixer.target,
				result.check,
				effectiveResult.status,
				outcome.dryRun ? 'dry-run' : 'applied',
				outcome.filesWritten,
				conflict
			)
		)
		if (json) return emitJson(fixer.target)
		console.log()
		return
	}

	// `declared` is a deviation the lockfile records on purpose (#558) — a bulk
	// fix must not "repair" it. A targeted `fix <target>` still can: naming the
	// fixer is the same explicit override the declined-in-lock path gets.
	const fixable = results.filter(
		(r) => r.status !== 'ok' && r.status !== 'declared' && r.status !== 'skipped'
	)
	if (fixable.length === 0) {
		if (json) return emitJson(null)
		console.log(chalk.green('\n✅ All checks pass — nothing to fix\n'))
		return
	}

	if (!silent) {
		console.log(chalk.cyan(`\n🔧 ${fixable.length} item(s) to address\n`))
	}

	let appliedCount = 0
	let skippedCount = 0
	let unsupportedCount = 0

	for (const result of fixable) {
		const fixer = findFixerForCheck(fixers, result.check)
		if (!fixer) {
			actions.push(recordFor(null, result.check, result.status, 'unsupported', []))
			if (!silent) console.log(chalk.gray(`  — ${result.check}: no fixer registered`))
			unsupportedCount++
			continue
		}
		if (!silent) {
			console.log(`  ${chalk.bold(result.check)} (${result.status}) → ${fixer.target}`)
		}
		// Opt-in only — `--yes` must not sweep in a fixer that writes outside the repo,
		// nor an optional tool: optional alternatives (Biome/ESLint/Prettier/Oxlint,
		// semantic-release/Changesets/Release Please) are mutually exclusive (#630).
		if (fixer.explicitOnly || result.status === 'optional-missing') {
			const why = `run \`fix ${fixer.target}\` explicitly`
			actions.push(recordFor(fixer.target, result.check, result.status, 'skipped', [], false, why))
			if (!silent) console.log(chalk.gray(`    skipped — ${why}`))
			skippedCount++
			continue
		}
		const conflict = noteLockConflict(result.check)
		if (showDiff && (fixer.riskLevel ?? 'destructive') !== 'safe-add') {
			const previews = await previewFixer(fixer, result, targetDir, pkg, lock)
			printPreviews(previews)
		}
		const ok = await confirmApply(fixer, result, assumeYes, dryRun)
		if (!ok) {
			const why = declinedReason()
			actions.push(
				recordFor(fixer.target, result.check, result.status, 'skipped', [], conflict, why)
			)
			if (!silent) console.log(chalk.gray(`    skipped — ${why}`))
			skippedCount++
			continue
		}
		// A fixer that refuses (e.g. dependabot, when the existing config carries
		// repo-local `ignore:` rules the template can't reproduce) is a skip, not a
		// crash — the remaining findings still deserve their fixers. The reason goes
		// to stderr so it survives `--json`. An unexpected error is skipped the same
		// way (#636): rethrowing it killed the walk mid-run with no JSON on stdout.
		let outcome: Awaited<ReturnType<typeof applyFixer>>
		try {
			outcome = await applyFixer(fixer, result, targetDir, pkg, lock, dryRun, silent, {
				assumeYes,
			})
		} catch (err) {
			const why = (err instanceof Error ? err.message : String(err)) || 'failed'
			actions.push(
				recordFor(fixer.target, result.check, result.status, 'skipped', [], conflict, why)
			)
			if (err instanceof FixerAbort) {
				console.error(chalk.red(`    refused — ${err.message}`))
				if (err.hint) console.error(chalk.gray(`    ${err.hint}`))
			} else {
				console.error(chalk.red(`    failed — ${err instanceof Error ? err.message : String(err)}`))
			}
			skippedCount++
			continue
		}
		actions.push(
			recordFor(
				fixer.target,
				result.check,
				result.status,
				outcome.dryRun ? 'dry-run' : 'applied',
				outcome.filesWritten,
				conflict
			)
		)
		appliedCount++
	}

	if (json) return emitJson(null)

	console.log()
	console.log(
		`  Summary: ${chalk.green(`${appliedCount} applied`)}, ${chalk.gray(`${skippedCount} skipped`)}, ${chalk.yellow(`${unsupportedCount} unsupported`)}\n`
	)
}
