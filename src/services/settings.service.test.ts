import { describe, expect, it, vi } from 'vitest'
import type NutstorePlugin from '~/index'
import type { NutstoreLocalSettings } from '~/settings'
import {
	ChatboxLocation,
	DEFAULT_SETTINGS,
	SessionAppOpenMode,
	SyncPolicy,
} from '~/settings'
import { ModuleState } from '~/modules/lifecycle'
import SettingsService from './settings.service'
import { parseSettingsWhitelistJson } from '~/ai/tools/settings-whitelist'
import { ConflictStrategy } from '~/sync/tasks/conflict-resolve.task'
import { MemoryVault } from '@test/harness/memory-vault'
import {
	LEGACY_SSO_CREDENTIALS,
	LEGACY_SSO_RESPONSE,
} from '@test/harness/legacy-sso-fixture'
import { obsidianRuntime } from '@test/obsidian-runtime'
import { createEncryptedLocalState } from '~/storage/local-crypto'
import { getLocalStateDir } from '~/storage/local-state'

vi.mock('~/i18n', () => ({ default: { t: (key: string) => key } }))

const settingsPath = (configDir = '.obsidian') =>
	`${getLocalStateDir(configDir)}/settings.json`

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function localState(vault: MemoryVault) {
	return createEncryptedLocalState(
		vault.app,
		settingsPath(vault.vault.configDir),
		isRecord,
	)
}

async function storedLocal(vault: MemoryVault) {
	return (await localState(vault).read()).value
}

async function fixture(data: unknown, local?: Record<string, unknown>) {
	const vault = new MemoryVault({ configDir: '.配置 ⚙️' })
	if (local !== undefined) {
		await localState(vault).write(local)
	}
	const saveData = vi.fn(async (_data: unknown) => {})
	const plugin = {
		manifest: { dir: '插件/nutstore-sync 🌱' },
		loadData: async () => structuredClone(data),
		saveData,
		applySettings: vi.fn(async () => {}),
		isAccountConfigured: vi.fn(() => false),
		app: vault.app,
	} as unknown as NutstorePlugin
	return {
		plugin,
		vault,
		saveData,
		service: new SettingsService(plugin),
		localSettingsPath: settingsPath(vault.vault.configDir),
	}
}

async function readLocal(
	plugin: NutstorePlugin,
): Promise<NutstoreLocalSettings> {
	const service = new SettingsService(plugin)
	await service.loadSettings()
	return plugin.localSettings
}

const neutralProviderInputs = {
	'neutral-a': {
		name: '中性服务 A 🌱',
		models: { 'model-a': { name: '中性模型 A 🌿' } },
	},
	'neutral-b': {
		name: '中性服务 B 🌱',
		models: { 'model-b': { name: '中性模型 B 🌿' } },
	},
}

it('keeps synchronized settings in data.json and loads the legacy diff3 strategy as safe merge', async () => {
	const { plugin, service, vault, localSettingsPath } = await fixture({
		conflictStrategy: 'diff3',
		remoteDir: '样式/示例🌿',
		account: '示例账号 🌱',
		ai: { yolo: true },
	})
	await service.onload()
	expect(plugin.settings.conflictStrategy).toBe(
		ConflictStrategy.NoConflictMerge,
	)
	expect(plugin.settings.remoteDir).toBe('样式/示例🌿')
	expect(plugin.settings.account).toBe('示例账号 🌱')
	expect(plugin.settings.ai.yolo).toBe(true)
	expect(plugin.localSettings).not.toHaveProperty('remoteDir')
	expect(vault.nodes.has(localSettingsPath)).toBe(false)
	expect(
		parseSettingsWhitelistJson(JSON.stringify({ conflictStrategy: 'diff3' }))
			.ok,
	).toBe(false)
})

