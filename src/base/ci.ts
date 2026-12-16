/**
 * Language-agnostic CI skeletons (#283).
 *
 * The *shell* of a pipeline — triggers, concurrency, the skip gate, job
 * scaffolding, stage derivation — is identical whether the repo is JS, Swift,
 * Perl or Python. Only the steps inside each job differ. This module owns the
 * shell; language modules (`src/languages/<id>/ci.ts`) supply the steps.
 *
 * Steps arrive pre-rendered rather than as a YAML AST: the generators' whole
 * job is emitting text, and a tree we'd immediately flatten buys nothing but a
 * serializer to maintain.
 */

import { pinActions } from './action-pins.js'

/** Every job is gated on the skip-CI check; extra conditions are ANDed on. */
const SKIP_GUARD = "needs.check-skip.outputs.should-skip != 'true'"

/** A GitHub Actions job, minus the boilerplate the skeleton owns. */
export interface CiJob {
	/** YAML job id (`lint`, `build`, …). */
	id: string
	/** Runner label. Swift needs macOS for Xcode; everything else is happy on Linux. */
	runsOn?: string
	/** Jobs this one waits on. `check-skip` is appended automatically. */
	needs?: readonly string[]
	/** Extra condition ANDed with the skip gate. */
	if?: string
	/** Job-level keys rendered between `if:` and `steps:` (`outputs`, `permissions`). */
	extra?: string
	/** The `steps:` entries, already indented six spaces, no trailing newline. */
	steps: string
	/**
	 * A reusable workflow to call (`owner/repo/.github/workflows/x.yml@ref`). The job
	 * then has no runner or steps; `extra` carries its `permissions:` and `with:`.
	 */
	uses?: string
}

/**
 * The release workflow's header through its `in-flight` job (#753, #790): on
 * demand only, and a newer request supersedes a waiting one but never one
 * already publishing. Shared by the template and by a release job moved out of
 * ci.yml as is (#775); either way the release job gets {@link RELEASE_JOB_GATE}.
 *
 * A job waiting on environment approval holds its concurrency group, so only
 * `cancel-in-progress: true` frees the group from a stale waiting run (#753).
 * But that also kills an approved run mid-publish — after npm, before the
 * GitHub Release (#790). Nothing in `concurrency:` can tell the two apart, so
 * `in-flight` asks the API, and the release job cancels only when nothing is
 * publishing. Otherwise it queues behind the publish and releases after it.
 *
 * ponytail: a run approved in the seconds between this check and the release
 * job queueing can still be cancelled; closing that needs a lock outside
 * Actions.
 */
export const RELEASE_WORKFLOW_HEADER = `name: 🚀 Release

# On demand only, never per merge (rtorcato/repo-tooling#740): a dispatch
# (hotfix, ad hoc) or a closed milestone ("ship this batch").
on:
  workflow_dispatch:
  milestone:
    types: [closed]

jobs:
  # Is an approved release already publishing? Then this request must queue
  # behind it, not cancel it mid-publish (rtorcato/repo-tooling#790). One still
  # waiting for approval has published nothing, so superseding that one is safe
  # (rtorcato/repo-tooling#753).
  in-flight:
    runs-on: ubuntu-latest
    permissions:
      actions: read
    outputs:
      publishing: \${{ steps.check.outputs.publishing }}
    steps:
      - name: 🔎 Check for a release already publishing
        id: check
        env:
          GH_TOKEN: \${{ github.token }}
        run: |
          publishing=false
          # A run waiting for approval is \`waiting\`, not \`in_progress\`.
          for run in $(gh api "repos/$GITHUB_REPOSITORY/actions/workflows/release.yml/runs?status=in_progress" --jq ".workflow_runs[] | select(.id != $GITHUB_RUN_ID) | .id"); do
            if gh api "repos/$GITHUB_REPOSITORY/actions/runs/$run/jobs" --jq '.jobs[] | select(.status == "in_progress" and .name != "in-flight") | .name' | grep -q .; then
              publishing=true
            fi
          done
          echo "publishing=$publishing" >> "$GITHUB_OUTPUT"
          if [ "$publishing" = true ]; then
            echo "::notice::A release is already publishing; this one runs after it."
          fi

`

/**
 * The release job's keys that pair with {@link RELEASE_WORKFLOW_HEADER}'s
 * `in-flight` job, unindented — the caller pads them to the job's key indent.
 */
export const RELEASE_JOB_GATE = [
	'needs: in-flight',
	'# Supersede a run still waiting for approval, never one publishing (rtorcato/repo-tooling#753, rtorcato/repo-tooling#790).',
	'concurrency:',
	'  group: release',
	"  cancel-in-progress: ${{ needs.in-flight.outputs.publishing != 'true' }}",
]

