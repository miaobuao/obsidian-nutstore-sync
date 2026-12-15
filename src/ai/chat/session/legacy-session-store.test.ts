import { afterEach, describe, expect, it, vi } from 'vitest'
import {
	chatMetaKV,
	chatSessionKV,
	createLegacySessionStore,
} from './legacy-session-store'

afterEach(() => {
	vi.restoreAllMocks()
})

describe('createLegacySessionStore', () => {
	it('surfaces IndexedDB read failures instead of returning empty values', async () => {
		const error = new Error('数据库暂不可用 🌿')
		vi.spyOn(chatSessionKV, 'keys').mockRejectedValueOnce(error)
		vi.spyOn(chatSessionKV, 'get').mockRejectedValueOnce(error)
		vi.spyOn(chatMetaKV, 'get').mockRejectedValueOnce(error)

		const store = createLegacySessionStore()
		await expect(store.listSessionKeys()).rejects.toBe(error)
		await expect(store.getSession('旧会话-中性-🌿')).rejects.toBe(error)
		await expect(store.getMeta()).rejects.toBe(error)
	})

	it('reports fallback when either legacy store leaves IndexedDB', () => {
		vi.spyOn(chatSessionKV, 'isUsingIndexedDb').mockReturnValue(true)
		vi.spyOn(chatMetaKV, 'isUsingIndexedDb').mockReturnValue(false)

		expect(createLegacySessionStore().isUsingIndexedDb?.()).toBe(false)
	})
})
