import chalk from 'chalk'
import { spawn } from 'node:child_process'
import { packageManagerOf } from '../../base/package-manager.js'
import type { ProjectConfig } from '../commands/setup.js'

export async function installDependencies(
	config: ProjectConfig,
	targetDir: string
): Promise<boolean> {
	const pm = packageManagerOf(config)
	return new Promise((resolve) => {
		console.log(chalk.blue(`📦 Installing dependencies with ${pm}...`))

		const child = spawn(pm, ['install'], {
			cwd: targetDir,
			stdio: 'inherit',
			shell: true,
		})

		child.on('close', (code) => {
			if (code === 0) {
				console.log(chalk.green('✅ Dependencies installed successfully!'))
				resolve(true)
			} else {
				console.error(chalk.red(`❌ ${pm} install failed with code ${code}`))
				console.log(chalk.yellow(`💡 You can install dependencies manually with: ${pm} install`))
				resolve(false)
			}
		})

		child.on('error', (error) => {
			console.error(chalk.red(`❌ Error running ${pm} install:`), error.message)
			console.log(chalk.yellow(`💡 You can install dependencies manually with: ${pm} install`))
			resolve(false)
		})
	})
}
