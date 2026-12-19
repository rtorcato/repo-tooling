/**
 * The in-place fix for a `ci` gate that still uses the deny-list (#1129).
 *
 * Every language's GitHub Actions fixer would otherwise regenerate ci.yml, which
 * drops the repo's own jobs and steps. When the gate is the only finding, they
 * all call this first and swap the one gate line instead.
 */
import path from 'node:path'
import { onlyGateDenyListDrift } from './checks.js'
import { replaceDenyListGate } from './ci.js'
import fs from './safe-fs.js'
import type { CheckResult } from './types.js'

const CI_WORKFLOW = '.github/workflows/ci.yml'

/**
 * `{ filesWritten }` once the gate line is replaced, or null when the finding is
 * about more than the gate (or the line is gone), so the caller carries on with
 * its own fix.
 */
export async function fixDenyListGate(ctx: {
	targetDir: string
	root?: string
	result: CheckResult
}): Promise<{ filesWritten: string[] } | null> {
	if (ctx.result.check !== 'GitHub Actions' || !onlyGateDenyListDrift(ctx.result.detail))
		return null
	// Workflows live at the repo root, whatever `-d` points at.
	const file = path.join(ctx.root ?? ctx.targetDir, CI_WORKFLOW)
	if (!(await fs.pathExists(file))) return null
	const fixed = replaceDenyListGate(await fs.readFile(file, 'utf-8'))
	if (fixed === null) return null
	await fs.writeFile(file, fixed)
	// Relative to targetDir, like every other output.
	return { filesWritten: [path.relative(ctx.targetDir, file)] }
}
