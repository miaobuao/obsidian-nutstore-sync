import { expect, it, vi } from 'vitest'
import { createTestProvider } from '@test/harness/ai-runtime-harness'
import { ChatState } from './chat-state'
import { Selection } from './selection'

it('uses the live default until a model is selected and drops the override on settings changes', () => {
	const first = createTestProvider('服务甲 🌿', '模型一 📘')
	const second = createTestProvider('服务乙 🌱', '模型二 🍃')
	const extra = createTestProvider(first.id, '备选 🍀')
	Object.assign(first.models, extra.models)
	const settings = {
		providers: { [first.id]: first, [second.id]: second },
		defaultModel: { providerId: first.id, modelId: '模型一 📘' },
	}
	const persist = vi.fn()
	const selection = new Selection(
		() => settings,
		new ChatState(),
		vi.fn(),
		persist,
	)
	expect(selection.getEmptyStateSelection()).toEqual(settings.defaultModel)

	selection.selectModel('备选 🍀')
	expect(selection.getEmptyStateSelection()).toEqual({
		providerId: first.id,
		modelId: '备选 🍀',
	})
	selection.resetPendingSelection()
	settings.defaultModel = { providerId: second.id, modelId: '模型二 🍃' }
	expect(selection.getEmptyStateSelection()).toEqual(settings.defaultModel)
	expect(persist).not.toHaveBeenCalled()
})
