import { join } from 'node:path'
import fs from 'fs-extra'
import { describe, expect, it } from 'vitest'
import {
	DEPENDABOT_AUTOMERGE_WORKFLOW,
	dependabotAutomergeWorkflowFor,
	DEPENDABOT_CONFIG,
	dependabotConfigDeltas,
	dependabotEcosystemFor,
	detectContainerEcosystems,
	dependabotIgnoreRules,
	findDependabotIgnoreRules,
	generateCodeQLWorkflow,
	generateDependabotConfig,
	generateSecurityConfigs,
	behindShaPins,
	keepActionPins,
} from '../../../src/cli/generators/security.js'
import { useTmpDir } from '../../helpers/tmp-dir.js'

const newTmpDir = useTmpDir()

// #1009: a Dockerfile's base images get no updates without a `docker` entry.
describe('Dependabot docker ecosystem', () => {
	it('adds an ungrouped build-prefixed docker entry when a Dockerfile exists', async () => {
		const dir = newTmpDir()
		await fs.writeFile(join(dir, 'Dockerfile'), 'FROM ubuntu:22.04\n')
		await generateDependabotConfig(dir)
		const content = await fs.readFile(join(dir, '.github', 'dependabot.yml'), 'utf-8')
		expect(content).toMatch(/package-ecosystem: docker\n {4}directory: \//)
		expect(content).toMatch(/package-ecosystem: docker[\s\S]*prefix: build/)
	})

	it('lists nested Dockerfile directories and a docker-compose entry', async () => {
		const dir = newTmpDir()
		await fs.outputFile(join(dir, 'services', 'api', 'Dockerfile'), 'FROM node:22\n')
		await fs.outputFile(join(dir, 'docker-compose.yml'), 'services: {}\n')
		await generateDependabotConfig(dir)
		const content = await fs.readFile(join(dir, '.github', 'dependabot.yml'), 'utf-8')
		expect(content).toMatch(/package-ecosystem: docker\n {4}directory: \/services\/api/)
		expect(content).toMatch(/package-ecosystem: docker-compose/)
	})

	it('adds nothing without container files, and ignores node_modules', async () => {
		const dir = newTmpDir()
		await fs.outputFile(join(dir, 'node_modules', 'x', 'Dockerfile'), 'FROM a\n')
		await generateDependabotConfig(dir)
		const content = await fs.readFile(join(dir, '.github', 'dependabot.yml'), 'utf-8')
		expect(content).not.toMatch(/package-ecosystem: docker/)
	})

	it('reports a delta only when the config lacks a needed ecosystem', async () => {
		const dir = newTmpDir()
		await fs.writeFile(join(dir, 'Dockerfile'), 'FROM alpine\n')
		const containers = await detectContainerEcosystems(dir)
		expect(dependabotConfigDeltas(DEPENDABOT_CONFIG, 'npm', containers)).toEqual([
			'missing `docker` ecosystem',
		])
		await generateDependabotConfig(dir)
		const content = await fs.readFile(join(dir, '.github', 'dependabot.yml'), 'utf-8')
		expect(dependabotConfigDeltas(content, 'npm', containers)).toEqual([])
	})
})

describe('generateDependabotConfig', () => {
	it('writes .github/dependabot.yml with npm and github-actions ecosystems', async () => {
		const dir = newTmpDir()
		await generateDependabotConfig(dir)
		const filepath = join(dir, '.github', 'dependabot.yml')
		expect(await fs.pathExists(filepath)).toBe(true)
		const content = await fs.readFile(filepath, 'utf-8')
		expect(content).toMatch(/package-ecosystem: npm/)
		expect(content).toMatch(/package-ecosystem: github-actions/)
		expect(content).toMatch(/interval: monthly/)
		expect(content).toMatch(/open-pull-requests-limit: 5/)
		// `schedule.day` is weekly-only and must be a weekday name — invalid under
		// monthly, which already runs on the 1st. Guard against it regressing.
		expect(content).not.toMatch(/^\s*day:/m)
		// cooldown lets fresh releases settle so a same-day bump can't trip the
		// minimumReleaseAge supply-chain check in CI.
		expect(content).toMatch(/cooldown:\s*\n\s*default-days: 7/)
	})

	it('uses the canonical safe-tier + major-tier grouping', async () => {
		const dir = newTmpDir()
		await generateDependabotConfig(dir)
		const content = await fs.readFile(join(dir, '.github', 'dependabot.yml'), 'utf-8')
		expect(content).toMatch(/^\s*production-minor:/m)
		expect(content).toMatch(/^\s*dev-minor:/m)
		expect(content).toMatch(/^\s*major-updates:/m)
	})

	it('also scaffolds the auto-merge workflow and returns both paths', async () => {
		const dir = newTmpDir()
		const written = await generateDependabotConfig(dir)
		const workflow = join(dir, '.github', 'workflows', 'dependabot-automerge.yml')
		expect(await fs.pathExists(workflow)).toBe(true)
		const content = await fs.readFile(workflow, 'utf-8')
		expect(content).toMatch(/dependabot\/fetch-metadata/)
		expect(content).toMatch(/gh pr merge --auto --squash/)
		expect(written).toEqual([
			'.github/dependabot.yml',
			'.github/workflows/dependabot-automerge.yml',
		])
	})

	// #423 + #452: production bumps ship to consumers of a published package, so
	// the auto-merge gate is (dev-minor OR the github-actions ecosystem) *and*
	// the semver type *and* the consumer-facing gate.
	//
	// Asserted whole rather than clause by clause: every exclusion this file
	// exists to defend lives in this one expression, and a partial match would
	// pass on an expression that dropped one of them.
	it('gates auto-merge on the group or ecosystem, the semver type, and the ships-check', async () => {
		const dir = newTmpDir()
		await generateDependabotConfig(dir)
		const content = await fs.readFile(
			join(dir, '.github', 'workflows', 'dependabot-automerge.yml'),
			'utf-8'
		)
		const expression = content.match(/^ {8}if: \|\n([\s\S]*?)\n {8}run:/m)?.[1]
		expect(expression).toBeDefined()
		expect(expression?.replace(/^ {10}/gm, '')).toBe(
			[
				"steps.gate.outputs.safe == 'true' &&",
				"(steps.metadata.outputs.dependency-group == 'dev-minor' ||",
				"steps.metadata.outputs.package-ecosystem == 'github-actions') &&",
				"(steps.metadata.outputs.update-type == 'version-update:semver-patch' ||",
				"steps.metadata.outputs.update-type == 'version-update:semver-minor')",
			].join('\n')
		)
		expect(content).not.toMatch(/'production-minor'/)
	})

	// #452: the ecosystem arm is an alternative to the group, not to the semver
	// clause — an `actions/checkout@v7 → v8` is still a human's call.
	it('leaves major github-actions bumps to a human', async () => {
		const dir = newTmpDir()
		await generateDependabotConfig(dir)
		const content = await fs.readFile(
			join(dir, '.github', 'workflows', 'dependabot-automerge.yml'),
			'utf-8'
		)
		const expression = content.match(/^ {8}if: \|\n([\s\S]*?)\n {8}run:/m)?.[1] ?? ''
		// The ecosystem arm sits inside the parenthesised group alternation, so
		// the semver clause that follows still applies to it.
		expect(expression).toMatch(
			/\(steps\.metadata\.outputs\.dependency-group == 'dev-minor' \|\|\s*steps\.metadata\.outputs\.package-ecosystem == 'github-actions'\) &&/
		)
		expect(expression).not.toMatch(/semver-major/)
	})

	// The gate names a group that the paired dependabot.yml has to declare —
	// rename one without the other and auto-merge silently stops firing.
	it('gates on a group the paired dependabot.yml actually declares', async () => {
		const dir = newTmpDir()
		await generateDependabotConfig(dir)
		const config = await fs.readFile(join(dir, '.github', 'dependabot.yml'), 'utf-8')
		const workflow = await fs.readFile(
			join(dir, '.github', 'workflows', 'dependabot-automerge.yml'),
			'utf-8'
		)
		const group = workflow.match(/dependency-group == '([^']+)'/)?.[1]
		expect(group).toBeDefined()
		expect(config).toMatch(new RegExp(`^\\s*${group}:`, 'm'))
	})
})

