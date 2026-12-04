import useDocusaurusContext from '@docusaurus/useDocusaurusContext'
import Pills from '@rtorcato/shared-docs/components/Pills'
import type { ReactElement } from 'react'

/** The intro's meta-pill row. Version and downloads come from `customFields` (set at build time in docusaurus.config.ts). */
export default function SitePills(): ReactElement {
	const { siteConfig } = useDocusaurusContext()
	const { version, deps, downloads } = siteConfig.customFields as {
		version: string
		deps: number
		downloads: number | null
	}
	return (
		<Pills
			version={version}
			downloads={downloads}
			license="MIT"
			node=">=22"
			format="ESM"
			deps={deps}
		/>
	)
}
