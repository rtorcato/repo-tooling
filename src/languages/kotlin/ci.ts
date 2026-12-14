/**
 * Kotlin / Android CI generation (#1090), built on the language-agnostic
 * skeleton in `src/base/ci.ts`. JDK 21 and `gradle/actions/setup-gradle`, which
 * also validates the wrapper jar and caches Gradle.
 */
import { type CiJob, type GitLabSpec, renderGitHubWorkflow, renderGitLabCI } from '../../base/ci.js'

export const KOTLIN_JDK = '21'

/**
 * `build` rather than a task list: it runs `check`, which Spotless, ktlint-gradle,
 * detekt and Android lint all attach to, so the workflow never names a task the
 * project doesn't have.
 */
export function kotlinGithubJobs(): CiJob[] {
	return [
		{
			id: 'build',
			steps: `      - name: 📦 Checkout repository
        uses: actions/checkout@v7

      - name: ☕ Set up JDK ${KOTLIN_JDK}
        uses: actions/setup-java@v6
        with:
          distribution: temurin
          java-version: '${KOTLIN_JDK}'

      - name: 🐘 Set up Gradle
        uses: gradle/actions/setup-gradle@v6
        with:
          # The open-source cache. The default, 'enhanced', is proprietary.
          cache-provider: basic

      - name: 🏗️  Build, lint and test
        run: ./gradlew build`,
		},
	]
}

export function renderKotlinWorkflow(): string {
	return renderGitHubWorkflow(kotlinGithubJobs())
}

/** GitLab has no Android SDK image of its own; this one covers JVM builds. */
function kotlinGitlabSpec(): GitLabSpec {
	return {
		image: `eclipse-temurin:${KOTLIN_JDK}-jdk`,
		preamble: `# Android builds also need the Android SDK: use an image that ships it.
variables:
  GRADLE_USER_HOME: $CI_PROJECT_DIR/.gradle-home

cache:
  paths:
    - .gradle-home`,
		jobs: [{ id: 'build', stage: 'build', script: ['./gradlew build'] }],
	}
}

export function renderKotlinGitLabCI(): string {
	return renderGitLabCI(kotlinGitlabSpec())
}
