import { join } from 'path-browserify'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryVault } from '@test/harness/memory-vault'
import {
	getPresetProviders,
	resetPresetProvidersSource,
} from '~/ai/catalog/config'
import type { AIProviderDefinitions } from '~/ai/core/types'
import type NutstorePlugin from '~/index'
import { getLocalStateDir } from '~/storage/local-state'
import ModelsPresetService from './models-preset.service'

const cachedCatalog: AIProviderDefinitions = {
	'neutral-provider-🌿': {
		id: 'neutral-provider-🌿',
		env: ['NEUTRAL_API_KEY'],
		npm: '@ai-sdk/openai-compatible',
		api: 'https://example.invalid/v1',
		name: '中性服务 🌱',
		doc: 'https://example.invalid/docs',
		models: {
			'neutral-model-📘': {
				id: 'neutral-model-📘',
				name: '中性模型 🚀',
				attachment: false,
				reasoning: true,
				tool_call: true,
				release_date: '2026-01-01',
				last_updated: '2026-01-02',
				modalities: { input: ['text', 'image'], output: ['text'] },
				open_weights: false,
				limit: { context: 128_000, output: 8_192 },
			},
		},
	},
}

function createService(vault: MemoryVault) {
	const plugin = {
		app: { vault: vault.vault },
	} as unknown as NutstorePlugin
	return new ModelsPresetService(plugin)
}

function cachePath(vault: MemoryVault) {
	return join(getLocalStateDir(vault.configDir), 'models.dev.json')
}

afterEach(() => {
	resetPresetProvidersSource()
})

describe('models preset cache startup', () => {
	it('reads and validates the cache at most once across repeated initialization', async () => {
		const vault = new MemoryVault({ name: 'PresetCacheVault' })
		vault.seedFile(cachePath(vault), JSON.stringify(cachedCatalog))
		const service = createService(vault)
		const existsSpy = vi.spyOn(vault.adapter, 'exists')
		const readSpy = vi.spyOn(vault.adapter, 'read')

		await Promise.all([
			service.ensureInitialized(),
			service.ensureInitialized(),
		])
		await service.ensureInitialized()

		expect(existsSpy).toHaveBeenCalledTimes(1)
		expect(readSpy).toHaveBeenCalledTimes(1)
		expect(getPresetProviders()).toEqual(cachedCatalog)
	})

	it('keeps the bundled catalog as fallback when the cached catalog is invalid', async () => {
		const vault = new MemoryVault({ name: 'InvalidPresetCacheVault' })
		vault.seedFile(
			cachePath(vault),
			JSON.stringify({ '无效条目-🌿': { name: 42 } }),
		)
		const service = createService(vault)

		await service.ensureInitialized()

		const presets = getPresetProviders()
		expect(Object.keys(presets).length).toBeGreaterThan(0)
		expect(presets).not.toHaveProperty('无效条目-🌿')
	})
})
