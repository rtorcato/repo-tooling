import { join } from 'node:path'
import fs from 'fs-extra'
import { describe, expect, it } from 'vitest'
import { PINS } from '../../../src/base/action-pins.js'
import {
	GOLANGCI_LINT_VERSION,
	LATEST_GO,
	declaredGoFloor,
	parseGoMod,
	readGoModule,
	renderGoGitLabCI,
	renderGoWorkflow,
} from '../../../src/languages/go/ci.js'
import { useTmpDir } from '../../helpers/tmp-dir.js'

const newTmpDir = useTmpDir()

describe('declaredGoFloor', () => {
	it.each([
		['go 1.26.0', '1.26'],
		['go 1.26', '1.26'],
		['go 1.25rc1', '1.25'],
	])('reads %s as %s', (directive, expected) => {
		expect(declaredGoFloor(`module example.com/x\n\n${directive}\n`)).toBe(expected)
	})

	// `toolchain go1.27.0` must not be mistaken for the floor.
	it('ignores the toolchain line', () => {
		expect(declaredGoFloor('module example.com/x\n\ntoolchain go1.27.0\n')).toBeNull()
	})
})

describe('parseGoMod', () => {
	it('reads the module path and builds a floor + latest matrix', () => {
		const mod = parseGoMod('module github.com/acme/thing\n\ngo 1.26.0\n')
		expect(mod.module).toBe('github.com/acme/thing')
		expect(mod.goVersions).toEqual(['1.26', LATEST_GO])
	})

	it('collapses the matrix when the floor is the latest release', () => {
		expect(parseGoMod(`module x\n\ngo ${LATEST_GO}.0\n`).goVersions).toEqual([LATEST_GO])
	})

	it('reads a quoted module path', () => {
		expect(parseGoMod('module "example.com/q"\n').module).toBe('example.com/q')
	})

	it('falls back to the default floor with no go directive', async () => {
		expect((await readGoModule(newTmpDir())).goVersions).toHaveLength(2)
	})
})

describe('renderGoWorkflow', () => {
	const workflow = renderGoWorkflow(parseGoMod('module x\n\ngo 1.26.0\n'))

	it('runs golangci-lint, gofmt, go vet and go test -race', () => {
		expect(workflow).toContain('golangci/golangci-lint-action@')
		expect(workflow).toContain(`version: ${GOLANGCI_LINT_VERSION}`)
		expect(workflow).toContain('gofmt -l .')
		expect(workflow).toContain('go vet ./...')
		expect(workflow).toContain('go test -race -count=1 ./...')
		expect(workflow).toContain('go mod tidy')
	})

	it('tests the go.mod floor and the latest release', () => {
		expect(workflow).toContain("- '1.26.x'")
		expect(workflow).toContain(`- '${LATEST_GO}.x'`)
	})

	// #1102: a floor past LATEST_GO has to lint on that release, with a matching build.
	it('lints on the latest Go, or on a newer go.mod floor built from source', () => {
		const lintJob = (text: string) => text.slice(0, text.indexOf('go mod tidy'))
		expect(lintJob(workflow)).toContain(`go-version: '${LATEST_GO}.x'`)
		expect(workflow).not.toContain('install-mode')

		const newer = lintJob(renderGoWorkflow(parseGoMod('module x\n\ngo 1.99.0\n')))
		expect(newer).toContain("go-version: '1.99.x'")
		expect(newer).toContain('install-mode: goinstall')
	})

	// #985: every generated `uses:` is a commit SHA, never a movable tag.
	it('pins every action to a commit SHA', () => {
		const uses = [...workflow.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1] ?? '')
		expect(uses.length).toBeGreaterThan(0)
		for (const ref of uses) expect(ref).toMatch(/@[0-9a-f]{40}$/)
		expect(PINS['actions/setup-go@v7']).toBeDefined()
		expect(PINS['golangci/golangci-lint-action@v9']).toBeDefined()
	})

	it('keeps the token out of .git/config and gates on the ci job', () => {
		expect(workflow).toContain('persist-credentials: false')
		expect(workflow).toMatch(/^ {2}ci:$/m)
	})
})

describe('renderGoGitLabCI', () => {
	it('lints in the golangci-lint image and tests with -race', async () => {
		const dir = newTmpDir()
		await fs.writeFile(join(dir, 'go.mod'), 'module x\n\ngo 1.26.0\n')
		const ci = renderGoGitLabCI(await readGoModule(dir))
		expect(ci).toContain(`image: golang:${LATEST_GO}`)
		expect(ci).toContain(`image: golangci/golangci-lint:${GOLANGCI_LINT_VERSION}`)
		expect(ci).toContain('go test -race -count=1 ./...')
	})

	// #1141: the prebuilt image refuses a go.mod newer than the Go it was built with.
	it('builds golangci-lint from source when go.mod is newer than the latest Go', () => {
		const ci = renderGoGitLabCI(parseGoMod('module x\n\ngo 1.99.0\n'))
		expect(ci).not.toContain('golangci/golangci-lint:')
		expect(ci).toContain(
			`go install github.com/golangci/golangci-lint/v2/cmd/golangci-lint@${GOLANGCI_LINT_VERSION}`
		)
		expect(ci).toContain('image: golang:1.99')
	})
})