/** Header through `jobs:` — triggers and concurrency are language-independent. */
/** The generated CI workflow's `name:` — the docs workflow's `workflow_run` must match it. */
const CI_WORKFLOW_NAME = '🚀 CI/CD Pipeline'

/**
 * A `commitlint` job lints the PR title, so a title edit must re-run it (#777).
 * Only then: `edited` also fires on body edits, and re-running a pipeline that
 * never reads the title over a description typo buys nothing.
 */
const workflowHeader = (lintsTitle: boolean, name: string) => `name: ${name}

on:
  push:
    branches: [main]
  pull_request:
    branches: [main]${lintsTitle ? '\n    types: [opened, synchronize, reopened, edited]' : ''}
  workflow_dispatch:

concurrency:
  # Group PR runs by PR number: after a merge, github.ref on a late event
  # (a label change) is the default branch, which would cancel the push run
  # there (rtorcato/repo-tooling#1109).
  group: \${{ github.workflow }}-\${{ github.event.pull_request.number || github.ref }}
  # The release lives in its own workflow (rtorcato/repo-tooling#753), so a
  # newer push can only supersede CI here, never a publish.
  cancel-in-progress: true

# Least privilege (rtorcato/repo-tooling#1103): no job here writes, so none
# inherits a read/write default token. A job that needs more sets its own.
permissions:
  contents: read

jobs:
`

/**
 * Honours `[ci skip]` / `[skip ci]` in the head commit message. Pure shell
 * plumbing — no toolchain involved, so every language shares it verbatim.
 */
const CHECK_SKIP_JOB = `  check-skip:
    runs-on: ubuntu-latest
    outputs:
      should-skip: \${{ steps.skip-check.outputs.should-skip }}
    steps:
      - name: Check for skip CI
        id: skip-check
        env:
          COMMIT_MSG: \${{ github.event.head_commit.message }}
        run: |
          if [[ "$COMMIT_MSG" =~ \\[(ci skip|skip ci)\\] ]]; then
            echo "should-skip=true" >> $GITHUB_OUTPUT
          else
            echo "should-skip=false" >> $GITHUB_OUTPUT
          fi`

function renderJob(job: CiJob): string {
	// A lone dependency stays a scalar (`needs: check-skip`) — that's the form
	// the hand-written workflows used, and Actions treats both identically.
	const needs = [...(job.needs ?? []), 'check-skip']
	const needsYaml = needs.length === 1 ? needs[0] : `[${needs.join(', ')}]`
	const condition = job.if ? `${SKIP_GUARD} && ${job.if}` : SKIP_GUARD

	if (job.uses) {
		return `  ${job.id}:
    needs: ${needsYaml}
    if: ${condition}
    uses: ${job.uses}${job.extra ? `\n${job.extra}` : ''}`
	}

	return `  ${job.id}:
    runs-on: ${job.runsOn ?? 'ubuntu-latest'}
    needs: ${needsYaml}
    if: ${condition}
${job.extra ? `${job.extra}\n` : ''}    steps:
${job.steps}`
}

/** The gate job's id — the one check branch protection requires (#816). */
export const CI_GATE_JOB = 'ci'

/** A Changesets repo's PR check that published source came with a changeset (#968). */
export const CHANGESET_JOB = 'changeset'

/**
 * The single required check (#816). It needs every other job and runs even when
 * one fails, so protection names `ci` alone and a matrix change (a leg added or
 * dropped) never touches protection again. Skipped jobs pass: `[skip ci]` skips
 * everything, and some jobs only run on some events.
 */
function gateJob(ids: readonly string[], id: string): string {
	return `  ${id}:
    runs-on: ubuntu-latest
    needs: [${ids.join(', ')}]
    if: always()
    permissions: {}
    steps:
      - name: ✅ Every job passed or was skipped
        env:
          RESULTS: \${{ join(needs.*.result, ' ') }}
        run: |
          echo "$RESULTS"
          for result in $RESULTS; do
            [[ $result == success || $result == skipped ]] || exit 1
          done`
}

/**
 * The deny-list gate line the generator wrote before #1127: it fails only on
 * `failure` and `cancelled`, so a job that never got a runner (`abandoned`)
 * passes. Matches the whole line, any indent.
 */
const DENY_LIST_GATE =
	/^([ \t]*)\[\[ " \$RESULTS " != \*" failure "\* && " \$RESULTS " != \*" cancelled "\* \]\][ \t]*$/m

/** Does this workflow still carry the generated deny-list gate? */
export function hasDenyListGate(yaml: string): boolean {
	return DENY_LIST_GATE.test(yaml)
}