describe('device-local Chatbox location', () => {
	it.each([undefined, 'sidebar', 'Neutral / 中性 🌱', null])(
		'defaults missing or invalid location %j to the sidebar',
		async (chatboxLocation) => {
			const { plugin, service } = await fixture({}, { ai: { chatboxLocation } })
			await service.onload()
			expect(plugin.localSettings.ai.chatboxLocation).toBe(
				ChatboxLocation.Sidebar,
			)
		},
	)

	it('persists the editor choice locally and preserves other AI preferences', async () => {
		const { plugin, service, vault, saveData, localSettingsPath } =
			await fixture(
				{},
				{
					ai: {
						presetModelsUpdatedAt: '2026-01-01',
						sessionAppOpenMode: SessionAppOpenMode.Manual,
					},
				},
			)
		await service.onload()
		plugin.localSettings.ai.chatboxLocation = ChatboxLocation.Editor
		await service.saveLocalSettings()
		await service.loadLocalSettings()
		expect((await readLocal(plugin)).ai.chatboxLocation).toBe(
			ChatboxLocation.Editor,
		)
		expect(plugin.localSettings.ai.sessionAppOpenMode).toBe(
			SessionAppOpenMode.Manual,
		)
		expect(plugin.localSettings.ai).not.toHaveProperty('presetModelsUpdatedAt')
		const raw = vault.readTextDirect(localSettingsPath) ?? ''
		expect(raw).toContain('"format":"nutstore-sync-aead"')
		expect(raw).not.toContain('"chatboxLocation":"editor"')
		expect(await storedLocal(vault)).toMatchObject({
			ai: { chatboxLocation: ChatboxLocation.Editor },
		})
		expect(saveData).not.toHaveBeenCalled()
	})
})

describe('device-local session App opening mode', () => {
	it.each([undefined, 'automatic', 'Neutral / 中性 🌱', null])(
		'defaults missing or invalid mode %j to automatic',
		async (sessionAppOpenMode) => {
			const { plugin, service } = await fixture(
				{},
				{ ai: { sessionAppOpenMode } },
			)
			await service.onload()
			expect(plugin.localSettings.ai.sessionAppOpenMode).toBe(
				SessionAppOpenMode.Automatic,
			)
		},
	)

	it('persists manual opening independently of the Chatbox location', async () => {
		const { plugin, service, saveData } = await fixture(
			{},
			{
				ai: { chatboxLocation: ChatboxLocation.Editor },
			},
		)
		await service.onload()
		plugin.localSettings.ai.sessionAppOpenMode = SessionAppOpenMode.Manual
		await service.saveLocalSettings()
		await service.loadLocalSettings()
		expect((await readLocal(plugin)).ai.sessionAppOpenMode).toBe(
			SessionAppOpenMode.Manual,
		)
		expect(plugin.localSettings.ai.chatboxLocation).toBe(ChatboxLocation.Editor)
		expect(saveData).not.toHaveBeenCalled()
	})
})

