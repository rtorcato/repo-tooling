import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { buildPresetConfig } from '../../../src/cli/commands/setup-presets.js'
import { formatGeneratedFiles } from '../../../src/cli/utils/format.js'
import { installDependencies } from '../../../src/cli/utils/install.js'

// Which program `setup` runs to install and format (#1181). Nothing is spawned:
// every call is recorded and answers "exit 0".
const spawnMock = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', () => ({ spawn: spawnMock }))

beforeEach(() => {
	spawnMock.mockReset()
	spawnMock.mockImplementation(() => {
		const child = new EventEmitter()
		queueMicrotask(() => child.emit('close', 0))
		return child
	})
	vi.spyOn(console, 'log').mockImplementation(() => {})
})

const calls = () =>
	spawnMock.mock.calls.map(([cmd, args]) => [cmd, ...(args as string[])].join(' '))

describe('installDependencies', () => {
	it('runs pnpm install by default', async () => {
		expect(await installDependencies(buildPresetConfig('library', 'demo'), '/tmp/x')).toBe(true)
		expect(calls()).toEqual(['pnpm install'])
	})

	it('runs bun install for a bun config', async () => {
		const config = { ...buildPresetConfig('library', 'demo'), packageManager: 'bun' as const }
		expect(await installDependencies(config, '/tmp/x')).toBe(true)
		expect(calls()).toEqual(['bun install'])
	})
})

describe('formatGeneratedFiles', () => {
	it('formats through pnpm exec by default', async () => {
		await formatGeneratedFiles(buildPresetConfig('library', 'demo'), '/tmp/x')
		expect(calls()).toEqual(['pnpm exec biome check --write .'])
	})

	it('formats through bunx for a bun config', async () => {
		const config = { ...buildPresetConfig('library', 'demo'), packageManager: 'bun' as const }
		await formatGeneratedFiles(config, '/tmp/x')
		expect(calls()).toEqual(['bunx --no-install biome check --write .'])
	})
})
