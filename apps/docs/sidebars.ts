import type { SidebarsConfig } from '@docusaurus/plugin-content-docs'

// Top-level categories render as uppercase section labels (`jt-sidebar-section`,
// from shared-docs' theme.css).
const sidebars: SidebarsConfig = {
	docs: [
		{
			type: 'category',
			label: 'Start here',
			className: 'jt-sidebar-section',
			collapsible: false,
			collapsed: false,
			items: ['index', 'guides/supported-stack', 'guides/getting-started', 'cli'],
		},
		{
			type: 'category',
			label: 'Guides',
			className: 'jt-sidebar-section',
			collapsible: false,
			collapsed: false,
			// Landing page at /docs/guides (the nav "Guides" link) — lists every
			// guide as a card so the menu link lands on an index, not the first page.
			link: {
				type: 'generated-index',
				title: 'Guides',
				description:
					'How to set up, audit, and keep a project in sync with the repo-tooling standard.',
				slug: '/guides',
			},
			items: [
				'guides/for-ai-agents',
				'guides/ai-setup',
				'guides/ai-issue-loop',
				'guides/library-style',
				'guides/bun-package-manager',
				'guides/swift',
				'guides/vite-plus',
				'guides/dependabot-strategy',
				'guides/git-flow',
				'guides/releasing',
				'guides/public-repo-issue-safety',
				'guides/docs-site',
				'guides/docs-check',
				'guides/brand-assets',
			],
		},
		{
			type: 'category',
			label: 'Reference',
			className: 'jt-sidebar-section',
			collapsible: false,
			collapsed: false,
			// Landing page at /docs/reference (the nav "Reference" link) — lists
			// every tool config as a card instead of jumping straight to Biome.
			link: {
				type: 'generated-index',
				title: 'Reference',
				description: 'The base config for each tool repo-tooling ships. Pick a tool below.',
				slug: '/reference',
			},
			items: [
				'reference/biome',
				'reference/bun',
				'reference/changesets',
				'reference/commitlint',
				'reference/cypress',
				'reference/esbuild',
				'reference/eslint',
				'reference/github-actions',
				'reference/go',
				'reference/rust',
				'reference/jest',
				'reference/kotlin',
				'reference/nx',
				'reference/oxlint',
				'reference/perl',
				'reference/postcss',
				'reference/prettier',
				'reference/publint',
				'reference/python',
				'reference/release-please',
				'reference/repo-tooling-json',
				'reference/rolldown',
				'reference/rollup',
				'reference/semantic-release',
				'reference/swift',
				'reference/tailwind',
				'reference/tsup',
				'reference/turborepo',
				'reference/typescript',
				'reference/vitest',
			],
		},
		{
			type: 'category',
			label: 'Project',
			className: 'jt-sidebar-section',
			collapsible: false,
			collapsed: false,
			items: ['changelog'],
		},
	],
}

export default sidebars
