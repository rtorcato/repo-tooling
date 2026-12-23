import path from 'node:path'
import { pinActions } from '../../base/action-pins.js'
import { detectPackageManagerIn, packageManagerCommands } from '../../base/package-manager.js'
import fs from '../../base/safe-fs.js'

type Pkg = Record<string, unknown> | null

const DOCS_WORKFLOW = `name: 📚 Docs
on:
  push:
    branches: [main]
jobs:
  docs:
    runs-on: ubuntu-latest
    permissions:
      contents: write
    steps:
      - uses: actions/checkout@v7
      - uses: pnpm/action-setup@v6
      - uses: actions/setup-node@v7
        with:
          node-version: 22
          cache: pnpm
      - run: pnpm install --frozen-lockfile
      - run: pnpm docs
      - uses: peaceiris/actions-gh-pages@v4
        with:
          github_token: \${{ secrets.GITHUB_TOKEN }}
          publish_dir: ./docs
`

/**
 * {@link DOCS_WORKFLOW} for a Bun repo (#1183). Node stays: typedoc runs on it.
 * Only Bun's download cache is restored, never `node_modules`: this job can
 * write to the repo (#1196).
 */
const BUN_DOCS_WORKFLOW = DOCS_WORKFLOW.replace(
	'pnpm/action-setup@v6',
	'oven-sh/setup-bun@v2'
).replace(
	`          cache: pnpm
      - run: pnpm install --frozen-lockfile
      - run: pnpm docs
`,
	`      - uses: actions/cache@v6
        with:
          path: ~/.bun/install/cache
          key: \${{ runner.os }}-bun-\${{ hashFiles(${packageManagerCommands('bun').lockfileHash}) }}
          restore-keys: |
            \${{ runner.os }}-bun-
      - run: bun install --frozen-lockfile
      - run: bun run docs
`
)

export async function generateTypedocConfig(pkg: Pkg, targetDir: string) {
	const name = (pkg?.name as string | undefined) ?? 'My Library'
	const config = {
		extends: ['@rtorcato/repo-tooling/typedoc'],
		entryPoints: ['./src/index.ts'],
		name,
	}
	await fs.writeJson(path.join(targetDir, 'typedoc.json'), config, { spaces: 2 })
}

/** The path written, or null when a docs.yml already exists — never replaced (#629). */
export async function generateTypedocWorkflow(targetDir: string): Promise<string | null> {
	const rel = '.github/workflows/docs.yml'
	const workflowPath = path.join(targetDir, rel)
	if (await fs.pathExists(workflowPath)) return null
	const bun = (await detectPackageManagerIn(targetDir)) === 'bun'
	await fs.outputFile(workflowPath, pinActions(bun ? BUN_DOCS_WORKFLOW : DOCS_WORKFLOW))
	return rel
}
