/**
 * Kotlin / Android (Gradle) language module — checks (#1090).
 *
 * The standard is the one `android-common` runs: a committed, checksummed Gradle
 * wrapper, a version catalog, ktlint (through Spotless or ktlint-gradle), detekt,
 * and CI on JDK 21.
 *
 * Gradle build files are programs, so these checks read their text rather than
 * evaluating them — `doctor` never runs code from the repo it audits.
 */
import { listWorkflows } from '../../base/workflows.js'
import path from 'node:path'
import fs from 'fs-extra'
import type { CheckResult } from '../../base/types.js'
import { KOTLIN_JDK } from './ci.js'
import { missingKotlinIgnores } from './gitignore.js'

const WRAPPER_PROPERTIES = 'gradle/wrapper/gradle-wrapper.properties'
const WRAPPER_FILES = ['gradlew', 'gradle/wrapper/gradle-wrapper.jar', WRAPPER_PROPERTIES]
const VERSION_CATALOG = 'gradle/libs.versions.toml'

/** Output, caches and vendored code: nothing in them configures this build. */
const SKIP_DIRS = new Set(['build', 'node_modules'])
/** Deep enough for `build-logic/convention/src/main/kotlin/<plugin>.gradle.kts`. */
const MAX_DEPTH = 6

export async function checkGradleWrapper(dir: string): Promise<CheckResult> {
	const check = 'Gradle wrapper'
	const missing: string[] = []
	for (const file of WRAPPER_FILES) {
		if (!(await fs.pathExists(path.join(dir, file)))) missing.push(file)
	}
	if (missing.length > 0) {
		return {
			check,
			status: 'missing',
			detail: `missing ${missing.join(', ')}`,
			hint: 'Run `gradle wrapper` and commit gradlew, gradlew.bat and gradle/wrapper/',
		}
	}

	// Windows has no executable bit to read, so there it can't be judged.
	const { mode } = await fs.stat(path.join(dir, 'gradlew'))
	if (process.platform !== 'win32' && (mode & 0o111) === 0) {
		return {
			check,
			status: 'drift',
			detail: 'gradlew is not executable, so `./gradlew` fails in CI',
			hint: 'Run `chmod +x gradlew && git update-index --chmod=+x gradlew`',
		}
	}
	return { check, status: 'ok', detail: 'gradlew and gradle/wrapper/ committed' }
}

/** Without the checksum, the wrapper runs whatever the distribution URL serves. */
export async function checkGradleChecksum(dir: string): Promise<CheckResult> {
	const check = 'Gradle distribution checksum'
	const hint =
		'Run `./gradlew wrapper --gradle-distribution-sha256-sum <sum>` with the sum from https://gradle.org/release-checksums/'
	const filepath = path.join(dir, WRAPPER_PROPERTIES)
	if (!(await fs.pathExists(filepath))) {
		return { check, status: 'missing', detail: `no ${WRAPPER_PROPERTIES}`, hint }
	}
	if (
		/^\s*distributionSha256Sum\s*=\s*[0-9a-f]{64}\s*$/im.test(await fs.readFile(filepath, 'utf-8'))
	) {
		return { check, status: 'ok', detail: 'distributionSha256Sum is set' }
	}
	return {
		check,
		status: 'drift',
		detail: `no distributionSha256Sum in ${WRAPPER_PROPERTIES}`,
		hint,
	}
}

export async function checkVersionCatalog(dir: string): Promise<CheckResult> {
	const check = 'Version catalog'
	if (await fs.pathExists(path.join(dir, VERSION_CATALOG))) {
		return { check, status: 'ok', detail: `${VERSION_CATALOG} found` }
	}
	return {
		check,
		status: 'missing',
		detail: `no ${VERSION_CATALOG}`,
		hint: `Declare dependency and plugin versions in ${VERSION_CATALOG}`,
	}
}

/**
 * The text of every build script and convention plugin, comments and
 * `apply false` declarations removed: neither applies anything.
 */
