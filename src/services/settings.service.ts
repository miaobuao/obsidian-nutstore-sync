import { debounce } from 'es-toolkit/compat'
import { Notice } from 'obsidian'
import { join } from 'path-browserify'
import {
	sanitizeDefaultSelections,
	sanitizeProviders,
} from '~/ai/catalog/config'
import { normalizeMemoryNotePath } from '~/ai/memory/memory-note'
import {
	applyNormalizedSettingsPatch,
	type NormalizedSettingsPatch,
} from '~/ai/tools/settings-whitelist'
import i18n from '~/i18n'
import { migrateDeviceSettings } from '~/migrations/device-settings'
import {
	migrateSyncedSettings,
	type LegacyDeviceModules,
} from '~/migrations/synced-settings'
import { type ModuleState, normalizeModuleState } from '~/modules/lifecycle'
import {
	ChatboxLocation,
	DEFAULT_LOCAL_SETTINGS,
	DEFAULT_SETTINGS,
	type FeatureModule,
	type NutstoreLocalSettings,
	type NutstoreSettings,
	SessionAppOpenMode,
	SyncPolicy,
} from '~/settings'
import { getLocalStateDir, LocalState } from '~/storage/local-state'
import { ConflictStrategy } from '~/sync/tasks/conflict-resolve.task'
import { DEFAULT_MOBILE_APP_DOWNLOAD_FILE_CHUNK_SIZE } from '~/utils/download-chunk-size'
import { AsyncMutex } from '~/utils/async-lock'
import {
	appendExcludePathRules,
	type FilterPathTarget,
	type GlobFilterRule,
} from '~/utils/glob-match'
import logger from '~/utils/logger'
import type NutstorePlugin from '..'
import { BaseService } from './service.interface'
import { normalizeWebDavCredentials } from './webdav-sso.service'

export default class SettingsService extends BaseService {
	private reloadSettingsPromise: Promise<void> | null = null
	private invalidProviders?: {
		source: unknown
		fallback: NutstoreSettings['ai']['providers']
	}
	private deviceSettingsNotice?: Notice
	private legacyModules: LegacyDeviceModules = {}
	private readonly filterRulesMutex = new AsyncMutex()
	private readonly debouncedReloadSettingsFromDisk = debounce(() => {
		void this.reloadSettingsFromDisk()
	}, 500)

	constructor(private plugin: NutstorePlugin) {
		super()
	}

	private get localState() {
		return new LocalState(
			this.plugin.app.vault,
			join(getLocalStateDir(this.plugin.app.vault.configDir), 'settings.json'),
			isRecord,
		)
	}

	override async onload() {
		await this.loadSettings()
	}

	override onunload() {
		this.debouncedReloadSettingsFromDisk.cancel()
		this.deviceSettingsNotice?.hide()
	}