// #458: `dependency-type: development` is Dependabot's classification, not a
// safety property — a package in both devDependencies and peerDependencies is
// filed as development and lands in dev-minor, while peerDependencies are part
// of what a published package hands its consumers. This repo had 32 such
// packages and 13 rode a single "dev-only" group PR.
//
// The gate is shell, so the test runs the shell. A string assertion would pass
// on a script that never sets `safe` at all.
describe('the auto-merge consumer-facing gate', () => {
	/** The `run:` body of the `id: gate` step, dedented to a runnable script. */
	function gateScript(): string {
		const step = DEPENDABOT_AUTOMERGE_WORKFLOW.split(/^ {6}- name: Check whether/m)[1]
		const body = step?.match(/ {8}run: \|\n([\s\S]*?)\n(?= {6}(?:#|-))/)?.[1]
		if (!body) throw new Error('could not extract the gate script from the workflow')
		return body
			.split('\n')
			.map((l) => l.replace(/^ {10}/, ''))
			.join('\n')
	}

	/**
	 * Run the gate against a throwaway git repo. `git ls-files` only sees tracked
	 * files, so the manifests have to be added — which is also the real behaviour
	 * we depend on.
	 */
	async function runGate(
		manifests: Record<string, unknown>,
		names: string
	): Promise<'true' | 'false'> {
		const dir = newTmpDir()
		for (const [file, json] of Object.entries(manifests)) {
			await fs.outputJson(join(dir, file), json)
		}
		const out = join(dir, 'gh-output')
		await fs.writeFile(out, '')
		await fs.writeFile(join(dir, 'gate.sh'), gateScript())

		const { execFile } = await import('node:child_process')
		const { promisify } = await import('node:util')
		const run = promisify(execFile)
		await run('git', ['init', '-q'], { cwd: dir })
		await run('git', ['add', '-A'], { cwd: dir })
		await run('bash', ['gate.sh'], {
			cwd: dir,
			env: { ...process.env, NAMES: names, GITHUB_OUTPUT: out },
		})
		const written = await fs.readFile(out, 'utf-8')
		return written.trim().endsWith('safe=true') ? 'true' : 'false'
	}

	const MANIFEST = {
		'package.json': {
			name: 'published',
			devDependencies: { knip: '^5.0.0', typescript: '^5.0.0' },
			peerDependencies: { typescript: '^5.0.0' },
			dependencies: { chalk: '^5.0.0' },
		},
	}

	it('passes a bump that reaches no consumer', async () => {
		expect(await runGate(MANIFEST, 'knip')).toBe('true')
	})

	// The whole point: `typescript` is a devDependency *and* a peerDependency, so
	// Dependabot files it under dev-minor. It still ships.
	it('stands down when a bumped package is a peerDependency', async () => {
		expect(await runGate(MANIFEST, 'knip,typescript')).toBe('false')
	})

	// #452: a CI action bump reports names like `actions/checkout`, which appear
	// in no manifest — so the gate resolves safe and the ecosystem arm decides.
	it('passes a CI action bump, whose names are in no manifest', async () => {
		expect(await runGate(MANIFEST, 'actions/checkout,actions/setup-node')).toBe('true')
	})

	it('stands down on a runtime dependency', async () => {
		expect(await runGate(MANIFEST, 'chalk')).toBe('false')
	})

	// A private workspace publishes nothing, so its deps reach nobody — flagging
	// them would train the reader to ignore the gate.
	it('ignores the manifests of private workspaces', async () => {
		const withDocs = {
			...MANIFEST,
			'apps/docs/package.json': { name: 'docs', private: true, dependencies: { react: '^19.0.0' } },
		}
		expect(await runGate(withDocs, 'react')).toBe('true')
	})

	it('reads workspace manifests that do publish', async () => {
		const withPkg = {
			...MANIFEST,
			'packages/ui/package.json': { name: 'ui', peerDependencies: { react: '^19.0.0' } },
		}
		expect(await runGate(withPkg, 'react')).toBe('false')
	})

	// Nothing to check means nothing was verified. Failing open here would be the
	// #423 hole reopened, quietly.
	it('fails closed when no dependency names are reported', async () => {
		expect(await runGate(MANIFEST, '')).toBe('false')
	})
})

describe('dependabotIgnoreRules', () => {
	// The rule that went missing in rtorcato/browser-common (#422) — apps/docs is
	// pinned to TypeScript ~5.6.3 by hand, and regenerating deleted the pin.
	const BROWSER_COMMON = `version: 2
updates:
  - package-ecosystem: npm
    directory: /
    ignore:
      # apps/docs is deliberately pinned to TypeScript ~5.6.3 — TS 7 removed
      # \`baseUrl\`, so a TS major is a migration to do by hand.
      - dependency-name: typescript
        update-types:
          - version-update:semver-major
    groups:
      major-updates:
        update-types:
          - major
`

	it('names each ignored dependency', () => {
		expect(dependabotIgnoreRules(BROWSER_COMMON)).toEqual(['typescript'])
	})

	it('does not count an entry’s own update-types list as extra rules', () => {
		// `- version-update:semver-major` is a list item too, just a deeper one.
		expect(dependabotIgnoreRules(BROWSER_COMMON)).toHaveLength(1)
	})

	it('finds rules under every ecosystem block, quoted or not', () => {
		const content = `updates:
  - package-ecosystem: npm
    ignore:
      - dependency-name: "eslint"
      - dependency-name: 'react'
        versions: ['>=19']
  - package-ecosystem: github-actions
    ignore:
      - dependency-name: actions/checkout
`
		expect(dependabotIgnoreRules(content)).toEqual(['eslint', 'react', 'actions/checkout'])
	})

	it('still reports a rule whose dependency-name it cannot read', () => {
		const content = `    ignore:
      - versions:
          - 4.x
`
		expect(dependabotIgnoreRules(content)).toEqual(['<unnamed rule>'])
	})

	it('finds nothing in the canonical config, an empty list, or a comment', () => {
		expect(dependabotIgnoreRules(DEPENDABOT_CONFIG)).toEqual([])
		expect(dependabotIgnoreRules('    ignore: []\n')).toEqual([])
		expect(dependabotIgnoreRules('    # ignore:\n    #  - dependency-name: x\n')).toEqual([])
	})
})

describe('findDependabotIgnoreRules', () => {
	it('returns null when the repo has no config, and when the config has no rules', async () => {
		const dir = newTmpDir()
		expect(await findDependabotIgnoreRules(dir)).toBeNull()
		await generateDependabotConfig(dir)
		expect(await findDependabotIgnoreRules(dir)).toBeNull()
	})

	it('reports the .yaml spelling too', async () => {
		const dir = newTmpDir()
		await fs.outputFile(
			join(dir, '.github', 'dependabot.yaml'),
			'updates:\n  - package-ecosystem: npm\n    ignore:\n      - dependency-name: typescript\n'
		)
		expect(await findDependabotIgnoreRules(dir)).toEqual({
			file: '.github/dependabot.yaml',
			rules: ['typescript'],
		})
	})
})

// #694: a PR the workflow declines gets an owner and one comment saying why.
// Run the shell against a stub `gh` that logs its calls.
describe('the auto-merge hand-off to a human', () => {
	async function runHandOff(env: Record<string, string>, existing = ''): Promise<string> {
		const step = DEPENDABOT_AUTOMERGE_WORKFLOW.split(/^ {6}- name: Hand the PR/m)[1]
		const body = step?.match(/ {8}run: \|\n([\s\S]*)$/)?.[1]
		if (!body) throw new Error('could not extract the hand-off script from the workflow')
		const dir = newTmpDir()
		await fs.writeFile(join(dir, 'hand.sh'), body.replace(/^ {10}/gm, ''))
		await fs.outputFile(
			join(dir, 'bin', 'gh'),
			'#!/bin/bash\necho "gh $*" >> "$LOG"\n[ "$2" = --paginate ] && printf "%s" "$EXISTING"\nexit 0\n',
			{ mode: 0o755 }
		)
		const { execFile } = await import('node:child_process')
		const { promisify } = await import('node:util')
		await promisify(execFile)('bash', ['hand.sh'], {
			cwd: dir,
			env: {
				...process.env,
				PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
				LOG: join(dir, 'log'),
				EXISTING: existing,
				REPO: 'o/r',
				PR_NUMBER: '5',
				PR_URL: 'https://github.com/o/r/pull/5',
				OWNER: 'owner',
				REASON: '',
				UPDATE_TYPE: '',
				...env,
			},
		})
		return fs.readFile(join(dir, 'log'), 'utf-8')
	}

	it('comments why and assigns the owner on a major bump', async () => {
		const log = await runHandOff({ UPDATE_TYPE: 'version-update:semver-major' })
		expect(log).toMatch(/gh pr comment .*--body <!-- dependabot-automerge:manual-review -->/)
		expect(log).toMatch(/major version bump/)
		expect(log).toMatch(/gh pr edit .* --add-assignee owner/)
	})

	it("carries the gate's reason through", async () => {
		const log = await runHandOff({ REASON: 'chalk ships to consumers of this package' })
		expect(log).toMatch(/Not auto-merged: chalk ships to consumers/)
	})

	it('edits the existing comment instead of adding another', async () => {
		const log = await runHandOff({ UPDATE_TYPE: 'version-update:semver-major' }, '111\n222')
		expect(log).toMatch(/gh api -X PATCH repos\/o\/r\/issues\/comments\/111 /)
		expect(log).not.toMatch(/gh pr comment/)
	})
})

// A bare #NNN in a consumer's file links to that repo's own issue (#880).
describe('rendered comments carry no bare issue refs', () => {
	const bare = /(^|[^\w/])#\d+/m

	it('auto-merge workflow', () => {
		expect(DEPENDABOT_AUTOMERGE_WORKFLOW).not.toMatch(bare)
	})

	it('dependabot config', () => {
		expect(DEPENDABOT_CONFIG).not.toMatch(bare)
	})
})

describe('generateCodeQLWorkflow', () => {
	it('writes .github/workflows/codeql.yml referencing codeql-action', async () => {
		const dir = newTmpDir()
		await generateCodeQLWorkflow(dir)
		const filepath = join(dir, '.github', 'workflows', 'codeql.yml')
		expect(await fs.pathExists(filepath)).toBe(true)
		const content = await fs.readFile(filepath, 'utf-8')
		expect(content).toMatch(/github\/codeql-action\/init/)
		expect(content).toMatch(/github\/codeql-action\/analyze/)
		expect(content).toMatch(/javascript-typescript/)
	})
})

describe('generateSecurityConfigs', () => {
	it('writes both dependabot and codeql configs', async () => {
		const dir = newTmpDir()
		await generateSecurityConfigs(dir)
		expect(await fs.pathExists(join(dir, '.github', 'dependabot.yml'))).toBe(true)
		expect(await fs.pathExists(join(dir, '.github', 'workflows', 'codeql.yml'))).toBe(true)
	})
})

// #746: `rules.dependabot.onPr` swaps the merge for a label, nothing else.
describe('dependabotAutomergeWorkflowFor', () => {
	async function workflowFor(rules?: unknown): Promise<string> {
		const dir = newTmpDir()
		if (rules !== undefined) {
			await fs.writeJson(join(dir, '.repo-tooling.json'), {
				version: 4,
				record: { config: {}, assets: {}, writtenBy: 'x', writtenAt: 'y' },
				rules,
			})
		}
		return dependabotAutomergeWorkflowFor(dir)
	}

	it('defaults to the auto-merge workflow', async () => {
		expect(await workflowFor()).toBe(DEPENDABOT_AUTOMERGE_WORKFLOW)
		// gh pr merge --auto needs contents: write.
		expect(DEPENDABOT_AUTOMERGE_WORKFLOW).toMatch(/^ {2}contents: write$/m)
		expect(await workflowFor({ dependabot: { onPr: 'automerge' } })).toBe(
			DEPENDABOT_AUTOMERGE_WORKFLOW
		)
	})

	it('labels instead of merging when onPr is label', async () => {
		const wf = await workflowFor({ dependabot: { onPr: 'label', label: 'ai-review' } })
		expect(wf).not.toMatch(/gh pr merge/)
		expect(wf).toMatch(/gh pr edit "\$PR_URL" --add-label "\$LABEL"/)
		expect(wf).toMatch(/LABEL: "ai-review"/)
		// Nothing in label mode writes repo contents (#819).
		expect(wf).toMatch(/^ {2}contents: read$/m)
		expect(wf).not.toMatch(/contents: write/)
		expect(wf).toMatch(/^ {2}pull-requests: write$/m)
		// The hand-to-a-human step and its gates are untouched.
		expect(wf).toMatch(/if: steps\.merge\.outcome == 'skipped'/)
		expect(wf).toMatch(/steps\.gate\.outputs\.safe == 'true'/)
	})

	// #1010 acceptance: a repo that declared language none can set label mode.
	it('honours onPr label in a language-none repo', async () => {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, '.repo-tooling.json'), {
			version: 4,
			record: { config: { language: 'none' }, assets: {}, writtenBy: 'x', writtenAt: 'y' },
			rules: { dependabot: { onPr: 'label', label: 'ai-review' } },
		})
		const wf = await dependabotAutomergeWorkflowFor(dir)
		expect(wf).not.toMatch(/gh pr merge/)
		expect(wf).toMatch(/LABEL: "ai-review"/)
	})

	it('falls back to a default label', async () => {
		expect(await workflowFor({ dependabot: { onPr: 'label' } })).toMatch(/LABEL: "needs-review"/)
	})
})

// #873: regenerating must not trade an immutable pin for a mutable tag.
describe('keepActionPins', () => {
	const sha = 'c'.repeat(40)
	const rendered = 'steps:\n  - uses: actions/checkout@v7\n  - uses: dependabot/fetch-metadata@v3\n'

	it('keeps a SHA pin at or ahead of the preset, comment and all', () => {
		const existing = `  - uses: actions/checkout@${sha} # v7.0.1\n  - uses: dependabot/fetch-metadata@${sha}  # v4.0.0\n`
		expect(keepActionPins(rendered, existing)).toBe(
			`steps:\n  - uses: actions/checkout@${sha} # v7.0.1\n  - uses: dependabot/fetch-metadata@${sha}  # v4.0.0\n`
		)
	})

	it('keeps a SHA pin whose version it cannot read', () => {
		expect(keepActionPins(rendered, `uses: actions/checkout@${sha}\n`)).toContain(
			`uses: actions/checkout@${sha}\n`
		)
	})

	it('keeps a SHA pin behind the preset rather than swap it for a tag (#886)', () => {
		const existing = `uses: actions/checkout@${sha} # v6.0.0\n`
		expect(keepActionPins(rendered, existing)).toContain(`uses: actions/checkout@${sha} # v6.0.0\n`)
	})

	it('moves a tag that is behind the preset up to it', () => {
		expect(keepActionPins(rendered, 'uses: dependabot/fetch-metadata@v2\n')).toBe(rendered)
	})

	it('keeps a tag ahead of the preset', () => {
		expect(keepActionPins(rendered, 'uses: actions/checkout@v8\n')).toContain(
			'uses: actions/checkout@v8\n'
		)
	})
})

describe('behindShaPins (#886)', () => {
	const sha = 'c'.repeat(40)
	const rendered = 'steps:\n  - uses: actions/checkout@v7\n  - uses: dependabot/fetch-metadata@v3\n'

	it('names a SHA pin behind the preset', () => {
		const existing = `uses: actions/checkout@${sha} # v6.0.0\nuses: dependabot/fetch-metadata@${sha} # v3.1.0\n`
		expect(behindShaPins(rendered, existing)).toEqual(['actions/checkout (v6.0.0 < v7)'])
	})

	it('ignores tags, unreadable SHAs and pins at or ahead of the preset', () => {
		const existing = `uses: actions/checkout@v6\nuses: dependabot/fetch-metadata@${sha}\n`
		expect(behindShaPins(rendered, existing)).toEqual([])
		expect(behindShaPins(rendered, `uses: actions/checkout@${sha} # v7.0.1\n`)).toEqual([])
	})
})

describe('package.json beside go.mod (#1102)', () => {
	it.each([
		['a JS app', { dependencies: { next: '1' } }, ['npm', 'gomod']],
		['a Go module with JS tooling', { devDependencies: { husky: '1' } }, ['gomod', 'npm']],
		['a Go module with a scripts-only package.json', { scripts: { docs: 'x' } }, ['gomod']],
	])('covers the manifests of %s', async (_name, pkg, expected) => {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, 'package.json'), pkg)
		await fs.writeFile(join(dir, 'go.mod'), 'module example.com/x\n')
		const ecosystem = (await dependabotEcosystemFor(dir)) as string
		await generateDependabotConfig(dir, ecosystem)
		const content = await fs.readFile(join(dir, '.github', 'dependabot.yml'), 'utf-8')
		const written = [...content.matchAll(/package-ecosystem: (\S+)/g)].map((m) => m[1])
		expect(written).toEqual([...expected, 'github-actions'])
		const containers = await detectContainerEcosystems(dir)
		expect(dependabotConfigDeltas(content, ecosystem, containers)).toEqual([])
	})

	it('reports the second manifest as missing', async () => {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, 'package.json'), { main: './index.js' })
		await fs.writeFile(join(dir, 'go.mod'), 'module example.com/x\n')
		const containers = await detectContainerEcosystems(dir)
		expect(dependabotConfigDeltas(DEPENDABOT_CONFIG, 'npm', containers)).toEqual([
			'missing `gomod` ecosystem',
		])
	})
})

