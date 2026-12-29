/**
 * Immutable pins for the GitHub Actions the generators emit (#985).
 *
 * A mutable tag such as `actions/checkout@v7` can be moved, so a compromised
 * tag runs attacker code in a consumer's CI, and in a release workflow that job
 * holds an OIDC token. Every generated `uses:` is therefore rewritten to the
 * tag's commit SHA with a `# vX.Y.Z` comment, which is the form Dependabot
 * keeps current. The templates keep the readable tag and `pinActions` swaps it
 * on the way out, so there is one table to refresh instead of a SHA per call site.
 *
 * Dependabot cannot see this table: bump the entries by hand when an action's
 * major moves. Consumers' own Dependabot then updates what they scaffolded.
 */
export const PINS: Record<string, string> = {
	'actions/checkout@v7': '3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
	'actions/setup-node@v7': '8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0',
	'pnpm/action-setup@v6': '73e46992e05b19abd31f2f3c20e0e7370d762115 # v6.1.1',
	'oven-sh/setup-bun@v2': '0c5077e51419868618aeaa5fe8019c62421857d6 # v2.2.0',
	'actions/cache@v6': '55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0',
	'actions/upload-artifact@v7': 'cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2',
	'actions/configure-pages@v6': '45bfe0192ca1faeb007ade9deae92b16b8254a0d # v6.0.0',
	'actions/upload-pages-artifact@v5': 'fc324d3547104276b827a68afc52ff2a11cc49c9 # v5.0.0',
	'actions/deploy-pages@v5': '368f82528645a54fb793d4d04e342629a3f51346 # v5.0.1',
	'dependabot/fetch-metadata@v3': '25dd0e34f4fe68f24cc83900b1fe3fe149efef98 # v3.1.0',
	'actions/create-github-app-token@v3': '64ab729a6294000f5aa4a4bc0b73d1f32bc45510 # v3.3.0',
	'changesets/action@v2.1.2': 'ae32849d5ba541f9ae29e40e22a623bc13562f51 # v2.1.2',
	'actions/setup-python@v6': 'ece7cb06caefa5fff74198d8649806c4678c61a1 # v6.3.0',
	'astral-sh/setup-uv@v10': '36300bab3f61b84e19f32b6bd26b7897f3c7e951 # v10.4.2',
	'actions/setup-go@v7': 'd8cbb8045d7f43706b9177cceb36c1f91a6644d5 # v7.1.0',
	'golangci/golangci-lint-action@v9': 'ba0d7d2ec06a0ea1cb5fa41b2e4a3ab91d21278a # v9.3.0',
	'EmbarkStudios/cargo-deny-action@v2': 'bb119f768ea239e765aeaef5769558d4f21213aa # v2.1.5',
	'actions/github-script@v7': 'f28e40c7f34bde8b3046d885e986cb6290c5673b # v7.1.0',
	'github/codeql-action/init@v4': '536ab0cf61cdc964bbc218ac93b5274e7c297b2c # v4.39.7',
	'github/codeql-action/analyze@v4': '536ab0cf61cdc964bbc218ac93b5274e7c297b2c # v4.39.7',
	'googleapis/release-please-action@v4': '5c625bfb5d1ff62eadeeb3772007f7f66fdcf071 # v4.4.1',
	'peaceiris/actions-gh-pages@v4': '84c30a85c19949d7eee79c4ff27748b70285e453 # v4.1.0',
	'shogo82148/actions-setup-perl@v1': '3b59bd33efdae98406a9bc4b75a4aa041e11993a # v1.44.4',
	'actions/setup-java@v6': 'd1374f8ac74474200d16ef8ecee22c7ae7a51880 # v6.3.0',
	'gradle/actions/setup-gradle@v6': 'e8fca55a592a1b6a1217db26eec54c8faaf5aceb # v6.5.0',
	'github/codeql-action/autobuild@v4': '536ab0cf61cdc964bbc218ac93b5274e7c297b2c # v4.39.7',
	'maxim-lobanov/setup-xcode@v1': 'ed7a3b1fda3918c0306d1b724322adc0b8cc0a90 # v1.7.0',
	'docker/setup-buildx-action@v3': '8d2750c68a42422c14e847fe6c8ac0403b4cbd6f # v3.12.0',
	'docker/login-action@v3': 'c94ce9fb468520275223c153574b00df6fe4bcc9 # v3.7.0',
	'docker/metadata-action@v5': 'c299e40c65443455700f0fdfc63efafe5b349051 # v5.10.0',
	'docker/build-push-action@v6': '10e90e3645eae34f1e60eeb005ba3a3d33f178e8 # v6.19.2',
	'cloudflare/wrangler-action@v3': '9acf94ace14e7dc412b076f2c5c20b8ce93c79cd # v3.15.0',
}

/**
 * A `uses:` line: the lead, an optional quote, the tag ref, the same quote, and
 * at most a comment. Anchored to the line, so a comment naming an action is left.
 */
const USES =
	/^([ \t]*(?:-[ \t]+)?uses:[ \t]*)(['"]?)([\w.-]+\/[\w./-]+@v[\w.]+)\2([ \t]+#[^\r\n]*)?(?=[ \t]*\r?$)/gm

/** A comment that only names the version (`# v7`, `# tag=v7.0.1`), which the pin's replaces. */
const VERSION_COMMENT = /^[ \t]+#[ \t]*(?:tag=)?v?\d+(?:\.\d+)*$/

/** The table entry for `owner/repo@tag`: the tag itself, or the release an entry records. */
function pinFor(ref: string): string | undefined {
	const [action, tag] = ref.split('@')
	return (
		PINS[ref] ??
		Object.entries(PINS).find(
			([key, pin]) => key.startsWith(`${action}@`) && pin.endsWith(` # ${tag}`)
		)?.[1]
	)
}

/** Rewrite every known `uses: owner/repo@tag` in a workflow to its commit SHA. */
export function pinActions(workflow: string): string {
	return workflow.replace(USES, (match, lead: string, quote: string, ref: string, comment = '') => {
		const pin = pinFor(ref)
		if (!pin) return match
		const [sha, version] = pin.split(' # ')
		const note = VERSION_COMMENT.test(comment.trimEnd()) ? '' : comment
		// The version comment goes after the closing quote: inside it, it is part of the ref.
		return `${lead}${quote}${ref.slice(0, ref.indexOf('@'))}@${sha}${quote} # ${version}${note}`
	})
}
