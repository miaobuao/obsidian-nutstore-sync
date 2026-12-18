import type { GlobFilterRule, GlobMatchOptions } from '~/utils/glob-match'
import { runMigration } from './linear'

export interface LegacyDeviceModules {
	syncModule?: unknown
	aiModule?: unknown
}

interface LegacyFilterRules {
	exclusionRules?: GlobMatchOptions[]
	inclusionRules?: GlobMatchOptions[]
	rules?: GlobFilterRule[]
}

export function migrateLegacyFilterRules(
	filterRules: LegacyFilterRules | undefined,
): { rules: GlobFilterRule[]; migrated: boolean } {
	const source = filterRules ?? {}
	if (Array.isArray(source.rules)) {
		return { rules: [...source.rules], migrated: false }
	}
	const hasLegacyKeys =
		Array.isArray(source.exclusionRules) || Array.isArray(source.inclusionRules)
	const exclusions = (
		Array.isArray(source.exclusionRules) ? source.exclusionRules : []
	).map((rule) => ({
		...rule,
		type: 'exclude' as const,
	}))
	const inclusions = (
		Array.isArray(source.inclusionRules) ? source.inclusionRules : []
	).map((rule) => ({
		...rule,
		type: 'include' as const,
	}))
	return {
		rules: [...exclusions, ...inclusions],
		migrated: hasLegacyKeys,
	}
}

type SettingsData = Record<string, unknown>

type SyncedSettingsState =
	| { version: 0; settings: SettingsData }
	| { version: 1; settings: SettingsData; changed: boolean }
	| { version: 2; settings: SettingsData; changed: boolean }

export function migrateSyncedSettings(data: SettingsData) {
	const {
		syncModule,
		aiModule,
		oauthResponseText,
		syncMode: _,
		...settings
	} = data
	const legacy: LegacyDeviceModules = {
		...(syncModule !== undefined ? { syncModule } : {}),
		...(aiModule !== undefined ? { aiModule } : {}),
	}
	const legacyOAuthResponseText =
		typeof oauthResponseText === 'string' && oauthResponseText.trim().length > 0
			? oauthResponseText
			: undefined
	const filterRules = settings.filterRules as LegacyFilterRules | undefined
	const hasSeparateRules =
		!Array.isArray(filterRules?.rules) &&
		(Array.isArray(filterRules?.exclusionRules) ||
			Array.isArray(filterRules?.inclusionRules))
	const start: SyncedSettingsState = hasSeparateRules
		? { version: 0, settings }
		: 'downloadChunkSize' in settings
			? { version: 1, settings, changed: false }
			: { version: 2, settings, changed: false }
	const result = runMigration<SyncedSettingsState, 2>(start, 2, {
		0: ({ settings }) => ({
			version: 1,
			settings: {
				...settings,
				filterRules: { rules: migrateLegacyFilterRules(filterRules).rules },
			},
			changed: true,
		}),
		1: ({ settings, changed }) => {
			const { downloadChunkSize, ...renamed } = settings
			const legacyChunkSize =
				typeof downloadChunkSize === 'string' && downloadChunkSize.length > 0
					? downloadChunkSize
					: undefined
			if (legacyChunkSize && !renamed.mobileAppDownloadFileChunkSize) {
				renamed.mobileAppDownloadFileChunkSize = legacyChunkSize
			}
			return {
				version: 2,
				settings: renamed,
				changed: changed || 'downloadChunkSize' in settings,
			}
		},
	})
	return {
		settings: result.settings,
		legacy,
		changed:
			result.changed || 'oauthResponseText' in data || 'syncMode' in data,
		...(legacyOAuthResponseText ? { legacyOAuthResponseText } : {}),
	}
}
