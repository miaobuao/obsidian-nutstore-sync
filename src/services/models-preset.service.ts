import type { Vault } from 'obsidian'
import { join } from 'path-browserify'
import {
	getPresetProviders,
	resetPresetProvidersSource,
	sanitizePresetProviders,
	setPresetProvidersSource,
} from '~/ai/catalog/config'
import { obsidianFetch } from '~/ai/transport/obsidian-fetch'
import { guardVault } from '~/modules/guard-io'
import { getLocalStateDir, LocalState } from '~/storage/local-state'
import logger from '~/utils/logger'
import { BaseService } from './service.interface'
import type NutstorePlugin from '..'

const MODELS_API_URL = 'https://models.dev/api.json'

export interface ModelsPresetRefreshResult {
	success: boolean
	providersDelta: number
	modelsDelta: number
	errorMessage?: string
}

function countProvidersAndModels(
	providers: Record<string, { models: Record<string, unknown> }>,
) {
	const providersCount = Object.keys(providers).length
	const modelsCount = Object.values(providers).reduce(
		(count, provider) => count + Object.keys(provider.models || {}).length,
		0,
	)
	return { modelsCount, providersCount }
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export default class ModelsPresetService extends BaseService {
	private initialization?: Promise<void>

	constructor(private plugin: NutstorePlugin) {
		super()
	}

	private createLocalState(vault: Vault = this.plugin.app.vault) {
		return new LocalState(
			vault,
			join(
				getLocalStateDir(this.plugin.app.vault.configDir),
				'models.dev.json',
			),
			isRecord,
		)
	}

	/**
	 * Loads the cached catalog at most once. Full schema validation happens in
	 * `setPresetProvidersSource`, so the LocalState guard stays structural and
	 * avoids parsing the same payload twice.
	 */
	ensureInitialized(): Promise<void> {
		this.initialization ??= this.loadFromCache()
		return this.initialization
	}

	private async loadFromCache() {
		try {
			const { value } = await this.createLocalState().read()
			if (value && setPresetProvidersSource(value)) return
		} catch (error) {
			logger.warn('Could not load models.dev cache', error)
		}
		resetPresetProvidersSource()
	}

	async refreshFromRemote(): Promise<ModelsPresetRefreshResult> {
		const scope = this.plugin.ai.lifecycle.scope
		try {
			await this.ensureInitialized()
			scope.check()
			const currentCounts = countProvidersAndModels(getPresetProviders())
			const response = await obsidianFetch(MODELS_API_URL, {
				method: 'GET',
				signal: scope.signal,
			})
			if (!response.ok) {
				return {
					success: false,
					modelsDelta: 0,
					providersDelta: 0,
					errorMessage: `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`,
				}
			}
			const payload = (await response.json()) as unknown
			scope.check()
			const providers = sanitizePresetProviders(payload)
			if (!providers) {
				return {
					success: false,
					modelsDelta: 0,
					providersDelta: 0,
					errorMessage: 'Invalid models payload',
				}
			}
			const nextCounts = countProvidersAndModels(providers)
			const guardedState = this.createLocalState(
				guardVault(this.plugin.app.vault, scope.check, scope.track),
			)
			await guardedState.write(providers)
			scope.check()
			setPresetProvidersSource(providers)
			return {
				success: true,
				providersDelta:
					nextCounts.providersCount - currentCounts.providersCount,
				modelsDelta: nextCounts.modelsCount - currentCounts.modelsCount,
			}
		} catch (error) {
			scope.check()
			logger.error(error)
			return {
				success: false,
				modelsDelta: 0,
				providersDelta: 0,
				errorMessage: error instanceof Error ? error.message : String(error),
			}
		}
	}
}
