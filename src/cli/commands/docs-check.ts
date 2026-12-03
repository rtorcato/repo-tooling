import chalk from 'chalk'
import {
	assertRefResolves,
	collectChanges,
	type DocsCheckMode,
	type DocsCheckResult,
	evaluateDocsCheck,
	readGeneratedApi,
} from '../../base/docs-check.js'

export interface DocsCheckOptions {
	directory: string
	base?: string
	head?: string
	title?: string
	body?: string
	labels?: string
	headRef?: string
	author?: string
	mode?: string
	json?: boolean
}

/**
 * `repo-tooling docs-check` (#1060): fail (or, in warn mode, annotate) a PR that
 * adds a feature, public export, CLI option or skill without touching the docs.
 * PR metadata comes from flags or the PR_* env vars the reusable workflow sets,
 * never from `${{ }}` in a script.
 */
export async function docsCheckCommand(options: DocsCheckOptions): Promise<void> {
	const env = process.env
	const base = options.base ?? env.DOCS_CHECK_BASE
	const head = options.head ?? env.DOCS_CHECK_HEAD ?? 'HEAD'
	if (!base) {
		console.error(chalk.red('docs-check needs --base <ref> (or DOCS_CHECK_BASE).'))
		process.exitCode = 2
		return
	}
	const mode = (options.mode ?? env.DOCS_CHECK_MODE ?? 'warn') as DocsCheckMode
	if (mode !== 'warn' && mode !== 'enforce') {
		console.error(chalk.red(`--mode must be "warn" or "enforce", got "${mode}".`))
		process.exitCode = 2
		return
	}
	let result: DocsCheckResult
	try {
		await assertRefResolves(options.directory, base, '--base')
		await assertRefResolves(options.directory, head, '--head')
	} catch (error) {
		// An unresolvable ref means the check never ran: fail closed under enforce.
		const message = (error as Error).message
		if (mode === 'enforce') {
			console.error(chalk.red(`docs-check: ${message}`))
			process.exitCode = 1
		} else {
			console.error(chalk.yellow(`docs-check: ${message}`))
			if (process.env.GITHUB_ACTIONS === 'true')
				console.log(`::warning title=Docs check::${message}`)
		}
		return
	}
	try {
		const changes = await collectChanges(options.directory, base, head)
		result = evaluateDocsCheck({
			title: options.title ?? env.PR_TITLE ?? '',
			body: options.body ?? env.PR_BODY ?? '',
			labels: (options.labels ?? env.PR_LABELS ?? '')
				.split(',')
				.map((l) => l.trim())
				.filter(Boolean),
			headRef: options.headRef ?? env.PR_HEAD_REF ?? '',
			author: options.author ?? env.PR_AUTHOR ?? '',
			generatedApi: await readGeneratedApi(options.directory),
			...changes,
		})
	} catch (error) {
		// A check that cannot read the diff must not block a PR.
		console.error(chalk.yellow(`docs-check could not read the diff: ${(error as Error).message}`))
		return
	}
	const failing = result.status === 'fail'
	const annotated = failing || result.status === 'warn'
	if (options.json) {
		console.log(JSON.stringify({ mode, ...result }, null, 2))
	} else if (env.GITHUB_ACTIONS === 'true' && annotated) {
		const level = failing && mode === 'enforce' ? 'error' : 'warning'
		console.log(`::${level} title=Docs check::${result.message.replace(/\r?\n/g, ' ')}`)
	} else {
		const icon = { skipped: '⏭️ ', pass: '✅', warn: '⚠️ ', fail: '❌' }[result.status]
		console.log(`${icon} Docs check: ${result.message}`)
	}
	if (failing && mode === 'enforce') process.exitCode = 1
}