	async loadSettings() {
		this.invalidProviders = undefined
		const loaded = (await this.plugin.loadData()) as unknown
		const {
			settings: { ssoCredentials, ...stored },
			legacy,
			changed,
		} = migrateSyncedSettings(asRecord(loaded) ?? {})
		this.legacyModules = legacy
		const settings = Object.assign(
			{},
			DEFAULT_SETTINGS,
			stored,
		) as NutstoreSettings
		settings.conflictStrategy = firstEnum(
			Object.values(ConflictStrategy),
			DEFAULT_SETTINGS.conflictStrategy,
			stored.conflictStrategy,
		)
		settings.configDirSyncMode = firstEnum(
			['none', 'bookmarks', 'all'],
			DEFAULT_SETTINGS.configDirSyncMode,
			stored.configDirSyncMode,
		)
		settings.filterRules = {
			rules:
				readFilterRules(stored.filterRules) ??
				cloneFilterRules(DEFAULT_SETTINGS.filterRules.rules),
		}
		settings.mobileAppDownloadFileChunkSize ||=
			DEFAULT_MOBILE_APP_DOWNLOAD_FILE_CHUNK_SIZE
		const rawSkipLargeFiles = asRecord(stored.skipLargeFiles)
		settings.skipLargeFiles = {
			maxSize:
				typeof rawSkipLargeFiles?.maxSize === 'string'
					? rawSkipLargeFiles.maxSize
					: DEFAULT_SETTINGS.skipLargeFiles.maxSize,
		}
		const rawAi = asRecord(stored.ai)
		const rawSubagents = asRecord(rawAi?.subagents)
		const rawExplorer = asRecord(rawSubagents?.explorer)
		const rawMemory = asRecord(rawAi?.memory)
		const rawGateway = asRecord(rawAi?.nutstoreLlmGateway)
		const rawPendingAuth = asRecord(rawGateway?.pendingAuthorization)
		settings.ai = {
			...(rawAi ?? {}),
			providers: (rawAi?.providers ??
				{}) as NutstoreSettings['ai']['providers'],
			defaultModel:
				rawAi?.defaultModel as NutstoreSettings['ai']['defaultModel'],
			yolo:
				typeof rawAi?.yolo === 'boolean'
					? rawAi.yolo
					: DEFAULT_SETTINGS.ai.yolo,
			subagents: {
				...(rawSubagents ?? {}),
				explorer: {
					...(rawExplorer ?? {}),
					enabled:
						typeof rawExplorer?.enabled === 'boolean'
							? rawExplorer.enabled
							: DEFAULT_SETTINGS.ai.subagents.explorer.enabled,
					model:
						rawExplorer?.model as NutstoreSettings['ai']['subagents']['explorer']['model'],
				},
			},
			memory: {
				enabled:
					typeof rawMemory?.enabled === 'boolean'
						? rawMemory.enabled
						: DEFAULT_SETTINGS.ai.memory.enabled,
				path:
					normalizeMemoryNotePath(
						typeof rawMemory?.path === 'string' ? rawMemory.path : '',
					) ?? DEFAULT_SETTINGS.ai.memory.path,
			},
			disabledSkills: [
				...new Set(
					(Array.isArray(rawAi?.disabledSkills)
						? rawAi.disabledSkills
						: []
					).filter(
						(name): name is string =>
							typeof name === 'string' && name.length > 0,
					),
				),
			],
			nutstoreLlmGateway: {
				...(rawGateway ?? {}),
				...(rawPendingAuth
					? { pendingAuthorization: { ...rawPendingAuth } }
					: {}),
			} as NutstoreSettings['ai']['nutstoreLlmGateway'],
		}
		const providers = settings.ai.providers
		try {
			settings.ai.providers = sanitizeProviders(
				Array.isArray(providers) ? {} : (providers ?? {}),
			)
			settings.ai.defaultModel = sanitizeDefaultSelections(
				settings.ai.providers,
				settings.ai.defaultModel,
			)
			settings.ai.subagents.explorer.model = sanitizeDefaultSelections(
				settings.ai.providers,
				settings.ai.subagents.explorer.model,
			)
		} catch (error) {
			const fallback = {}
			this.invalidProviders = { source: providers, fallback }
			settings.ai.providers = fallback
			settings.ai.defaultModel = undefined
			settings.ai.subagents.explorer.model = undefined
			logger.error(error)
			const detail =
				error instanceof Error ? error.message : 'Unknown validation error'
			new Notice(
				i18n.t('settings.ai.errors.invalidProvidersConfig', {
					reason: detail,
				}),
				10000,
			)
		}
		this.plugin.settings = settings
		const local = await this.loadLocalSettings()
		const credentials = normalizeWebDavCredentials(ssoCredentials)
		if (credentials) {
			// Retire the legacy copy only once the device file is readable and
			// contains a verified login. A device's existing login takes priority.
			if (!local) return
			if (!local.ssoCredentials) {
				const migrated = { ...local, ssoCredentials: credentials }
				await this.writeLocalSettings(migrated)
				this.plugin.localSettings = migrated
			}
		}
		if (changed || ssoCredentials !== undefined) await this.saveSyncedSettings()
	}

