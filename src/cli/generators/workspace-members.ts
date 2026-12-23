/**
 * Adding workspace members without rewriting what the repo already declares.
 * `.` matters: a workspace that omits it hides the root package from Changesets,
 * and `changeset version` fails on it (#1208).
 */

/**
 * Adds the missing `entries` to the `packages:` list of a pnpm-workspace.yaml,
 * creating the list when there is none. Returns null when `packages` is written
 * in a form this doesn't edit (an inline `[…]` list, a quoted key). Line endings
 * are kept.
 */
export function listInWorkspaceYaml(yaml: string, entries: string[]): string | null {
	const eol = yaml.includes('\r\n') ? '\r\n' : '\n'
	const lines = yaml.split(/\r?\n/)
	const at = lines.findIndex((l) => /^packages:\s*(#.*)?$/.test(l))
	if (at === -1) {
		if (/^['"]?packages['"]?\s*:/m.test(yaml)) return null
		const block = ['packages:', ...entries.map((e) => `  - '${e}'`), ''].join(eol)
		return yaml.trim() ? `${yaml.replace(/(\r?\n)*$/, eol)}${eol}${block}` : block
	}
	const items: string[] = []
	let indent: string | undefined
	for (const l of lines.slice(at + 1)) {
		if (/^\s*(#.*)?$/.test(l)) continue
		const item = /^(\s*)-\s+(.*)$/.exec(l)
		if (!item) {
			// An indented line that is no item: a `[…]` list on the next line, say.
			if (indent === undefined && /^\s/.test(l)) return null
			break
		}
		// New items copy the list's own indent: mixing two is invalid YAML.
		indent ??= item[1]
		items.push(
			(item[2] ?? '')
				.replace(/\s+#.*$/, '')
				.trim()
				.replace(/^['"]|['"]$/g, '')
		)
	}
	const missing = entries.filter((e) => !items.includes(e))
	if (missing.length === 0) return yaml
	lines.splice(at + 1, 0, ...missing.map((e) => `${indent ?? '  '}- '${e}'`))
	return lines.join(eol)
}

/**
 * `listInWorkspaceYaml` for package.json `workspaces`, in the array or
 * `{ packages }` form. `.` goes first, anything else last. Returns `field`
 * itself when there is nothing to add or the form isn't one of those.
 */
export function listInWorkspacesField(field: unknown, entries: string[]): unknown {
	if (field === undefined) return entries
	if (Array.isArray(field)) {
		const missing = entries.filter((e) => !field.includes(e))
		if (missing.length === 0) return field
		return [...missing.filter((e) => e === '.'), ...field, ...missing.filter((e) => e !== '.')]
	}
	if (typeof field !== 'object' || field === null) return field
	const { packages } = field as { packages?: unknown }
	const next = listInWorkspacesField(packages, entries)
	return next === packages ? field : { ...field, packages: next }
}
