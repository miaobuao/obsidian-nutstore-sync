// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import type NutstorePlugin from '~/index'
import NutstoreLlmGatewayModal from './NutstoreLlmGatewayModal'

vi.mock('~/i18n', () => ({ default: { t: (key: string) => key } }))

it('keeps the latest usage through failed refreshes and tab changes', async () => {
	const getUsage = vi
		.fn()
		.mockResolvedValueOnce({ available_credit: 42 })
		.mockRejectedValueOnce(new Error('暂时不可用 🌿'))
		.mockResolvedValueOnce({ available_credit: 57 })
	const plugin = {
		app: {},
		settings: { ai: { providers: {} } },
		ai: {
			lifecycle: {
				scope: { signal: new AbortController().signal, ownModal: vi.fn() },
			},
			gateway: { getUsage },
		},
	} as unknown as NutstorePlugin
	const modal = new NutstoreLlmGatewayModal(plugin, vi.fn())
	const button = (selector: string) =>
		modal.contentEl.querySelector<HTMLButtonElement>(selector)!
	const refresh = () => button('[role="tabpanel"] button')
	const models = () => button('[data-nutstore-tab="models"]')
	const alert = () => modal.contentEl.querySelector('[role="alert"]')
	modal.open()
	try {
		expect(models().disabled).toBe(true)
		await vi.waitFor(() => expect(modal.contentEl.textContent).toContain('42'))
		refresh().click()
		expect(refresh().disabled).toBe(true)
		await vi.waitFor(() => expect(alert()?.textContent).toBe('暂时不可用 🌿'))
		expect(modal.contentEl.textContent).toContain('42')
		models().click()
		button('[data-nutstore-tab="usage"]').click()
		expect(getUsage).toHaveBeenCalledTimes(2)
		expect(alert()?.textContent).toBe('暂时不可用 🌿')
		refresh().click()
		await vi.waitFor(() => expect(modal.contentEl.textContent).toContain('57'))
		expect(alert()).toBeNull()
	} finally {
		modal.close()
	}
})
