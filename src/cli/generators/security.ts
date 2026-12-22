import nodeFs from 'node:fs/promises'
import path from 'node:path'
import { pinActions } from '../../base/action-pins.js'
import { detectPackageManagerIn, type PackageManager } from '../../base/package-manager.js'
import fs from '../../base/safe-fs.js'
import { renderCodeQLWorkflow } from '../../base/ci.js'
import { readPyproject } from '../../languages/python/ci.js'
import { LANGUAGES } from '../../languages/registry.js'
import { detectLanguage } from '../utils/detect-language.js'
import { readEffectiveLockfile } from '../utils/extends.js'
import type { DependabotOnPr } from '../utils/lockfile.js'

/**
 * Gradle's manifest block (#1090). Dependabot can't tell a runtime Gradle
 * dependency from a build one, and takes no `versioning-strategy` for it, so
 * there is no `dev-minor` tier: nothing here auto-merges.
 */
const GRADLE_BLOCK = `  - package-ecosystem: gradle
    directory: /
    schedule:
      interval: monthly
      time: "06:00"
      timezone: Etc/UTC
    cooldown:
      default-days: 7
    open-pull-requests-limit: 5
    commit-message:
      prefix: chore
      include: scope
    groups:
      production-minor:
        update-types:
          - minor
          - patch
      major-updates:
        update-types:
          - major

`

/**
 * The canonical dependency-update standard shared by every @rtorcato repo.
 *
 * `ecosystem` is the language's Dependabot `package-ecosystem` (#303) — null
 * for a language Dependabot doesn't support, which drops the manifest block and
 * leaves only the github-actions one.
 */
function dependabotConfig(
	ecosystem: string | null,
	containers: ContainerEcosystems = NO_CONTAINERS
): string {
	const manifests =
		ecosystem === null
			? ''
			: [ecosystem, ...containers.manifests.filter((other) => other !== ecosystem)]
					.map((name) => manifestBlock(name, name === ecosystem))
					.join('')

	return `version: 2
updates:
${manifests}  - package-ecosystem: github-actions
    directory: /
    schedule:
      interval: monthly
    commit-message:
      prefix: ci
      include: scope
${containerBlock('docker', containers.docker)}${containerBlock('docker-compose', containers.compose)}${containerBlock('uv', containers.uv, 'chore')}${containerBlock('pip', containers.pip, 'chore')}`
}

/** The grouped block for one package manifest at the repo root. */
function manifestBlock(ecosystem: string, primary: boolean): string {
	if (ecosystem === 'gradle') return GRADLE_BLOCK
	// gomod has no versioning strategies: Go's minimum version selection always
	// raises the go.mod requirement, which is what `increase` asks for elsewhere.
	const versioning = ecosystem === 'gomod' ? '' : '\n    versioning-strategy: increase'
	const cooldownWhy =
		ecosystem === 'bun'
			? `    # Let brand-new releases settle before opening a PR, in line with the
    # minimumReleaseAge in bunfig.toml.`
			: `    # Let brand-new releases settle before opening a PR — keeps grouped bumps
    # from tripping pnpm's minimumReleaseAge supply-chain check (a same-day
    # release fails the frozen-lockfile install in CI).`
	// The toolchain pinned in rust-toolchain.toml has its own ecosystem (#1095).
	// Only for a repo audited as Rust: a JS app may have no toolchain file to read.
	const toolchain =
		ecosystem === 'cargo' && primary
			? `  - package-ecosystem: rust-toolchain
    directory: /
    schedule:
      interval: monthly
    commit-message:
      prefix: chore
      include: scope
`
			: ''
	return `  - package-ecosystem: ${ecosystem}
    directory: /
    schedule:
      interval: monthly
      time: "06:00"
      timezone: Etc/UTC
${cooldownWhy}
    cooldown:
      default-days: 7
    open-pull-requests-limit: 5${versioning}
    commit-message:
      prefix: chore
      include: scope
    groups:
      # Runtime minor/patch. Grouped so react/react-dom move together, but NOT
      # auto-merged — these ship to consumers of a published package, so they
      # get a human (see the dependabot-automerge workflow).
      production-minor:
        dependency-type: production
        update-types:
          - minor
          - patch
      # The tier that can auto-merge on green. "development" is Dependabot's
      # classification, not a safety property: a package listed in both
      # devDependencies and peerDependencies lands here, and peer deps are part
      # of a published package's contract (rtorcato/repo-tooling#458). The
      # auto-merge workflow re-checks every name against the manifests rather than
      # trusting this.
      dev-minor:
        dependency-type: development
        update-types:
          - minor
          - patch
      # Majors batch into one PR per ecosystem — breaking by definition, so
      # never auto-merged; triaged on the monthly cadence.
      major-updates:
        update-types:
          - major

${toolchain}`
}