describe('package.json beside Cargo.toml (#1095)', () => {
	it.each([
		['a JS app', { dependencies: { next: '1' } }, ['npm', 'cargo']],
		[
			'a crate with JS tooling',
			{ devDependencies: { husky: '1' } },
			['cargo', 'rust-toolchain', 'npm'],
		],
		[
			'a crate with a scripts-only package.json',
			{ scripts: { docs: 'x' } },
			['cargo', 'rust-toolchain'],
		],
	])('covers the manifests of %s', async (_name, pkg, expected) => {
		const dir = newTmpDir()
		await fs.writeJson(join(dir, 'package.json'), pkg)
		await fs.writeFile(join(dir, 'Cargo.toml'), '[workspace]\n')
		const ecosystem = (await dependabotEcosystemFor(dir)) as string
		await generateDependabotConfig(dir, ecosystem)
		const content = await fs.readFile(join(dir, '.github', 'dependabot.yml'), 'utf-8')
		const written = [...content.matchAll(/package-ecosystem: (\S+)/g)].map((m) => m[1])
		expect(written).toEqual([...expected, 'github-actions'])
		const containers = await detectContainerEcosystems(dir)
		expect(dependabotConfigDeltas(content, ecosystem, containers)).toEqual([])
	})
})

describe('Python beside another language (#1089)', () => {
	it('gives a nested uv project its own uv block and a pip one its own pip block', async () => {
		const dir = newTmpDir()
		await fs.writeFile(join(dir, 'package.json'), '{"name":"root"}')
		await fs.outputFile(join(dir, 'packages/locked/pyproject.toml'), '[project]\nname = "a"\n')
		await fs.outputFile(join(dir, 'packages/locked/uv.lock'), 'version = 1\n')
		await fs.outputFile(join(dir, 'packages/legacy/pyproject.toml'), '[project]\nname = "b"\n')
		const containers = await detectContainerEcosystems(dir)
		expect(containers.uv).toEqual(['/packages/locked'])
		expect(containers.pip).toEqual(['/packages/legacy'])

		await generateDependabotConfig(dir)
		const content = await fs.readFile(join(dir, '.github', 'dependabot.yml'), 'utf-8')
		expect(content).toMatch(/package-ecosystem: uv\n\s+directory: \/packages\/locked/)
		expect(content).toMatch(/package-ecosystem: pip\n\s+directory: \/packages\/legacy/)
		expect(dependabotConfigDeltas(content, 'npm', containers)).toEqual([])
		expect(dependabotConfigDeltas(DEPENDABOT_CONFIG, 'npm', containers)).toEqual([
			'missing `uv` ecosystem',
			'missing `pip` ecosystem',
		])
	})

	it('does not double-list a Python repo’s own root manifest', async () => {
		const dir = newTmpDir()
		await fs.writeFile(join(dir, 'pyproject.toml'), '[project]\nname = "a"\n')
		const containers = await detectContainerEcosystems(dir)
		expect(containers.pip).toEqual([])
		expect(containers.uv).toEqual([])
	})
})