export async function readGradleSources(dir: string, depth = 0, logic = false): Promise<string> {
	let entries: import('node:fs').Dirent[]
	try {
		entries = await fs.readdir(dir, { withFileTypes: true })
	} catch {
		return ''
	}
	let text = ''
	for (const entry of entries) {
		const full = path.join(dir, entry.name)
		if (entry.isDirectory()) {
			if (depth >= MAX_DEPTH || entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue
			// Convention plugins are plain `.kt` files, but only under these roots.
			const isLogic = logic || entry.name === 'build-logic' || entry.name === 'buildSrc'
			text += await readGradleSources(full, depth + 1, isLogic)
		} else if (
			// Regular files only: a symlink could point anywhere.
			entry.isFile() &&
			(/\.gradle(\.kts)?$/.test(entry.name) || (logic && entry.name.endsWith('.kt')))
		) {
			text += `${await fs.readFile(full, 'utf-8')}\n`
		}
	}
	return (
		text
			// Only comments that open a line: a glob such as "**/*.kt" holds `/*` too.
			.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, '')
			.split('\n')
			.filter((line) => !/^\s*\/\//.test(line) && !/\bapply\s+false\b/.test(line))
			.join('\n')
	)
}

/** Does `sources` apply one of `ids`, or a version-catalog alias naming `alias`? */
function appliesPlugin(sources: string, ids: string, alias: string): boolean {
	return new RegExp(
		`\\b(id|apply)\\s*\\(\\s*(plugin\\s*=\\s*)?["'](${ids})["']|\\bid\\s+["'](${ids})["']|alias\\s*\\(\\s*libs\\.plugins\\.[\\w.]*${alias}`,
		'i'
	).test(sources)
}

export function checkKtlint(sources: string): CheckResult {
	const check = 'ktlint'
	if (appliesPlugin(sources, 'org\\.jlleitschuh\\.gradle\\.ktlint(-idea)?', 'ktlint')) {
		return { check, status: 'ok', detail: 'ktlint-gradle applied' }
	}
	const spotless = appliesPlugin(sources, 'com\\.diffplug\\.spotless', 'spotless')
	if (spotless && /\bktlint\s*\(/.test(sources)) {
		return { check, status: 'ok', detail: 'ktlint runs through Spotless' }
	}
	return {
		check,
		status: spotless ? 'drift' : 'missing',
		detail: spotless ? 'Spotless is applied without a `ktlint()` step' : 'no ktlint configured',
		hint: 'Apply `com.diffplug.spotless` with `kotlin { ktlint() }`, or `org.jlleitschuh.gradle.ktlint`',
	}
}

export function checkDetekt(sources: string): CheckResult {
	const check = 'detekt'
	if (appliesPlugin(sources, 'io\\.gitlab\\.arturbosch\\.detekt|dev\\.detekt', 'detekt')) {
		return { check, status: 'ok', detail: 'detekt applied' }
	}
	return {
		check,
		status: 'missing',
		detail: 'no detekt configured',
		hint: 'Apply the `io.gitlab.arturbosch.detekt` plugin (detekt 2: `dev.detekt`)',
	}
}

export async function checkKotlinGitignore(dir: string): Promise<CheckResult> {
	const check = 'Kotlin .gitignore'
	const hint = 'Run `npx @rtorcato/repo-tooling fix kotlin-gitignore` to add the missing entries'
	const filepath = path.join(dir, '.gitignore')
	if (!(await fs.pathExists(filepath))) {
		return { check, status: 'missing', detail: 'no .gitignore', hint }
	}
	const missing = missingKotlinIgnores(await fs.readFile(filepath, 'utf-8'))
	if (missing.length > 0) {
		return { check, status: 'drift', detail: `.gitignore missing: ${missing.join(', ')}`, hint }
	}
	return {
		check,
		status: 'ok',
		detail: '.gitignore covers .gradle, build, local.properties and keystores',
	}
}

/** CI runs Gradle through setup-gradle, on the standard JDK. */
export async function checkGradleCI(dir: string): Promise<CheckResult> {
	const check = 'Gradle CI'
	const hint =
		'Run `npx @rtorcato/repo-tooling fix kotlin-ci --diff` to review the standard workflow'
	const workflowsDir = path.join(dir, '.github', 'workflows')
	const files = await listWorkflows(workflowsDir).catch(() => [] as string[])
	let gaps: string[] | null = null
	for (const file of files) {
		const contents = (await fs.readFile(path.join(workflowsDir, file), 'utf-8')).replace(
			/^[ \t]*#.*$/gm,
			''
		)
		const setupGradle = /gradle\/actions\/setup-gradle@/.test(contents)
		if (!setupGradle && !/\bgradlew\b/.test(contents)) continue
		const missing = [
			...(setupGradle ? [] : ['gradle/actions/setup-gradle']),
			...(new RegExp(`java-version:\\s*\\[?\\s*["']?${KOTLIN_JDK}\\b`).test(contents)
				? []
				: [`JDK ${KOTLIN_JDK}`]),
		]
		if (missing.length === 0) {
			return { check, status: 'ok', detail: `${file} runs Gradle on JDK ${KOTLIN_JDK}` }
		}
		gaps ??= missing.map((m) => `${file} has no ${m}`)
	}
	return gaps
		? { check, status: 'drift', detail: gaps.join('; '), hint }
		: { check, status: 'missing', detail: 'no workflow runs Gradle', hint }
}

/** The Kotlin module's suite, layered on top of the base checks by doctor. */
export async function runKotlinChecks(dir: string): Promise<CheckResult[]> {
	const sources = await readGradleSources(dir)
	return [
		await checkGradleWrapper(dir),
		await checkGradleChecksum(dir),
		await checkVersionCatalog(dir),
		checkKtlint(sources),
		checkDetekt(sources),
		await checkKotlinGitignore(dir),
		await checkGradleCI(dir),
	]
}