/** Directories (Dependabot form, `/` = root) holding container files. */
export interface ContainerEcosystems {
	docker: string[]
	compose: string[]
	/**
	 * Python projects living *beside* the repo's own language — a pnpm workspace
	 * with a Python package in it (#1089). Dependabot only reads the manifest at
	 * `/` for the root ecosystem, so each nested project needs its own block: `uv`
	 * where a `uv.lock` is committed, `pip` otherwise.
	 */
	uv: string[]
	pip: string[]
	/**
	 * Ecosystems of a second manifest at `/`: the audit picks one language for a
	 * `package.json` + `go.mod` or `Cargo.toml` repo, Dependabot has to cover both
	 * (#1102).
	 */
	manifests: string[]
}

const NO_CONTAINERS: ContainerEcosystems = {
	docker: [],
	compose: [],
	uv: [],
	pip: [],
	manifests: [],
}

const BACKEND_MANIFESTS = [
	['gomod', 'go.mod'],
	['cargo', 'Cargo.toml'],
] as const

/** A Bun repo's `package.json` is Dependabot's `bun` ecosystem, which updates `bun.lock` (#1185). */
async function jsEcosystem(dir: string): Promise<'npm' | 'bun'> {
	return (await detectPackageManagerIn(dir)) === 'bun' ? 'bun' : 'npm'
}

/** The ecosystems of the other manifests beside `ecosystem`'s, for a JS + Go or Rust root. */
export async function besideManifests(dir: string, ecosystem: string | null): Promise<string[]> {
	if (ecosystem === 'npm' || ecosystem === 'bun') {
		const found: string[] = []
		for (const [name, file] of BACKEND_MANIFESTS) {
			if (await fs.pathExists(path.join(dir, file))) found.push(name)
		}
		return found
	}
	if (ecosystem !== 'gomod' && ecosystem !== 'cargo') return []
	// A `package.json` with only scripts has nothing to update.
	const pkg = await fs.readJson(path.join(dir, 'package.json')).catch(() => null)
	return Object.keys({ ...pkg?.dependencies, ...pkg?.devDependencies }).length > 0
		? [await jsEcosystem(dir)]
		: []
}

/**
 * A `docker` / `docker-compose` block (#1009). Deliberately ungrouped with a
 * `build` prefix: base-image bumps ship in the image, so the auto-merge
 * workflow (which only takes the dev-minor group and github-actions) leaves
 * them for a human.
 */
function containerBlock(ecosystem: string, dirs: string[], prefix = 'build'): string {
	if (dirs.length === 0) return ''
	const where =
		dirs.length === 1
			? `    directory: ${dirs[0]}`
			: `    directories:\n${dirs.map((d) => `      - ${d}`).join('\n')}`
	return `  - package-ecosystem: ${ecosystem}
${where}
    schedule:
      interval: monthly
    commit-message:
      prefix: ${prefix}
      include: scope
`
}

