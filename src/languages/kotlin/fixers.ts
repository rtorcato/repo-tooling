/**
 * Kotlin / Android language module — fixers (#1090). The wrapper, version
 * catalog, ktlint and detekt checks have none: each is an edit to build scripts
 * only the project can make safely. No lockfile fixer either, as for Perl —
 * there is no Kotlin preset to record.
 */
import path from 'node:path'
import { fixDenyListGate } from '../../base/ci-gate-fix.js'
import type { Fixer } from '../../base/fixers.js'
import fs from '../../base/safe-fs.js'
import { renderKotlinGitLabCI, renderKotlinWorkflow } from './ci.js'
import { ensureKotlinGitignore } from './gitignore.js'

export const KOTLIN_FIXERS: Fixer[] = [
	{
		target: 'kotlin-gitignore',
		description:
			'Add the Gradle build output, local.properties and keystores (*.jks, *.keystore) to .gitignore',
		appliesTo: ['Kotlin .gitignore'],
		// Appends what's missing; never clobbers a project's own entries.
		riskLevel: 'safe-merge',
		outputs: ['.gitignore'],
		canFixDrift: true,
		async run({ targetDir }) {
			return { filesWritten: await ensureKotlinGitignore(targetDir) }
		},
	},
	{
		target: 'kotlin-ci',
		description:
			'Scaffold .github/workflows/ci.yml for Gradle (JDK 21, gradle/actions/setup-gradle, ./gradlew build)',
		appliesTo: ['GitHub Actions', 'Gradle CI'],
		outputs: ['.github/workflows/ci.yml'],
		canFixDrift: true,
		async run({ targetDir, result, root }) {
			const patched = await fixDenyListGate({ targetDir, result, root })
			if (patched) return patched
			const workflowsDir = path.join(targetDir, '.github', 'workflows')
			await fs.ensureDir(workflowsDir)
			await fs.writeFile(path.join(workflowsDir, 'ci.yml'), renderKotlinWorkflow())
			return { filesWritten: ['.github/workflows/ci.yml'] }
		},
	},
	{
		target: 'kotlin-gitlab-ci',
		description: 'Scaffold .gitlab-ci.yml for Gradle (./gradlew build on a JDK 21 image)',
		appliesTo: ['GitLab CI'],
		outputs: ['.gitlab-ci.yml'],
		canFixDrift: true,
		async run({ targetDir }) {
			await fs.writeFile(path.join(targetDir, '.gitlab-ci.yml'), renderKotlinGitLabCI())
			return { filesWritten: ['.gitlab-ci.yml'] }
		},
	},
]