	async saveSettings() {
		// Begin revocation before the first persistence await.
		const applied = this.plugin.applySettings()
		await Promise.all([this.saveSyncedSettings(), applied])
	}

	private saveSyncedSettings() {
		const settings = this.plugin.settings
		const payload: Record<string, unknown> = {
			...settings,
			...this.legacyModules,
		}
		delete payload.ssoCredentials
		const ai = settings.ai
		// An explicit provider edit replaces the fallback object.
		if (this.invalidProviders?.fallback === ai.providers) {
			payload.ai = { ...ai, providers: this.invalidProviders.source }
		}
		return this.plugin.saveData(payload)
	}

	async applySettingsPatch(patch: NormalizedSettingsPatch) {
		applyNormalizedSettingsPatch(this.plugin.settings, patch)
		await this.saveSettings()
		await this.plugin.settingTab?.rerenderIfVisible()
	}

	/**
	 * Appends exact-path exclude rules for targets that are not yet excluded,
	 * serializing concurrent additions and rolling back on persistence failure.
	 */
	async addExcludedFilterPaths(
		targets: readonly FilterPathTarget[],
	): Promise<GlobFilterRule[]> {
		return this.filterRulesMutex.runExclusive(async () => {
			const previousRules = this.plugin.settings.filterRules.rules
			const { rules: nextRules, added } = appendExcludePathRules(
				previousRules,
				targets,
			)
			if (added.length === 0) return []
			this.plugin.settings.filterRules = { rules: nextRules }
			try {
				await this.saveSettings()
			} catch (error) {
				this.plugin.settings.filterRules = { rules: previousRules }
				throw error
			}
			await this.plugin.settingTab?.rerenderIfVisible()
			return added
		})
	}

	async loadLocalSettings() {
		const current = asRecord(this.plugin.localSettings)
		const { value: stored, damaged } = await migrateDeviceSettings({
			vault: this.plugin.app.vault,
			legacyDir: this.plugin.manifest.dir,
			legacyModules: this.legacyModules,
			checkpoint: this.localState,
			normalize: (legacy) => ({ ...normalizeLocalSettings(legacy) }),
		}).catch((error: unknown) => {
			logger.error('Could not read device settings', error)
			return { value: undefined, damaged: true }
		})
		this.plugin.localSettings = normalizeLocalSettings(
			stored ?? (damaged ? current : undefined),
		)
		this.deviceSettingsNotice?.hide()
		this.deviceSettingsNotice = undefined
		if (damaged) {
			this.showDeviceSettingsReadFailure()
			return
		}
		return this.plugin.localSettings
	}

	/** Module states are device-local: persist locally and reconcile lifetimes. */
	async setModuleState(module: FeatureModule, state: ModuleState) {
		this.plugin.localSettings.modules[module] = state
		await this.saveLocalSettings()
	}

	async saveLocalSettings() {
		// Begin reconciliation before the first persistence await.
		const applied = this.plugin.applySettings()
		await Promise.all([this.writeLocalSettings(), applied])
	}

	private showDeviceSettingsReadFailure() {
		const message = i18n.t('settings.deviceReadFailed')
		if (typeof createFragment !== 'function') {
			this.deviceSettingsNotice = new Notice(message)
			return
		}
		const fragment = createFragment((el) => {
			el.createDiv({ text: message })
			const button = el.createEl('button', {
				text: i18n.t('settings.saveCurrentDeviceSettings'),
				attr: { type: 'button' },
			})
			const save = async () => {
				button.disabled = true
				try {
					if (!(await this.localState.read()).value) {
						await this.writeLocalSettings()
						new Notice(i18n.t('settings.deviceSettingsSaved'))
					}
					notice.hide()
				} catch (error) {
					logger.error('Could not save current device settings', error)
					new Notice(i18n.t('settings.deviceSettingsSaveFailed'))
					button.disabled = false
				}
			}
			button.addEventListener('click', (event) => {
				event.stopPropagation()
				void save()
			})
		})
		const notice = new Notice(fragment, 0)
		this.deviceSettingsNotice = notice
	}