const CONTAINER_SKIP = new Set([
	'node_modules',
	'.git',
	'dist',
	'build',
	'vendor',
	'coverage',
	'venv',
	'site-packages',
	'__pycache__',
])
const CONTAINER_MAX_DEPTH = 3
const DOCKERFILE = /^(?:Dockerfile(?:\..+)?|.+\.Dockerfile)$/
const COMPOSE = /^(?:docker-)?compose(?:\..+)?\.ya?ml$/

/**
 * Where a repo keeps Dockerfiles and compose files, shallowly scanned (#1009).
 * Dependabot's `docker` ecosystem needs the directory of each Dockerfile.
 */
export async function detectContainerEcosystems(dir: string): Promise<ContainerEcosystems> {
	const found: ContainerEcosystems = {
		docker: [],
		compose: [],
		uv: [],
		pip: [],
		manifests: await besideManifests(dir, await dependabotEcosystemFor(dir)),
	}
	// A Python repo's own manifest is the root ecosystem, already covered; only a
	// project nested beside another language needs a block of its own.
	const rootLanguage = await detectLanguage(dir)
	async function walk(rel: string, depth: number): Promise<void> {
		let entries: import('node:fs').Dirent[]
		try {
			entries = await nodeFs.readdir(path.join(dir, rel), { withFileTypes: true })
		} catch {
			return
		}
		const where = rel === '' ? '/' : `/${rel.split(path.sep).join('/')}`
		if (entries.some((e) => e.isFile() && DOCKERFILE.test(e.name))) found.docker.push(where)
		if (entries.some((e) => e.isFile() && COMPOSE.test(e.name))) found.compose.push(where)
		const nestedOrBeside = rel !== '' || rootLanguage !== 'python'
		if (nestedOrBeside && rootLanguage !== 'unknown') {
			if (entries.some((e) => e.isFile() && e.name === 'pyproject.toml')) {
				const hasLock = entries.some((e) => e.isFile() && e.name === 'uv.lock')
				;(hasLock ? found.uv : found.pip).push(where)
			}
		}
		if (depth >= CONTAINER_MAX_DEPTH) return
		for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
			if (e.isDirectory() && !e.name.startsWith('.') && !CONTAINER_SKIP.has(e.name))
				await walk(path.join(rel, e.name), depth + 1)
		}
	}
	await walk('', 0)
	return found
}

/** The JS flavour — the historical default, kept for the generators that don't
 * resolve a language module. */
export const DEPENDABOT_CONFIG = dependabotConfig('npm')

/** Where `.github/dependabot.yml` can live, in the order Dependabot resolves it. */
export const DEPENDABOT_CONFIG_PATHS = [
	'.github/dependabot.yml',
	'.github/dependabot.yaml',
] as const

/**
 * The manifest ecosystem a repo's dependabot.yml should cover, or null when it
 * has none — Perl, or a repo with no recognised manifest at all (#631). Unlike
 * `resolveLanguageModule`, `unknown` does not fall back to npm here: a C++ repo
 * with no package.json has nothing for an npm block to update.
 */
export async function dependabotEcosystemFor(dir: string): Promise<string | null> {
	const language = await detectLanguage(dir)
	if (language === 'unknown') return null
	// A uv-managed repo is updated by Dependabot's `uv` ecosystem, which also
	// bumps uv.lock; `pip` can't see it (#1089).
	if (language === 'python' && (await readPyproject(dir)).uv) return 'uv'
	if (language === 'js') return jsEcosystem(dir)
	return LANGUAGES[language].dependabotEcosystem
}

const hasEcosystem = (content: string, name: string) =>
	new RegExp(`package-ecosystem:\\s*["']?${name}["']?\\s*$`, 'm').test(content)

/**
 * How an existing dependabot.yml falls short of `dependabotConfig(ecosystem)`.
 * The canonical groups live on the manifest block, so a repo with no manifest
 * ecosystem is not expected to carry them (#631).
 */