describe('device-local module states', () => {
	it('migrates the old device file before applying settings', async () => {
		const { plugin, service, vault, localSettingsPath } = await fixture({
			remoteDir: '同步目录 🌱',
			configDirSyncMode: null,
			syncModule: ModuleState.Enabled,
			aiModule: ModuleState.Disabled,
		})
		const legacyPath = `${plugin.manifest.dir}/data.local.json`
		const legacy = {
			syncPolicy: SyncPolicy.ReceiveOnly,
			modules: { sync: ModuleState.Disabled },
			ai: { chatboxLocation: ChatboxLocation.Editor },
		}
		vault.seedFile(legacyPath, JSON.stringify(legacy))

		await service.onload()

		expect(plugin.applySettings).not.toHaveBeenCalled()
		expect(plugin.settings.configDirSyncMode).toBe('none')
		expect(plugin.localSettings).toMatchObject({
			...legacy,
			modules: { sync: ModuleState.Disabled, ai: ModuleState.Disabled },
		})
		const encrypted = await vault.adapter.read(localSettingsPath)
		expect(encrypted).toContain('"format":"nutstore-sync-aead"')
		expect(encrypted).not.toContain('"syncPolicy"')
		expect(await storedLocal(vault)).toEqual(plugin.localSettings)
		await service.setModuleState('sync', ModuleState.Enabled)
		expect((await readLocal(plugin)).modules.sync).toBe(ModuleState.Enabled)
		expect(JSON.parse(await vault.adapter.read(legacyPath))).toEqual(legacy)
	})

	it.each([{}, { futureSetting: '示例偏好 🌱' }])(
		'uses defaults without warning for device settings %j',
		async (local) => {
			const { plugin, service, vault, localSettingsPath } = await fixture(
				{},
				local,
			)
			await service.onload()
			await service.setModuleState('sync', ModuleState.Disabled)
			await localState(vault).write(local as Record<string, unknown>)
			const encrypted = vault.readTextDirect(localSettingsPath)
			const noticeCount = obsidianRuntime.notices.length

			expect((await readLocal(plugin)).modules.sync).toBe(ModuleState.Enabled)
			expect(obsidianRuntime.notices.slice(noticeCount)).toEqual([])
			expect(vault.readTextDirect(localSettingsPath)).toBe(encrypted)
		},
	)

	it('saves the loaded device settings through the recovery notice', async () => {
		const syncPolicy = SyncPolicy.ReceiveOnly
		const { service, vault, localSettingsPath } = await fixture(
			{},
			{ syncPolicy },
		)
		const button = Object.assign(new EventTarget(), { disabled: false })
		vi.stubGlobal('createFragment', (build: (fragment: unknown) => void) => {
			const fragment = { createDiv: vi.fn(), createEl: () => button }
			build(fragment)
			return fragment
		})
		try {
			await service.onload()
			await vault.adapter.write(localSettingsPath, '断写的设置 🌱')
			await service.loadLocalSettings()
			expect(vault.readTextDirect(localSettingsPath)).toBe('断写的设置 🌱')

			vault.faults.onWrite = () => new Error('示例写入失败 🧩')
			button.dispatchEvent(new Event('click'))
			await vi.waitFor(() => {
				expect(obsidianRuntime.notices.at(-1)?.message).toBe(
					'settings.deviceSettingsSaveFailed',
				)
			})
			expect(button.disabled).toBe(false)
			expect(vault.readTextDirect(localSettingsPath)).toBe('断写的设置 🌱')

			vault.faults.onWrite = undefined
			button.dispatchEvent(new Event('click'))

			await vi.waitFor(() => {
				expect(obsidianRuntime.notices.at(-1)?.message).toBe(
					'settings.deviceSettingsSaved',
				)
			})
			expect(await storedLocal(vault)).toMatchObject({
				syncPolicy,
			})
		} finally {
			vi.unstubAllGlobals()
		}
	})

	it('keeps the loaded choice if the file is unreadable and uses defaults if it is absent', async () => {
		const { plugin, service, vault, localSettingsPath } = await fixture(
			{},
			{ modules: { sync: ModuleState.Enabled } },
		)
		await service.onload()
		await service.setModuleState('sync', ModuleState.Disabled)
		await vault.adapter.write(localSettingsPath, '断写的配置 🧩')
		expect((await readLocal(plugin)).modules.sync).toBe(ModuleState.Disabled)
		expect(vault.readTextDirect(localSettingsPath)).toBe('断写的配置 🧩')
		await vault.adapter.remove(localSettingsPath)
		expect((await readLocal(plugin)).modules.sync).toBe(ModuleState.Enabled)
		expect(vault.nodes.has(localSettingsPath)).toBe(false)
	})

	it('uses in-memory defaults for a configured install without a device settings file', async () => {
		const { plugin, service, vault, localSettingsPath } = await fixture({})
		plugin.isAccountConfigured = () => true
		await service.onload()
		expect(plugin.localSettings.modules.sync).toBe(ModuleState.Enabled)
		expect(plugin.localSettings.syncPolicy).toBe(SyncPolicy.TwoWay)
		expect(vault.nodes.has(localSettingsPath)).toBe(false)
	})

	it('defaults to enabled for fresh or corrupt local data', async () => {
		for (const local of [undefined, { modules: { sync: '中性 🌱' } }]) {
			const { plugin, service } = await fixture({}, local)
			await service.onload()
			expect(plugin.localSettings.modules).toEqual({
				sync: ModuleState.Enabled,
				ai: ModuleState.Enabled,
			})
		}
	})

	it('persists toggles locally without writing synced data', async () => {
		const { plugin, saveData, service } = await fixture({})
		await service.onload()
		await service.setModuleState('ai', ModuleState.Disabled)
		expect((await readLocal(plugin)).modules.ai).toBe(ModuleState.Disabled)
		expect(plugin.applySettings).toHaveBeenCalled()
		expect(saveData).not.toHaveBeenCalled()
	})
})