	private async writeLocalSettings(local = this.plugin.localSettings) {
		await this.localState.write({
			...local,
			ai: { ...local.ai },
			modules: { ...local.modules },
		})
		this.deviceSettingsNotice?.hide()
		this.deviceSettingsNotice = undefined
	}

	scheduleReloadSettingsFromDisk() {
		this.debouncedReloadSettingsFromDisk()
	}

	async reloadSettingsFromDisk() {
		if (this.reloadSettingsPromise) {
			return this.reloadSettingsPromise
		}

		const reloadPromise = (async () => {
			await this.loadSettings()
			const previousGateway = this.plugin.ai.gateway
			await this.plugin.applySettings()
			if (
				this.plugin.ai.lifecycle.active &&
				this.plugin.ai.gateway === previousGateway
			) {
				await this.plugin.ai.lifecycle.scope.background(
					() => previousGateway.initializeProviderFromStoredAuth(),
					(error) => logger.error(error),
				)
			}
			await this.plugin.settingTab?.rerenderIfVisible()
		})()

		this.reloadSettingsPromise = reloadPromise
		try {
			await reloadPromise
		} finally {
			if (this.reloadSettingsPromise === reloadPromise) {
				this.reloadSettingsPromise = null
			}
		}
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return isRecord(value) ? value : undefined
}

function isGlobFilterRuleValue(value: unknown): value is GlobFilterRule {
	if (!isRecord(value)) return false
	if (typeof value.expr !== 'string') return false
	if (value.type !== 'include' && value.type !== 'exclude') return false
	if (value.disabled !== undefined && typeof value.disabled !== 'boolean') {
		return false
	}
	return (
		isRecord(value.options) && typeof value.options.caseSensitive === 'boolean'
	)
}

function normalizeLocalSettings(
	stored: Record<string, unknown> | undefined,
): NutstoreLocalSettings {
	const ai = asRecord(stored?.ai)
	const modules = asRecord(stored?.modules)
	const ssoCredentials = normalizeWebDavCredentials(stored?.ssoCredentials)
	return {
		syncPolicy: firstEnum(
			Object.values(SyncPolicy),
			DEFAULT_LOCAL_SETTINGS.syncPolicy,
			stored?.syncPolicy,
		),
		modules: {
			sync: normalizeModuleState(modules?.sync),
			ai: normalizeModuleState(modules?.ai),
		},
		...(ssoCredentials ? { ssoCredentials } : {}),
		ai: {
			chatboxLocation: firstEnum(
				Object.values(ChatboxLocation),
				DEFAULT_LOCAL_SETTINGS.ai.chatboxLocation,
				ai?.chatboxLocation,
			),
			sessionAppOpenMode: firstEnum(
				Object.values(SessionAppOpenMode),
				DEFAULT_LOCAL_SETTINGS.ai.sessionAppOpenMode,
				ai?.sessionAppOpenMode,
			),
		},
	}
}

function firstEnum<T extends string>(
	options: readonly T[],
	fallback: T,
	...values: unknown[]
): T {
	return (
		values.find(
			(value): value is T =>
				typeof value === 'string' && options.includes(value as T),
		) ?? fallback
	)
}

function readFilterRules(value: unknown): GlobFilterRule[] | undefined {
	if (!isRecord(value)) return undefined
	const { rules } = value
	return Array.isArray(rules) && rules.every(isGlobFilterRuleValue)
		? rules
		: undefined
}

function cloneFilterRules(rules: readonly GlobFilterRule[]): GlobFilterRule[] {
	return rules.map((rule) => ({ ...rule, options: { ...rule.options } }))
}
