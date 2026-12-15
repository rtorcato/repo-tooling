import os from 'node:os'
import path from 'node:path'
import fs from 'fs-extra'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runDoctor } from '../../../src/cli/commands/doctor.js'
import { getFixTargetForCheck } from '../../../src/cli/commands/fix-targets.js'
import { fixersForLanguage } from '../../../src/cli/commands/fixers-by-language.js'
import {
	dependabotEcosystemFor,
	generateDependabotConfig,
} from '../../../src/cli/generators/security.js'
import { detectLanguage } from '../../../src/cli/utils/detect-language.js'
import { renderCodeQLWorkflow } from '../../../src/base/ci.js'
import { checkDependabot } from '../../../src/base/checks.js'
import {
	checkDetekt,
	checkGradleCI,
	checkKtlint,
	readGradleSources,
	runKotlinChecks,
} from '../../../src/languages/kotlin/checks.js'
import { renderKotlinWorkflow } from '../../../src/languages/kotlin/ci.js'
import { ensureKotlinGitignore } from '../../../src/languages/kotlin/gitignore.js'

let dir: string

beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kotlin-'))
})
afterEach(async () => {
	await fs.remove(dir)
})

const write = (file: string, contents: string) => fs.outputFile(path.join(dir, file), contents)

/** The android-common shape: everything the standard asks for. */
async function goodRepo() {
	await write('settings.gradle.kts', 'rootProject.name = "demo"\n')
	await write(
		'build.gradle.kts',
		`plugins {
    alias(libs.plugins.detekt)
    alias(libs.plugins.spotless)
}
spotless { kotlin { ktlint(libs.versions.ktlint.get()) } }
`
	)
	await write('gradle/libs.versions.toml', '[versions]\n')
	await write('gradlew', '#!/bin/sh\n')
	await fs.chmod(path.join(dir, 'gradlew'), 0o755)
	await write('gradle/wrapper/gradle-wrapper.jar', 'jar')
	await write(
		'gradle/wrapper/gradle-wrapper.properties',
		`distributionSha256Sum=${'a'.repeat(64)}\n`
	)
	await write('.gitignore', '.gradle/\nbuild/\nlocal.properties\n*.jks\n*.keystore\n')
	await write('.github/workflows/ci.yml', renderKotlinWorkflow())
}

const statuses = async () =>
	Object.fromEntries((await runKotlinChecks(dir)).map((r) => [r.check, r.status]))

describe('detection', () => {
	it.each(['settings.gradle.kts', 'build.gradle.kts'])('detects Kotlin from %s', async (file) => {
		await write(file, '')
		expect(await detectLanguage(dir)).toBe('kotlin')
	})

	it('beats a package.json that ships no JS, and loses to one that does', async () => {
		await write('settings.gradle.kts', '')
		await write('package.json', '{"name":"docs","private":true}')
		expect(await detectLanguage(dir)).toBe('kotlin')
		await write('package.json', '{"name":"lib","main":"index.js"}')
		expect(await detectLanguage(dir)).toBe('js')
	})

	it.each([
		['pyproject.toml', 'python'],
		['cpanfile', 'perl'],
		['Package.swift', 'swift'],
	])('with no package.json, %s beats a Gradle script', async (marker, language) => {
		await write('build.gradle.kts', '')
		await write(marker, '')
		expect(await detectLanguage(dir)).toBe(language)
	})

	it('respects a declared language of none', async () => {
		await write('settings.gradle.kts', '')
		await write('.repo-tooling.json', '{"record":{"config":{"language":"none"}}}')
		expect(await detectLanguage(dir)).toBe('unknown')
	})
})

