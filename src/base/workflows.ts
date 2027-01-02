import { constants } from 'node:fs'
import path from 'node:path'
import fs from 'fs-extra'
import type { CheckResult } from './types.js'

// An entry named like a workflow can have nothing to read: a directory, a
// dangling or looping symlink, a file without read permission (#1245). Every
// listing and lookup goes through here, so none of them can crash on one.

type Entry = 'file' | 'permission denied' | 'absent' | 'directory' | 'broken link' | 'not a file'

async function entryKind(file: string): Promise<Entry> {
	try {
		const stat = await fs.stat(file)
		if (!stat.isFile()) return stat.isDirectory() ? 'directory' : 'not a file'
		await fs.access(file, constants.R_OK)
		return 'file'
	} catch (error) {
		const { code } = error as NodeJS.ErrnoException
		if (code === 'EACCES' || code === 'EPERM') return 'permission denied'
		const isLink = await fs.lstat(file).then(
			(s) => s.isSymbolicLink(),
			() => false
		)
		return isLink ? 'broken link' : 'absent'
	}
}

/** `pathExists` for something about to be read. */
export async function isReadableFile(file: string): Promise<boolean> {
	return (await entryKind(file)) === 'file'
}

/**
 * The `.yml` / `.yaml` entries of a workflows directory, sorted: `files` can be
 * read, `unreadable` can't. `hidden` means one of those may hold a workflow (no
 * permission, or a link to somewhere else), so what `files` lacks is unknown, not
 * absent. Throws like `readdir` when the directory itself can't be listed.
 */
export async function scanWorkflows(
	workflowsDir: string
): Promise<{ files: string[]; unreadable: { name: string; kind: Entry }[]; hidden: boolean }> {
	const names = (await fs.readdir(workflowsDir)).filter((f) => /\.ya?ml$/.test(f)).sort()
	const entries = await Promise.all(
		names.map(async (name) => ({ name, kind: await entryKind(path.join(workflowsDir, name)) }))
	)
	return {
		files: entries.filter((e) => e.kind === 'file').map((e) => e.name),
		unreadable: entries.filter((e) => e.kind !== 'file'),
		hidden: entries.some((e) => e.kind === 'permission denied' || e.kind === 'broken link'),
	}
}

/** The workflows that can be read. */
export async function listWorkflows(workflowsDir: string): Promise<string[]> {
	return (await scanWorkflows(workflowsDir)).files
}

/**
 * Names the entries every other check skips, so a skipped workflow never passes
 * for an audited one. Null when there are none, which adds no row to the report.
 */
export async function checkWorkflowEntries(dir: string): Promise<CheckResult | null> {
	const workflowsDir = path.join(dir, '.github', 'workflows')
	const { unreadable } = await scanWorkflows(workflowsDir).catch(() => ({ unreadable: [] }))
	if (unreadable.length === 0) return null
	const list = unreadable.map((e) => `.github/workflows/${e.name} (${e.kind})`)
	return {
		check: 'Workflow files',
		status: 'drift',
		detail: `can't be read, so no other check has seen inside: ${list.join(', ')}`,
		hint: 'Remove each entry, or replace it with a workflow file you can read',
	}
}