/**
 * The workflow with just the deny-list gate line swapped for the allow-list
 * (#1129), or null when it has none. Every other line stays as the repo wrote
 * it: regenerating ci.yml would drop its own jobs and steps.
 */
export function replaceDenyListGate(yaml: string): string | null {
	if (!hasDenyListGate(yaml)) return null
	return yaml.replace(
		DENY_LIST_GATE,
		(_, indent: string) =>
			`${indent}for result in $RESULTS; do\n${indent}  [[ $result == success || $result == skipped ]] || exit 1\n${indent}done`
	)
}

/** Wrap language-supplied jobs in the shared workflow shell. */
export function renderGitHubWorkflow(
	jobs: readonly CiJob[],
	/** `name` and `gate` are for a second workflow beside ci.yml, which must not reuse either. */
	opts: { lintsTitle?: boolean; name?: string; gate?: string } = {}
): string {
	const header = workflowHeader(
		opts.lintsTitle ?? jobs.some((job) => job.id === 'commitlint'),
		opts.name ?? CI_WORKFLOW_NAME
	)
	const gate = gateJob(['check-skip', ...jobs.map((job) => job.id)], opts.gate ?? CI_GATE_JOB)
	return pinActions(`${header}${[CHECK_SKIP_JOB, ...jobs.map(renderJob), gate].join('\n\n')}\n`)
}

/**
 * The CodeQL workflow. Only the matrix languages vary, so the whole file lives
 * here and each language module contributes its `codeqlLanguages`.
 */
export function renderCodeQLWorkflow(languages: readonly string[]): string {
	// Kotlin is analysed from a build, so it needs a JDK before and a build after init.
	const compiled = languages.includes('java-kotlin')
	const jdk = compiled
		? `
      - name: Set up JDK
        uses: actions/setup-java@v6
        with:
          distribution: temurin
          java-version: '21'
`
		: ''
	const build = compiled
		? `
      - name: Build
        uses: github/codeql-action/autobuild@v3
`
		: ''
	return pinActions(`name: CodeQL

on:
  push:
    branches: [main]
  pull_request:
    branches: [main]
  schedule:
    - cron: '0 6 * * 1'

jobs:
  analyze:
    name: Analyze
    # A private repo without code scanning rejects the results upload. One that
    # has it sets the CODEQL_ENABLED repository variable to "true".
    if: github.event.repository.visibility == 'public' || vars.CODEQL_ENABLED == 'true'
    runs-on: ubuntu-latest
    permissions:
      actions: read
      contents: read
      security-events: write

    strategy:
      fail-fast: false
      matrix:
        language: [${languages.join(', ')}]

    steps:
      - name: Checkout
        uses: actions/checkout@v7
${jdk}
      - name: Initialize CodeQL
        uses: github/codeql-action/init@v3
        with:
          languages: \${{ matrix.language }}
${build}
      - name: Perform CodeQL Analysis
        uses: github/codeql-action/analyze@v3
        with:
          category: "/language:\${{ matrix.language }}"
`)
}

/** A GitLab CI job. Reachable to callers as `GitLabSpec['jobs']`. */
interface GitLabJob {
	/** YAML job id (`lint`, `build`, …). */
	id: string
	stage: string
	script: readonly string[]
	/** Job-level YAML appended after `script` (artifacts, rules), indented two spaces. */
	extra?: string
}

export interface GitLabSpec {
	/** Runner image for the whole pipeline. */
	image: string
	/** Everything between `stages:` and the jobs — variables, cache, `default`. */
	preamble: string
	jobs: readonly GitLabJob[]
}

/**
 * Wrap language-supplied jobs in the shared `.gitlab-ci.yml` shell. Stages are
 * derived from the jobs in first-appearance order, so a language module never
 * has to keep a stage list in sync with the jobs it emits.
 */
export function renderGitLabCI({ image, preamble, jobs }: GitLabSpec): string {
	const stages = [...new Set(jobs.map((job) => job.stage))]
	// A pipeline with no jobs still needs a valid `stages:` key.
	if (stages.length === 0) stages.push('test')

	const blocks = jobs.map(
		(job) => `${job.id}:
  stage: ${job.stage}
  script:
${job.script.map((line) => `    - ${line}`).join('\n')}${job.extra ? `\n${job.extra}` : ''}`
	)

	return `# .gitlab-ci.yml — generated by @rtorcato/repo-tooling
# Customize stages and jobs to fit your pipeline.

image: ${image}

stages:
${stages.map((s) => `  - ${s}`).join('\n')}

${[preamble, ...blocks].join('\n\n')}
`
}