describe('synchronized settings persistence', () => {
	it('writes every synchronized field to data.json and none to device settings', async () => {
		const { plugin, service, saveData, vault, localSettingsPath } =
			await fixture({})
		await service.onload()
		plugin.settings.account = '示例账号 🌱'
		plugin.settings.credential = '示例口令 🔑'
		plugin.settings.ai.defaultModel = undefined
		await service.saveSettings()
		expect(saveData.mock.lastCall?.[0]).toMatchObject({
			account: '示例账号 🌱',
			credential: '示例口令 🔑',
		})
		expect(vault.nodes.has(localSettingsPath)).toBe(false)
	})

	it('migrates the 1.6.2 SSO response out of data.json into encrypted local settings', async () => {
		const { plugin, service, saveData, vault, localSettingsPath } =
			await fixture({
				loginMode: 'sso',
				oauthResponseText: LEGACY_SSO_RESPONSE,
			})
		await service.onload()

		expect(plugin.settings).not.toHaveProperty('oauthResponseText')
		expect(plugin.localSettings.ssoCredentials).toEqual(LEGACY_SSO_CREDENTIALS)
		const raw = vault.readTextDirect(localSettingsPath) ?? ''
		expect(raw).toContain('"format":"nutstore-sync-aead"')
		expect(raw).not.toContain(LEGACY_SSO_CREDENTIALS.username)
		expect(raw).not.toContain(LEGACY_SSO_CREDENTIALS.access_token)
		expect(await storedLocal(vault)).toMatchObject({
			ssoCredentials: LEGACY_SSO_CREDENTIALS,
		})
		expect(saveData).toHaveBeenCalled()
		expect(saveData.mock.lastCall?.[0]).not.toHaveProperty('oauthResponseText')
		expect(saveData.mock.lastCall?.[0]).not.toHaveProperty('ssoCredentials')
	})

	it('keeps the 1.6.2 login retryable when encrypted local state cannot be written', async () => {
		const { plugin, service, vault, localSettingsPath, saveData } =
			await fixture({
				oauthResponseText: LEGACY_SSO_RESPONSE,
			})
		vault.faults.onWrite = () => new Error('写入中断 🧩')
		await service.onload()
		expect(saveData).not.toHaveBeenCalled()
		expect(plugin.localSettings.ssoCredentials).toBeUndefined()
		expect(vault.nodes.has(localSettingsPath)).toBe(false)

		vault.faults.onWrite = undefined
		await service.onload()
		expect(plugin.localSettings.ssoCredentials).toEqual(LEGACY_SSO_CREDENTIALS)
		expect(saveData).toHaveBeenCalledOnce()
		expect(saveData.mock.lastCall?.[0]).not.toHaveProperty('oauthResponseText')
	})

	it('retains the 1.6.2 response across ordinary saves until migration succeeds', async () => {
		const { plugin, service, vault, localSettingsPath, saveData } =
			await fixture({
				oauthResponseText: LEGACY_SSO_RESPONSE,
			})
		vault.faults.onWrite = () => new Error('写入中断 🧩')
		await service.onload()

		vault.faults.onWrite = undefined
		await service.saveSettings()
		expect(saveData.mock.lastCall?.[0]).toMatchObject({
			oauthResponseText: LEGACY_SSO_RESPONSE,
		})
		expect(vault.nodes.has(localSettingsPath)).toBe(false)

		await service.onload()
		expect(plugin.localSettings.ssoCredentials).toEqual(LEGACY_SSO_CREDENTIALS)
		expect(saveData.mock.lastCall?.[0]).not.toHaveProperty('oauthResponseText')
	})

	it('keeps the 1.6.2 login retryable when legacy device settings cannot be read', async () => {
		const { plugin, service, vault, localSettingsPath, saveData } =
			await fixture({
				oauthResponseText: LEGACY_SSO_RESPONSE,
			})
		const legacyPath = `${plugin.manifest.dir}/data.local.json`
		vault.seedFile(
			legacyPath,
			JSON.stringify({ syncPolicy: SyncPolicy.ReceiveOnly }),
		)
		vault.faults.onRead = (path) =>
			path === legacyPath ? new Error('读取中断 🧩') : undefined

		await service.onload()
		expect(saveData).not.toHaveBeenCalled()
		expect(plugin.localSettings.ssoCredentials).toBeUndefined()
		expect(vault.nodes.has(localSettingsPath)).toBe(false)

		vault.faults.onRead = undefined
		await service.onload()
		expect(plugin.localSettings.syncPolicy).toBe(SyncPolicy.ReceiveOnly)
		expect(plugin.localSettings.ssoCredentials).toEqual(LEGACY_SSO_CREDENTIALS)
		expect(saveData).toHaveBeenCalledOnce()
		expect(saveData.mock.lastCall?.[0]).not.toHaveProperty('oauthResponseText')
	})

	it('keeps a device login when retiring the 1.6.2 synced response', async () => {
		const current = {
			...LEGACY_SSO_CREDENTIALS,
			username: '设备账号 📘',
			access_token: 'current-device-token',
		}
		const { plugin, service, saveData } = await fixture(
			{ oauthResponseText: LEGACY_SSO_RESPONSE },
			{ ssoCredentials: current },
		)
		await service.onload()
		expect(plugin.localSettings.ssoCredentials).toEqual(current)
		expect(saveData).toHaveBeenCalledOnce()
		expect(saveData.mock.lastCall?.[0]).not.toHaveProperty('oauthResponseText')
	})

	it('keeps the legacy login while encrypted local state is damaged', async () => {
		const { plugin, service, vault, localSettingsPath, saveData } =
			await fixture({ oauthResponseText: LEGACY_SSO_RESPONSE })
		vault.seedFile(localSettingsPath, '受损的设备设置 🌿')
		await service.onload()
		expect(plugin.localSettings.ssoCredentials).toBeUndefined()
		expect(saveData).not.toHaveBeenCalled()
		expect(vault.readTextDirect(localSettingsPath)).toBe('受损的设备设置 🌿')
	})

	it('persists a whitelist edit to data.json', async () => {
		const { plugin, service, saveData } = await fixture({})
		await service.onload()
		await service.applySettingsPatch({
			realtimeSync: true,
			language: 'en',
			conflictStrategy: ConflictStrategy.LocalPriority,
		})
		expect(plugin.settings).toMatchObject({
			realtimeSync: true,
			language: 'en',
			conflictStrategy: ConflictStrategy.LocalPriority,
		})
		expect(saveData.mock.lastCall?.[0]).toMatchObject({
			realtimeSync: true,
			language: 'en',
		})
	})

	it('keeps damaged provider data until the provider configuration is repaired', async () => {
		const damagedProviders = { 'neutral-a': '损坏的配置 🌱' }
		const { plugin, service, saveData } = await fixture({
			ai: { providers: damagedProviders },
		})
		await service.onload()
		expect(plugin.settings.ai.providers).toEqual({})
		await service.saveSettings()
		expect(saveData.mock.lastCall?.[0]).toMatchObject({
			ai: { providers: damagedProviders },
		})
		const repaired = await fixture({
			ai: { providers: neutralProviderInputs },
		})
		await repaired.service.onload()
		expect(Object.keys(repaired.plugin.settings.ai.providers)).toEqual([
			'neutral-a',
			'neutral-b',
		])
	})

	it('appends exact filter rules, deduplicates, serializes concurrent writes, and rolls back on failure', async () => {
		const { plugin, service, saveData } = await fixture({
			filterRules: {
				rules: [
					{
						expr: '/已忽略 目录 📁',
						options: { caseSensitive: false },
						type: 'exclude',
					},
				],
			},
		})
		const rerenderIfVisible = vi.fn(async () => {})
		plugin.settingTab = { rerenderIfVisible } as never
		await service.onload()

		const added = await service.addExcludedFilterPaths([
			{ path: '笔记 🌱/测试?*[1].md', isDir: false },
		])
		expect(added).toHaveLength(1)
		expect(added[0].expr).toBe('/笔记 🌱/测试\\?\\*\\[1].md')
		expect(saveData).toHaveBeenCalledTimes(1)
		expect(rerenderIfVisible).toHaveBeenCalledTimes(1)

		// Already excluded directly or by an excluded parent directory -> no write.
		const skipped = await service.addExcludedFilterPaths([
			{ path: '笔记 🌱/测试?*[1].md', isDir: false },
			{ path: '已忽略 目录 📁/子文件.md', isDir: false },
		])
		expect(skipped).toEqual([])
		expect(saveData).toHaveBeenCalledTimes(1)
		expect(rerenderIfVisible).toHaveBeenCalledTimes(1)

		// Concurrent calls run sequentially so both rules persist.
		let releaseFirstSave!: () => void
		const firstSaveStarted = new Promise<void>((resolve) => {
			saveData.mockImplementationOnce(
				() =>
					new Promise<void>((done) => {
						releaseFirstSave = done
						resolve()
					}),
			)
		})
		const firstWrite = service.addExcludedFilterPaths([
			{ path: '并发 甲 🌿.md', isDir: false },
		])
		await firstSaveStarted
		const secondWrite = service.addExcludedFilterPaths([
			{ path: '并发 乙 📘.md', isDir: false },
		])
		releaseFirstSave()
		await Promise.all([firstWrite, secondWrite])
		expect(plugin.settings.filterRules.rules.map((r) => r.expr)).toEqual([
			'/已忽略 目录 📁',
			'/笔记 🌱/测试\\?\\*\\[1].md',
			'/并发 甲 🌿.md',
			'/并发 乙 📘.md',
		])

		// Failure during saveData rolls back in-memory rules without rerendering settings.
		const beforeFailure = [...plugin.settings.filterRules.rules]
		saveData.mockRejectedValueOnce(new Error('disk full'))
		await expect(
			service.addExcludedFilterPaths([{ path: '失败 回滚.md', isDir: false }]),
		).rejects.toThrow('disk full')
		expect(plugin.settings.filterRules.rules).toEqual(beforeFailure)
		expect(rerenderIfVisible).toHaveBeenCalledTimes(3)
	})

	it('preserves damaged device settings on disk and surfaces read failure without overwriting from legacy', async () => {
		const noticeMessages: string[] = []
		obsidianRuntime.onNotice = ({ message }) => {
			noticeMessages.push(
				typeof message === 'string' ? message : (message.textContent ?? ''),
			)
		}
		try {
			const { vault, plugin, service, localSettingsPath } = await fixture(
				{
					modules: { sync: ModuleState.Enabled, ai: ModuleState.Enabled },
				},
				undefined,
			)
			const rawDamaged = '{not valid json 🌱'
			vault.seedFile(localSettingsPath, rawDamaged)
			vault.seedFile(
				'插件/nutstore-sync 🌱/data.local.json',
				JSON.stringify({
					modules: { sync: ModuleState.Disabled, ai: ModuleState.Disabled },
				}),
			)

			await service.onload()

			expect(await vault.adapter.read(localSettingsPath)).toBe(rawDamaged)
			expect(plugin.localSettings.modules).toEqual({
				sync: ModuleState.Enabled,
				ai: ModuleState.Enabled,
			})
			expect(noticeMessages).toHaveLength(1)
		} finally {
			obsidianRuntime.reset()
		}
	})

	it('does not share nested DEFAULT_SETTINGS references across loads or mutations', async () => {
		const first = await fixture({})
		await first.service.onload()
		first.plugin.settings.skipLargeFiles.maxSize = '25 MB'
		first.plugin.settings.ai.subagents.explorer.enabled =
			!DEFAULT_SETTINGS.ai.subagents.explorer.enabled
		first.plugin.settings.ai.memory.path = '自定义记忆 🌱.md'
		first.plugin.settings.ai.disabledSkills.push('demo-技能-📘')

		const second = await fixture({})
		await second.service.onload()
		expect(second.plugin.settings.skipLargeFiles.maxSize).toBe(
			DEFAULT_SETTINGS.skipLargeFiles.maxSize,
		)
		expect(second.plugin.settings.ai.subagents.explorer.enabled).toBe(
			DEFAULT_SETTINGS.ai.subagents.explorer.enabled,
		)
		expect(second.plugin.settings.ai.memory.path).toBe(
			DEFAULT_SETTINGS.ai.memory.path,
		)
		expect(second.plugin.settings.ai.disabledSkills).toEqual([])
	})
})
