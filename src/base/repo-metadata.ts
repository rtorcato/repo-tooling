import { type GhExec, gitRoot, probeFailureReason, realGhExec } from './github-settings.js'
import type { CheckResult } from './types.js'

/**
 * The repo's GitHub description and topics (#1057). They are how a repo is
 * found on GitHub and how its listing reads, and a new repo ships without
 * either unless someone remembers. Read-only: doctor never edits repo
 * metadata, it hands over the `gh repo edit` command instead.
 *
 * - no description, or no topics → drift (fails the run)
 * - fewer than {@link MIN_TOPICS} topics → optional-missing (a warning; never fails)
 * - no GitHub remote, gh missing or unauthenticated, offline → skipped
 *
 * On the same `gh` seam as github-settings.ts: one call to the REST repo
 * endpoint, which carries both fields. gh expands `{owner}/{repo}` from the
 * remote itself.
 */

export const REPO_METADATA_CHECK = 'Repository metadata'
const CHECK = REPO_METADATA_CHECK

/** Below this many topics the repo is listed, but thinly. */
export const MIN_TOPICS = 3

const skip = (reason: string): CheckResult => ({
	check: CHECK,
	status: 'skipped',
	detail: `skipped — ${reason}`,
})

/** The exact command to set what is missing; placeholders for the values only the owner can pick. */
function editHint(nwo: string, needDescription: boolean, needTopics: boolean): string {
	const args = [
		needDescription ? '--description "<one-line summary>"' : '',
		needTopics ? '--add-topic <topic-a>,<topic-b>,<topic-c>' : '',
	]
		.filter(Boolean)
		.join(' ')
	return `Run \`gh repo edit ${nwo} ${args}\`. doctor never edits repo metadata itself`
}

export async function checkRepoMetadata(target: string, exec?: GhExec): Promise<CheckResult> {
	// Cheap gate first: no .git → never spawn (keeps tmp-dir doctor runs offline).
	const dir = await gitRoot(target)
	if (!dir) return skip('not a git repository')
	const gh: GhExec = exec ?? ((args, stdin) => realGhExec(args, stdin, dir))

	const r = await gh(['api', 'repos/{owner}/{repo}'])
	if (!r.ok) return skip(probeFailureReason(r))
	let d: Record<string, unknown>
	try {
		d = JSON.parse(r.stdout)
	} catch {
		return skip('could not parse gh output')
	}
	const nwo = typeof d.full_name === 'string' ? d.full_name : undefined
	if (!nwo) return skip('no GitHub remote')
	// An absent `topics` field is unreadable, not empty: skip rather than fail.
	if (!Array.isArray(d.topics)) return skip('gh returned no topics field')

	const description = typeof d.description === 'string' ? d.description.trim() : ''
	const topics = d.topics.filter((t): t is string => typeof t === 'string' && t.length > 0)

	const gaps = [!description && 'no description', topics.length === 0 && 'no topics'].filter(
		(g): g is string => Boolean(g)
	)
	if (gaps.length)
		return {
			check: CHECK,
			status: 'drift',
			detail: `${nwo} has ${gaps.join(' and ')}`,
			hint: editHint(nwo, !description, topics.length === 0),
		}
	if (topics.length < MIN_TOPICS)
		return {
			check: CHECK,
			status: 'optional-missing',
			detail: `only ${topics.length} topic(s) (${topics.join(', ')}); ${MIN_TOPICS}+ make the repo findable`,
			hint: editHint(nwo, false, true),
		}
	return {
		check: CHECK,
		status: 'ok',
		detail: `description set; ${topics.length} topics`,
	}
}