describe('checks', () => {
	it('passes a repo that meets the standard', async () => {
		await goodRepo()
		expect(Object.values(await statuses())).toEqual(Array(7).fill('ok'))
	})

	it('reports everything missing on a bare Gradle repo', async () => {
		await write('settings.gradle.kts', '')
		expect(Object.values(await statuses())).toEqual(Array(7).fill('missing'))
	})

	it.skipIf(process.platform === 'win32')('flags a non-executable gradlew', async () => {
		await goodRepo()
		await fs.chmod(path.join(dir, 'gradlew'), 0o644)
		expect((await statuses())['Gradle wrapper']).toBe('drift')
	})

	it('flags a wrapper with no distribution checksum', async () => {
		await goodRepo()
		await write('gradle/wrapper/gradle-wrapper.properties', 'distributionUrl=x\n')
		expect((await statuses())['Gradle distribution checksum']).toBe('drift')
	})

	it('ignores commented-out and `apply false` plugins', async () => {
		await write(
			'build.gradle.kts',
			`// id("io.gitlab.arturbosch.detekt")
/* id("org.jlleitschuh.gradle.ktlint") */
plugins { alias(libs.plugins.detekt) apply false }
`
		)
		const sources = await readGradleSources(dir)
		expect(checkDetekt(sources).status).toBe('missing')
		expect(checkKtlint(sources).status).toBe('missing')
	})

	it('does not read a glob as the start of a comment', async () => {
		await write(
			'build.gradle.kts',
			`target("**/*.kt")
id("io.gitlab.arturbosch.detekt")
targetExclude("**/build/**")
`
		)
		expect(checkDetekt(await readGradleSources(dir)).status).toBe('ok')
	})

	it('finds plugins applied by a convention plugin under build-logic', async () => {
		await write(
			'build-logic/convention/src/main/kotlin/LintPlugin.kt',
			'pluginManager.apply("io.gitlab.arturbosch.detekt")\npluginManager.apply("org.jlleitschuh.gradle.ktlint")\n'
		)
		const sources = await readGradleSources(dir)
		expect(checkDetekt(sources).status).toBe('ok')
		expect(checkKtlint(sources).status).toBe('ok')
	})

	it('flags Spotless without ktlint', () => {
		expect(checkKtlint('id("com.diffplug.spotless")\nktfmt()').status).toBe('drift')
	})

	it('flags CI on the wrong JDK or without setup-gradle', async () => {
		await write(
			'.github/workflows/ci.yml',
			"java-version: '17'\nuses: gradle/actions/setup-gradle@v6\n"
		)
		expect((await checkGradleCI(dir)).detail).toBe('ci.yml has no JDK 21')
		await write('.github/workflows/ci.yml', 'java-version: 21\nrun: ./gradlew build\n')
		expect((await checkGradleCI(dir)).detail).toBe('ci.yml has no gradle/actions/setup-gradle')
	})
})

describe('fix', () => {
	it('appends only the missing ignores, once', async () => {
		await write('.gitignore', '/build\nbuild/\n')
		await ensureKotlinGitignore(dir)
		expect(await ensureKotlinGitignore(dir)).toEqual([])
		const contents = await fs.readFile(path.join(dir, '.gitignore'), 'utf-8')
		expect(contents.match(/^build\/$/gm)).toHaveLength(1)
		expect(contents).toContain('*.keystore')
	})

	it('writes a pinned workflow on JDK 21 with setup-gradle', () => {
		const workflow = renderKotlinWorkflow()
		expect(workflow).toMatch(/gradle\/actions\/setup-gradle@[0-9a-f]{40}/)
		expect(workflow).toMatch(/actions\/setup-java@[0-9a-f]{40}/)
		expect(workflow).toContain("java-version: '21'")
		expect(workflow).toContain('cache-provider: basic')
	})

	it('builds before CodeQL analyses Kotlin, and only then', () => {
		expect(renderCodeQLWorkflow(['java-kotlin'])).toContain('codeql-action/autobuild@')
		expect(renderCodeQLWorkflow(['swift'])).not.toContain('autobuild')
	})

	it('covers gradle in Dependabot, with no versioning-strategy', async () => {
		await goodRepo()
		expect(await dependabotEcosystemFor(dir)).toBe('gradle')
		await generateDependabotConfig(dir, 'gradle')
		const config = await fs.readFile(path.join(dir, '.github', 'dependabot.yml'), 'utf-8')
		expect(config).toContain('package-ecosystem: gradle')
		expect(config).not.toContain('versioning-strategy')
		expect((await checkDependabot(dir)).status).toBe('ok')
	})

	it("accepts a repo's own gradle groups, and flags a config without gradle", async () => {
		await goodRepo()
		await generateDependabotConfig(dir, null)
		expect((await checkDependabot(dir)).detail).toContain('missing `gradle` ecosystem')
		await fs.appendFile(
			path.join(dir, '.github', 'dependabot.yml'),
			'  - package-ecosystem: "gradle"\n    directory: "/"\n'
		)
		expect((await checkDependabot(dir)).status).toBe('ok')
	})

	it('only suggests targets the Kotlin fixer set has', async () => {
		await write('settings.gradle.kts', '')
		const targets = new Set(fixersForLanguage('kotlin').map((f) => f.target))
		const results = await runDoctor(dir, { offline: true })
		expect(results[0]?.detail).toContain('Kotlin')
		for (const check of ['GitHub Actions', 'Gradle CI', 'GitLab CI', 'Kotlin .gitignore']) {
			expect(targets).toContain(getFixTargetForCheck(check, 'kotlin'))
		}
		expect(results.map((r) => r.check)).not.toContain('package.json')
	})
})
