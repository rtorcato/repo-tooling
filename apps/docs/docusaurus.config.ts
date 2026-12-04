import type * as Preset from '@docusaurus/preset-classic'
import { readFileSync } from 'node:fs'
import type { Config } from '@docusaurus/types'
import {
	footerAbout,
	footerCopyright,
	GITHUB_PROFILE,
	projectFamilyItems,
	versionChip,
} from '@rtorcato/shared-docs'
import { fetchMonthlyDownloads } from '@rtorcato/shared-docs/npm'
import { themes as prismThemes } from 'prism-react-renderer'

// The @rtorcato open-source family, from the shared single source of truth
// (@rtorcato/shared-docs). Surfaced as a navbar "Projects" dropdown (Docusaurus
// renders navbar items in the mobile menu too) and in the footer, so every
// sibling site cross-links to the rest.
const PROJECT_FAMILY = projectFamilyItems()

// The published package (the repo root), for the navbar chip and the intro's meta pills.
const PACKAGE = JSON.parse(
	readFileSync(new URL('../../package.json', import.meta.url), 'utf8')
) as {
	version: string
	dependencies?: Record<string, string>
}

// The html-valued helpers (version chip, footer about) bypass Docusaurus's link
// rewriting, so they need the base URL spelled out.
const BASE_URL = '/repo-tooling/'

const TAGLINE =
	"One CLI to scaffold, audit and fix your repo's whole toolchain — linting, tests, commits, releases & CI."

const config = async (): Promise<Config> => ({
	title: 'repo-tooling',
	tagline: TAGLINE,
	favicon: 'img/favicon.svg',

	url: 'https://docs.torcato.dev',
	baseUrl: BASE_URL,

	organizationName: 'rtorcato',
	projectName: 'repo-tooling',

	// Build-time figures for the intro's pills; downloads is null (pill hidden) on any failure.
	customFields: {
		version: PACKAGE.version,
		deps: Object.keys(PACKAGE.dependencies ?? {}).length,
		downloads: await fetchMonthlyDownloads('@rtorcato/repo-tooling'),
	},

	onBrokenLinks: 'warn',

	markdown: {
		format: 'detect',
		hooks: {
			onBrokenMarkdownLinks: 'warn',
		},
	},

	i18n: {
		defaultLocale: 'en',
		locales: ['en'],
	},

	headTags: [
		{
			tagName: 'link',
			attributes: { rel: 'preconnect', href: 'https://fonts.googleapis.com' },
		},
		{
			tagName: 'link',
			attributes: {
				rel: 'preconnect',
				href: 'https://fonts.gstatic.com',
				crossorigin: 'anonymous',
			},
		},
	],

	presets: [
		[
			'classic',
			{
				docs: {
					sidebarPath: './sidebars.ts',
					routeBasePath: '/docs',
					showLastUpdateTime: true,
					editUrl: 'https://github.com/rtorcato/repo-tooling/edit/main/apps/docs/',
				},
				blog: false,
				theme: {
					customCss: './src/css/custom.css',
				},
			} satisfies Preset.Options,
		],
	],

	plugins: [
		// `torcato.dev /` navbar breadcrumb + `← torcato.dev` drawer row. The footer
		// row comes from footerCopyright() below.
		'@rtorcato/shared-docs/docusaurus',
		[
			'@easyops-cn/docusaurus-search-local',
			{
				hashed: true,
				indexDocs: true,
				indexBlog: false,
				docsRouteBasePath: '/docs',
				highlightSearchTermsOnTargetPage: true,
				searchBarShortcutHint: false,
			},
		],
	],

	themeConfig: {
		image: 'img/social-card.png',
		colorMode: {
			defaultMode: 'dark',
			respectPrefersColorScheme: true,
		},
		navbar: {
			title: 'repo-tooling',
			logo: {
				alt: 'repo-tooling',
				src: 'img/logo.svg',
				srcDark: 'img/logo-dark.svg',
				width: 26,
				height: 26,
			},
			items: [
				{ to: '/docs', position: 'left', label: 'Docs' },
				{ to: '/docs/guides', position: 'left', label: 'Guides' },
				{
					type: 'dropdown',
					label: 'Projects',
					position: 'left',
					items: [{ label: 'All on GitHub →', href: GITHUB_PROFILE }, ...PROJECT_FAMILY],
				},
				{
					type: 'html',
					position: 'right',
					value: versionChip(PACKAGE.version, `${BASE_URL}docs/changelog`),
				},
				{
					href: 'https://github.com/rtorcato/repo-tooling',
					label: 'GitHub',
					position: 'right',
				},
				{
					href: 'https://www.npmjs.com/package/@rtorcato/repo-tooling',
					label: 'npm',
					position: 'right',
				},
			],
		},
		footer: {
			style: 'dark',
			links: [
				{
					className: 'jt-footer-about',
					items: [
						{
							html: footerAbout({
								name: 'repo-tooling',
								description: TAGLINE,
								logo: `${BASE_URL}img/logo-dark.svg`,
							}),
						},
					],
				},
				{
					title: 'Documentation',
					items: [
						{ label: 'Getting Started', to: '/docs/guides/getting-started' },
						{ label: 'CLI', to: '/docs/guides/cli' },
						{ label: 'For AI Agents', to: '/docs/guides/for-ai-agents' },
						{ label: 'Library style guide', to: '/docs/guides/library-style' },
						{ label: 'Changelog', to: '/docs/changelog' },
					],
				},
				{
					title: 'Resources',
					items: [
						{ label: 'GitHub', href: 'https://github.com/rtorcato/repo-tooling' },
						{ label: 'npm', href: 'https://www.npmjs.com/package/@rtorcato/repo-tooling' },
						{ label: 'Issues', href: 'https://github.com/rtorcato/repo-tooling/issues' },
						{
							label: 'License (MIT)',
							href: 'https://github.com/rtorcato/repo-tooling/blob/main/LICENSE',
						},
					],
				},
				{
					title: 'Projects',
					className: 'jt-footer-projects',
					items: PROJECT_FAMILY,
				},
			],
			copyright: footerCopyright(),
		},
		// `theme` is the LIGHT-mode Prism theme, `darkTheme` the dark one (#324).
		prism: {
			theme: prismThemes.vsLight,
			darkTheme: prismThemes.vsDark,
			additionalLanguages: ['bash', 'json', 'typescript'],
		},
	} satisfies Preset.ThemeConfig,
})

export default config
