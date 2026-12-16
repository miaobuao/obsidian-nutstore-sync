// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { MemoryVault } from '@test/harness/memory-vault'
import type NutstorePlugin from '~/index'
import SettingsService from '~/services/settings.service'
import NutstoreEnterpriseBaseUrlModal from './NutstoreEnterpriseBaseUrlModal'

vi.mock('~/i18n', () => ({ default: { t: (key: string) => key } }))

it('persists an edited and cleared enterprise endpoint across settings reloads', async () => {
	let disk: Record<string, unknown> = {
		nutstoreEnterpriseBaseUrl: 'https://neutral.example.test/旧目录🌱',
	}
	const saveData = vi.fn(async (value: Record<string, unknown>) => {
		disk = structuredClone(value)
	})
	const plugin = {
		app: new MemoryVault().app,
		manifest: {},
		loadData: async () => structuredClone(disk),
		saveData,
		applySettings: vi.fn(async () => {}),
	} as unknown as NutstorePlugin
	const service = new SettingsService(plugin)
	Object.assign(plugin, { settingsService: service })
	await service.loadSettings()

	const next = 'https://neutral.example.test/资料📘/'
	const normalized = new URL(next).toString().slice(0, -1)
	for (const [value, expected] of [
		[next, normalized],
		['   ', ''],
	]) {
		const modal = new NutstoreEnterpriseBaseUrlModal(plugin)
		modal.open()
		try {
			const input = modal.contentEl.querySelector('input')!
			input.value = value
			input.dispatchEvent(new Event('input'))
			modal.contentEl.querySelector('button')!.click()
			await vi.waitFor(() =>
				expect(disk.nutstoreEnterpriseBaseUrl).toBe(expected),
			)
			await service.loadSettings()
			expect(plugin.settings.nutstoreEnterpriseBaseUrl).toBe(expected)
		} finally {
			modal.close()
		}
	}
})