export function dependabotConfigDeltas(
	content: string,
	ecosystem: string | null,
	containers: ContainerEcosystems = NO_CONTAINERS
): string[] {
	// A Gradle repo's groups are its own (the Kotlin and Compose plugins move
	// together, say); what matters is that Gradle is covered at all.
	const deltas =
		ecosystem === 'gradle'
			? /package-ecosystem:\s*["']?gradle["']?\s*$/m.test(content)
				? []
				: ['missing `gradle` ecosystem']
			: ecosystem === null
				? []
				: ['production-minor', 'dev-minor', 'major-updates']
						.filter((group) => !new RegExp(`^\\s*${group}:`, 'm').test(content))
						.map((group) => `missing \`${group}\` group`)
	// Rust (#1095): the crates, the pinned toolchain and the actions. Bun (#1185):
	// an `npm` block can't update `bun.lock`.
	const required =
		ecosystem === 'cargo'
			? ['cargo', 'rust-toolchain', 'github-actions']
			: ecosystem === 'bun'
				? ['bun']
				: []
	for (const name of required) {
		if (!hasEcosystem(content, name)) deltas.push(`missing \`${name}\` ecosystem`)
	}
	// #1009: a repo with a Dockerfile gets no base-image updates without this.
	for (const [name, dirs] of [
		['docker', containers.docker],
		['docker-compose', containers.compose],
		['uv', containers.uv],
		['pip', containers.pip],
		['npm', containers.manifests.filter((name) => name === 'npm')],
		['bun', containers.manifests.filter((name) => name === 'bun')],
		['gomod', containers.manifests.filter((name) => name === 'gomod')],
		// A repo audited as Rust already requires `cargo` above.
		['cargo', containers.manifests.filter((name) => name === 'cargo')],
	] as const) {
		if (dirs.length > 0 && !hasEcosystem(content, name))
			deltas.push(`missing \`${name}\` ecosystem`)
	}
	return deltas
}

/** The existing dependabot config, in Dependabot's resolution order, or null. */
export async function readDependabotConfig(
	dir: string
): Promise<{ file: string; content: string } | null> {
	for (const file of DEPENDABOT_CONFIG_PATHS) {
		const candidate = path.join(dir, file)
		if (await fs.pathExists(candidate))
			return { file, content: await fs.readFile(candidate, 'utf8') }
	}
	return null
}

/**
 * The `ignore:` rules an existing dependabot.yml carries, named by
 * `dependency-name` (#422).
 *
 * `dependabotConfig()` owns the whole file but emits no `ignore:` block, and
 * `ignore` is precisely the key that is inherently repo-local — a pin held back
 * by hand, with the reason usually in a comment above it. So every rule this
 * finds is one a regeneration would delete silently.
 *
 * ponytail: a line scanner, not a YAML parse — the repo ships no YAML parser and
 * this only needs to answer "is there something here to lose, and what is it
 * called". A rule split across lines (`-` alone, `dependency-name` beneath)
 * reports as `<unnamed rule>`, which still stops the overwrite. Reach for a
 * parser if the message ever has to reproduce the rules rather than name them.
 */
export function dependabotIgnoreRules(content: string): string[] {
	const lines = content.split('\n')
	const rules: string[] = []

	for (const [index, line] of lines.entries()) {
		const header = /^(\s*)ignore:\s*(#.*)?$/.exec(line)
		if (!header) continue
		const blockIndent = (header[1] ?? '').length

		// Rules sit at the first list indent under `ignore:`; deeper `- ` lines are
		// an entry's own values (`update-types:`) and must not count as rules.
		let itemIndent: number | null = null
		const names: string[] = []
		let items = 0

		for (const next of lines.slice(index + 1)) {
			if (next.trim() === '') continue
			const indent = next.search(/\S/)
			if (indent <= blockIndent) break

			if (/^\s*-\s/.test(next)) {
				itemIndent ??= indent
				if (indent === itemIndent) items++
			}
			const named = /(?:^|\s)dependency-name:\s*["']?([^"'#\s]+)/.exec(next)
			if (named?.[1] && (itemIndent === null || indent >= itemIndent)) names.push(named[1])
		}

		while (names.length < items) names.push('<unnamed rule>')
		rules.push(...names)
	}

	return rules
}

/**
 * Auto-merges patch + minor Dependabot PRs from the \`dev-minor\` group **and the
 * \`github-actions\` ecosystem** once CI is green. Requires branch protection with
 * required status checks on the target branch — without it, \`gh pr merge --auto\`
 * never fires.
 *
 * Everything else falls through to a human: production bumps ship to consumers
 * of a published package (#423), majors are breaking by definition, and an
 * ungrouped npm PR reports an empty \`dependency-group\`, so the gate fails closed.
 * A PR that falls through is assigned to the repo owner with one upserted comment
 * saying why (#694), so it never sits green and ownerless.
 *
 * CI action bumps are the one ungrouped case that is allowed through, matched on
 * \`package-ecosystem\` (#452): they reach no consumer of the published package
 * and land as \`ci(deps): …\`, which cuts no release. The counter-argument is real
 * — a compromised action runs in CI holding \`GITHUB_TOKEN\` — so the majors
 * exclusion and required status checks are doing the work here.
 *
 * The group name is the one \`dependabotConfig()\` writes — the two files are a
 * paired unit and have to move together.
 *
 * **The group name alone is not enough** (#458). Dependabot classifies a package
 * listed in both \`devDependencies\` and \`peerDependencies\` as *development*, so
 * it lands in \`dev-minor\` — and \`peerDependencies\` are part of what a published
 * package hands its consumers. This repo had 32 such packages, and 13 of them
 * rode a single "dev-only" group PR. So the workflow resolves every bumped name
 * against the tracked manifests and stands down if any of them ships.
 */
function renderAutomergeWorkflow(onPr: DependabotOnPr, label: string): string {
	const labelMode = onPr === 'label'
	const MERGE_STEP_NAME = labelMode
		? 'Label dev-dependency and CI action patch and minor updates for review'
		: 'Auto-merge dev-dependency and CI action patch and minor updates'
	const mergeRun = labelMode
		? 'gh pr edit "$PR_URL" --add-label "$LABEL"'
		: 'gh pr merge --auto --squash "$PR_URL"'
	const labelEnv = labelMode ? `\n          LABEL: ${JSON.stringify(label)}` : ''
	// Only `gh pr merge` needs contents: write. Labelling, commenting and
	// assigning are all pull-requests: write, so label mode drops it (#819).
	const contents = labelMode ? 'read' : 'write'
	return pinActions(`name: Dependabot auto-merge

on: pull_request

permissions:
  contents: ${contents}
  pull-requests: write

jobs:
  auto-merge:
    runs-on: ubuntu-latest
    if: github.actor == 'dependabot[bot]'
    steps:
      - name: Fetch Dependabot metadata
        id: metadata
        uses: dependabot/fetch-metadata@v3
        with:
          github-token: \${{ secrets.GITHUB_TOKEN }}

      - uses: actions/checkout@v7

      # The group name is Dependabot's opinion, not a safety property: a package
      # in both devDependencies and peerDependencies is classified "development"
      # and lands in dev-minor, while peerDependencies ship to consumers of a
      # published package (rtorcato/repo-tooling#458). So resolve every bumped
      # name against the tracked manifests and stand down if any of them reaches
      # a consumer.
      #
      # npm-specific by design. A repo with no package.json (Swift, Python) finds
      # nothing here and falls back to the group + semver gate below.
      - name: Check whether any bumped package ships to consumers
        id: gate
        env:
          NAMES: \${{ steps.metadata.outputs.dependency-names }}
        run: |
          set -euo pipefail

          # A private workspace publishes nothing, so its deps reach nobody.
          ships=$(git ls-files -- 'package.json' '*/package.json' | while read -r f; do
            if [ "$(jq -r '.private // false' "$f")" = 'true' ]; then continue; fi
            jq -r '((.dependencies // {}) + (.optionalDependencies // {}) + (.peerDependencies // {})) | keys[]' "$f"
          done | sort -u)

          safe=true
          # No names reported means we cannot verify anything — fail closed.
          if [ -z "\${NAMES//[, ]/}" ]; then
            echo "::notice::no dependency names reported — leaving this PR for a human"
            echo "reason=Dependabot reported no dependency names, so nothing could be verified" >> "$GITHUB_OUTPUT"
            safe=false
          fi
          for name in \${NAMES//,/ }; do
            if printf '%s\\n' "$ships" | grep -qxF -- "$name"; then
              echo "::notice::$name ships to consumers — leaving this PR for a human"
              echo "reason=$name ships to consumers of this package" >> "$GITHUB_OUTPUT"
              safe=false
              break
            fi
          done
          echo "safe=$safe" >> "$GITHUB_OUTPUT"

      # Belt and braces: the dev-minor group is already declared minor+patch in
      # dependabot.yml, but this workflow is the security gate and shouldn't
      # trust a config file a consumer repo can edit independently.
      #
      # github-actions bumps are ungrouped, so they report an empty
      # dependency-group and are matched by ecosystem instead
      # (rtorcato/repo-tooling#452). They reach no consumer of the published
      # package, and their squash subject is
      # "ci(deps): …", which cuts no release. Majors still fall through to a
      # human — the update-type clause below applies to them too.
      - name: ${MERGE_STEP_NAME}
        id: merge
        if: |
          steps.gate.outputs.safe == 'true' &&
          (steps.metadata.outputs.dependency-group == 'dev-minor' ||
          steps.metadata.outputs.package-ecosystem == 'github-actions') &&
          (steps.metadata.outputs.update-type == 'version-update:semver-patch' ||
          steps.metadata.outputs.update-type == 'version-update:semver-minor')
        run: ${mergeRun}
        env:
          PR_URL: \${{ github.event.pull_request.html_url }}
          GH_TOKEN: \${{ secrets.GITHUB_TOKEN }}${labelEnv}

      # Everything the step above declines needs a human, and a notice in the
      # Actions log is not one (rtorcato/repo-tooling#694). Assign the repo owner
      # and say why in a single comment, edited in place on every later run
      # rather than repeated.
      - name: Hand the PR to a human
        if: steps.merge.outcome == 'skipped'
        env:
          PR_URL: \${{ github.event.pull_request.html_url }}
          GH_TOKEN: \${{ secrets.GITHUB_TOKEN }}
          REPO: \${{ github.repository }}
          PR_NUMBER: \${{ github.event.pull_request.number }}
          OWNER: \${{ github.repository_owner }}
          REASON: \${{ steps.gate.outputs.reason }}
          UPDATE_TYPE: \${{ steps.metadata.outputs.update-type }}
        run: |
          set -euo pipefail

          if [ -z "$REASON" ]; then
            case "$UPDATE_TYPE" in
              version-update:semver-major) REASON="this is a major version bump" ;;
              version-update:semver-minor | version-update:semver-patch)
                REASON="this is neither a dev-minor group bump nor a CI action bump, so it may ship to consumers" ;;
              *) REASON="Dependabot reported no update type, so nothing could be verified" ;;
            esac
          fi

          marker='<!-- dependabot-automerge:manual-review -->'
          body="$marker
          Not auto-merged: $REASON. Leaving this for @$OWNER to review and merge by hand."

          ids=$(gh api --paginate "repos/$REPO/issues/$PR_NUMBER/comments" \\
            --jq ".[] | select(.body | startswith(\\"$marker\\")) | .id")
          if [ -n "$ids" ]; then
            gh api -X PATCH "repos/$REPO/issues/comments/\${ids%%$'\\n'*}" -f body="$body" > /dev/null
          else
            gh pr comment "$PR_URL" --body "$body"
          fi

          # An organisation login cannot be assigned; the comment still stands.
          gh pr edit "$PR_URL" --add-assignee "$OWNER" || echo "::warning::could not assign $OWNER"
`)
}

/** The default workflow: auto-merge (\`dependabot.onPr\` unset). */
export const DEPENDABOT_AUTOMERGE_WORKFLOW = renderAutomergeWorkflow('automerge', '')

const DEFAULT_DEPENDABOT_LABEL = 'needs-review'

/**
 * The workflow for this repo's \`rules.dependabot\` setting (#746). Absent or
 * unrecognised means \`automerge\`, so a repo that never set it sees no change.
 */
export async function dependabotAutomergeWorkflowFor(targetDir: string): Promise<string> {
	const setting = (await readEffectiveLockfile(targetDir)).lock?.rules?.dependabot
	if (setting?.onPr !== 'label') return DEPENDABOT_AUTOMERGE_WORKFLOW
	return renderAutomergeWorkflow('label', setting.label?.trim() || DEFAULT_DEPENDABOT_LABEL)
}

const USES = /uses:\s*([\w.-]+\/[\w./-]+)@(\S+)([ \t]*#[^\n]*)?/g

/** The major a ref names: the tag itself, or for a SHA the `# vX.Y.Z` comment after it. */
function refMajor(ref: string, comment = ''): number | null {
	const version = /^[0-9a-f]{40}$/.test(ref) ? comment : ref
	const major = /^\W*v?(\d+)/.exec(version.replace(/^[ \t]*#/, ''))?.[1]
	return major === undefined ? null : Number(major)
}

const isSha = (ref: string) => /^[0-9a-f]{40}$/.test(ref)

/** The existing workflow's `uses:` matches, keyed by action. */
const usesByAction = (workflow: string) => {
	const prev = new Map<string, RegExpMatchArray>()
	for (const m of workflow.matchAll(USES)) if (m[1]) prev.set(m[1], m)
	return prev
}

/**
 * Carry the existing workflow's action refs into a regenerated one (#873).
 * Regenerating turned `dependabot/fetch-metadata@<sha> # v3.1.0` into `@v3`: an
 * immutable pin became a mutable tag, a security downgrade nothing reported. So
 * a SHA pin is always kept, even one behind the preset (#886): doctor reports
 * that as drift and Dependabot bumps it, still as a SHA. A tag is kept when it
 * is at or ahead of the preset's.
 */
export function keepActionPins(rendered: string, existing: string): string {
	const prev = usesByAction(existing)
	return rendered.replace(USES, (line, action: string, ref: string, comment?: string) => {
		const old = prev.get(action)
		if (!old?.[2]) return line
		if (isSha(old[2])) return old[0]
		const have = refMajor(old[2])
		const want = refMajor(ref, comment)
		return have !== null && want !== null && have >= want ? old[0] : line
	})
}

/**
 * SHA pins in `existing` whose `# vX.Y.Z` major is behind the preset's tag, as
 * `action (vX.Y.Z < vN)` (#886). `keepActionPins` keeps them, so this is how
 * doctor still says they are behind.
 */
export function behindShaPins(rendered: string, existing: string): string[] {
	const prev = usesByAction(existing)
	const behind: string[] = []
	for (const [, action, ref, comment] of rendered.matchAll(USES)) {
		const old = action && prev.get(action)
		if (!old?.[2] || !ref || !isSha(old[2])) continue
		const have = refMajor(old[2], old[3])
		const want = refMajor(ref, comment)
		if (have !== null && want !== null && have < want)
			behind.push(`${action} (${old[3]?.replace(/^[ \t]*#\s*/, '').trim()} < v${want})`)
	}
	return behind
}

/** The automerge workflow for this repo, keeping any pins the existing one holds. */
export async function renderAutomergeWorkflowOver(targetDir: string): Promise<string> {
	const rendered = await dependabotAutomergeWorkflowFor(targetDir)
	const file = path.join(targetDir, '.github', 'workflows', 'dependabot-automerge.yml')
	if (!(await fs.pathExists(file))) return rendered
	return keepActionPins(rendered, await fs.readFile(file, 'utf-8'))
}

/** Relative paths this generator owns, in a stable order for \`filesWritten\`. */
const DEPENDABOT_FILES = [
	'.github/dependabot.yml',
	'.github/workflows/dependabot-automerge.yml',
] as const

/**
 * The repo-local `ignore:` rules a regeneration would delete, with the file
 * they live in — or null when there is nothing to lose (#422).
 */
export async function findDependabotIgnoreRules(
	targetDir: string
): Promise<{ file: string; rules: string[] } | null> {
	const existing = await readDependabotConfig(targetDir)
	if (!existing) return null
	const rules = dependabotIgnoreRules(existing.content)
	return rules.length > 0 ? { file: existing.file, rules } : null
}

/**
 * Scaffold the canonical Dependabot setup: the grouped \`dependabot.yml\` **and**
 * the auto-merge workflow. They're a paired unit — the config batches updates
 * into a safe tier and a major tier, and the workflow merges the safe tier on
 * green. See \`apps/docs/docs/guides/dependabot-strategy.md\`.
 */
export async function generateDependabotConfig(
	targetDir: string,
	ecosystem: string | null = 'npm',
	containers?: ContainerEcosystems
) {
	await fs.ensureDir(path.join(targetDir, '.github', 'workflows'))
	await fs.writeFile(
		path.join(targetDir, '.github', 'dependabot.yml'),
		dependabotConfig(ecosystem, containers ?? (await detectContainerEcosystems(targetDir)))
	)
	const workflow = await renderAutomergeWorkflowOver(targetDir)
	await fs.writeFile(
		path.join(targetDir, '.github', 'workflows', 'dependabot-automerge.yml'),
		workflow
	)
	return [...DEPENDABOT_FILES]
}

export async function generateRenovateConfig(targetDir: string) {
	const filepath = path.join(targetDir, 'renovate.json')
	const bun = (await jsEcosystem(targetDir)) === 'bun'

	const content = `${JSON.stringify(
		{
			$schema: 'https://docs.renovatebot.com/renovate-schema.json',
			extends: ['config:recommended', ':semanticCommits', ':semanticCommitTypeAll(chore)'],
			schedule: ['before 4am on Monday'],
			prConcurrentLimit: 10,
			prHourlyLimit: 0,
			rangeStrategy: 'bump',
			packageRules: [
				{
					matchManagers: ['github-actions'],
					commitMessagePrefix: 'chore(ci):',
				},
				{
					matchManagers: bun ? ['npm', 'bun'] : ['npm'],
					commitMessagePrefix: 'chore(deps):',
				},
			],
		},
		null,
		2
	)}\n`

	await fs.writeFile(filepath, content)
}

/**
 * Scaffold `.github/workflows/codeql.yml` for the given CodeQL languages,
 * defaulting to the JS module's matrix (#283).
 *
 * Returns the files written — empty when the language has no CodeQL support at
 * all (Perl), since a workflow with an empty matrix would fail every run.
 */
export async function generateCodeQLWorkflow(
	targetDir: string,
	languages: readonly string[] = LANGUAGES.js.codeqlLanguages
): Promise<string[]> {
	if (languages.length === 0) return []

	await fs.ensureDir(path.join(targetDir, '.github', 'workflows'))
	const filepath = path.join(targetDir, '.github', 'workflows', 'codeql.yml')
	await fs.writeFile(filepath, renderCodeQLWorkflow(languages))
	return ['.github/workflows/codeql.yml']
}

export async function generateSecurityConfigs(targetDir: string, pm: PackageManager = 'pnpm') {
	await generateDependabotConfig(targetDir, pm === 'bun' ? 'bun' : 'npm')
	await generateCodeQLWorkflow(targetDir)
}
