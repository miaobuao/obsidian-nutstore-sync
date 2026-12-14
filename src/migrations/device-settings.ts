import type { Vault } from 'obsidian'
import { join } from 'path-browserify'
import { LocalState, type LocalStateSnapshot } from '~/storage/local-state'
import logger from '~/utils/logger'
import { runMigration } from './linear'
import type { LegacyDeviceModules } from './synced-settings'

type SettingsData = Record<string, unknown>

type DeviceSettingsState =
	| { version: 0; settings: SettingsData }
	| { version: 1; snapshot: LocalStateSnapshot<SettingsData> }

function isSettingsData(value: unknown): value is SettingsData {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The verified device settings file is the completion checkpoint. */
export async function migrateDeviceSettings(options: {
	vault: Vault
	legacyDir?: string
	legacyModules: LegacyDeviceModules
	checkpoint: LocalState<SettingsData>
	normalize: (stored: SettingsData) => SettingsData
}): Promise<LocalStateSnapshot<SettingsData>> {
	const { vault, legacyDir, legacyModules, checkpoint, normalize } = options
	const target = await checkpoint.read()
	if (target.value || target.damaged) return target

	const legacy = legacyDir
		? await new LocalState(
				vault,
				join(legacyDir, 'data.local.json'),
				isSettingsData,
			).read()
		: { damaged: false }
	if (
		legacy.damaged ||
		(!legacy.value && Object.keys(legacyModules).length === 0)
	) {
		return { damaged: target.damaged || legacy.damaged }
	}

	const modules = isSettingsData(legacy.value?.modules)
		? legacy.value.modules
		: {}
	const value = normalize({
		...legacy.value,
		modules: {
			sync: modules.sync ?? legacyModules.syncModule,
			ai: modules.ai ?? legacyModules.aiModule,
		},
	})
	try {
		const result = await runMigration<DeviceSettingsState, 1>(
			{ version: 0, settings: value },
			1,
			{
				0: async ({ settings }) => {
					await checkpoint.write(settings)
					return {
						version: 1 as const,
						snapshot: { value: settings, damaged: false },
					}
				},
			},
		)
		return result.snapshot
	} catch (error) {
		logger.error('Could not migrate device settings', error)
		return { value, damaged: true }
	}
}
