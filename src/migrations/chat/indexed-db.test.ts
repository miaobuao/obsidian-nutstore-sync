import { describe, expect, it } from 'vitest'
import type { ChatSession, LegacyChatSession } from '~/ai/chat/domain'
import type { SessionLegacyStore } from '~/ai/chat/session/legacy-session-store'
import type { LocalStateSnapshot } from '~/storage/local-state'
import { importLegacyChatSessions } from './indexed-db'
import { migrateChatSession } from './session'

function createLegacySession(id: string): LegacyChatSession {
	const fragmentId = `片段-${id}`
	return {
		id,
		createdAt: 1,
		updatedAt: 2,
		fragments: [
			{
				id: fragmentId,
				createdAt: 1,
				updatedAt: 2,
				messages: [],
			},
		],
		activeFragmentId: fragmentId,
	}
}

function createRehydrate() {
	return (stored: ChatSession | LegacyChatSession) => ({
		session: migrateChatSession(stored).session,
	})
}

function createBackend() {
	const files = new Set<string>()
	const writes: string[] = []
	return {
		files,
		writes,
		backend: {
			listSessionIds: async () => [...files],
			writeSessionFile: async (id: string) => {
				writes.push(id)
				files.add(id)
			},
		},
	}
}

function createCheckpoint() {
	let value: 1 | undefined
	let writeCount = 0
	return {
		get value() {
			return value
		},
		get writeCount() {
			return writeCount
		},
		checkpoint: {
			read: async (): Promise<LocalStateSnapshot<1>> =>
				value === 1 ? { value, damaged: false } : { damaged: false },
			write: async (next: 1) => {
				value = next
				writeCount += 1
			},
		},
	}
}

describe('legacy chat migration completion', () => {
	it('does not checkpoint when listing legacy sessions fails, then retries', async () => {
		const id = '旧会话-中性-🌿'
		let failListing = true
		const legacy: SessionLegacyStore = {
			listSessionKeys: async () => {
				if (failListing) {
					failListing = false
					throw new Error('索引读取失败 🌿')
				}
				return [id]
			},
			getSession: async () => createLegacySession(id),
			unsetSession: async () => {},
			getMeta: async () => ({ meta: null, index: [] }),
		}
		const { backend, writes } = createBackend()
		const checkpoint = createCheckpoint()

		await expect(
			importLegacyChatSessions(
				legacy,
				backend,
				createRehydrate(),
				checkpoint.checkpoint,
			),
		).resolves.toBeNull()
		expect(writes).toEqual([])
		expect(checkpoint.writeCount).toBe(0)

		const result = await importLegacyChatSessions(
			legacy,
			backend,
			createRehydrate(),
			checkpoint.checkpoint,
		)
		expect(result).toMatchObject({ migrated: true, completed: true })
		expect(writes).toEqual([id])
		expect(checkpoint.value).toBe(1)
	})

	it('withholds completion when one session cannot be read, then retries it', async () => {
		const readableId = '可读会话-中性-🌿'
		const retryId = '重试会话-中性-🧩'
		let failRead = true
		const legacy: SessionLegacyStore = {
			listSessionKeys: async () => [readableId, retryId],
			getSession: async (id) => {
				if (id === retryId && failRead) {
					failRead = false
					throw new Error('会话读取失败 🌿')
				}
				return createLegacySession(id)
			},
			unsetSession: async () => {},
			getMeta: async () => ({ meta: null, index: [] }),
		}
		const { backend, writes } = createBackend()
		const checkpoint = createCheckpoint()

		const first = await importLegacyChatSessions(
			legacy,
			backend,
			createRehydrate(),
			checkpoint.checkpoint,
		)
		expect(first).toMatchObject({ migrated: true, completed: false })
		expect(writes).toEqual([readableId])
		expect(checkpoint.value).toBeUndefined()

		const second = await importLegacyChatSessions(
			legacy,
			backend,
			createRehydrate(),
			checkpoint.checkpoint,
		)
		expect(second).toMatchObject({ migrated: true, completed: true })
		expect(writes).toEqual([readableId, retryId])
		expect(checkpoint.value).toBe(1)
	})

	it('does not migrate sessions when legacy metadata cannot be read, then retries', async () => {
		const id = '元数据会话-中性-🌿'
		let failMeta = true
		const legacy: SessionLegacyStore = {
			listSessionKeys: async () => [id],
			getSession: async () => createLegacySession(id),
			unsetSession: async () => {},
			getMeta: async () => {
				if (failMeta) {
					failMeta = false
					throw new Error('元数据读取失败 🌿')
				}
				return {
					meta: { orderedSessionIds: [id] },
					index: [
						{
							id,
							title: '中性标题 🌿',
							createdAt: 1,
							updatedAt: 2,
						},
					],
				}
			},
		}
		const { backend, writes } = createBackend()
		const checkpoint = createCheckpoint()

		await expect(
			importLegacyChatSessions(
				legacy,
				backend,
				createRehydrate(),
				checkpoint.checkpoint,
			),
		).resolves.toBeNull()
		expect(writes).toEqual([])
		expect(checkpoint.value).toBeUndefined()

		const result = await importLegacyChatSessions(
			legacy,
			backend,
			createRehydrate(),
			checkpoint.checkpoint,
		)
		expect(result).toMatchObject({ migrated: true, completed: true })
		expect(writes).toEqual([id])
		expect(checkpoint.value).toBe(1)
	})

	it('withholds completion for a future-schema legacy session until it can be read', async () => {
		const id = '未来会话-中性-🌿'
		let stored: unknown = {
			...createLegacySession(id),
			schemaVersion: 99,
		}
		const legacy: SessionLegacyStore = {
			listSessionKeys: async () => [id],
			getSession: async () => stored,
			unsetSession: async () => {},
			getMeta: async () => ({ meta: null, index: [] }),
		}
		const { backend, writes } = createBackend()
		const checkpoint = createCheckpoint()

		const first = await importLegacyChatSessions(
			legacy,
			backend,
			createRehydrate(),
			checkpoint.checkpoint,
		)
		expect(first).toMatchObject({ migrated: false, completed: false })
		expect(writes).toEqual([])
		expect(checkpoint.value).toBeUndefined()

		stored = createLegacySession(id)
		const second = await importLegacyChatSessions(
			legacy,
			backend,
			createRehydrate(),
			checkpoint.checkpoint,
		)
		expect(second).toMatchObject({ migrated: true, completed: true })
		expect(writes).toEqual([id])
		expect(checkpoint.value).toBe(1)
	})

	it('skips deterministically corrupt records and completes the migration', async () => {
		const validId = '有效会话-中性-🌿'
		const corruptId = '损坏会话-中性-🧩'
		const legacy: SessionLegacyStore = {
			listSessionKeys: async () => [validId, corruptId],
			getSession: async (id) =>
				id === corruptId
					? { id: corruptId, __nutstore_chat_url_v1: true, href: '::invalid' }
					: createLegacySession(id),
			unsetSession: async () => {},
			getMeta: async () => ({ meta: null, index: [] }),
		}
		const { backend, writes } = createBackend()
		const checkpoint = createCheckpoint()

		const result = await importLegacyChatSessions(
			legacy,
			backend,
			createRehydrate(),
			checkpoint.checkpoint,
		)
		expect(result).toMatchObject({ migrated: true, completed: true })
		expect(writes).toEqual([validId])
		expect(checkpoint.value).toBe(1)
	})

	it('records completion when the legacy store is confirmed empty', async () => {
		const legacy: SessionLegacyStore = {
			listSessionKeys: async () => [],
			getSession: async () => undefined,
			unsetSession: async () => {},
			getMeta: async () => ({ meta: null, index: [] }),
		}
		const { backend, writes } = createBackend()
		const checkpoint = createCheckpoint()

		await expect(
			importLegacyChatSessions(
				legacy,
				backend,
				createRehydrate(),
				checkpoint.checkpoint,
			),
		).resolves.toBeNull()
		expect(writes).toEqual([])
		expect(checkpoint.value).toBe(1)
	})

	it('does not treat an empty fallback driver as a completed IndexedDB migration', async () => {
		const legacy: SessionLegacyStore = {
			listSessionKeys: async () => [],
			getSession: async () => undefined,
			unsetSession: async () => {},
			getMeta: async () => ({ meta: null, index: [] }),
			isUsingIndexedDb: () => false,
		}
		const { backend } = createBackend()
		const checkpoint = createCheckpoint()

		await expect(
			importLegacyChatSessions(
				legacy,
				backend,
				createRehydrate(),
				checkpoint.checkpoint,
			),
		).resolves.toBeNull()
		expect(checkpoint.value).toBeUndefined()
	})

	it('withholds completion when migrated records came from a fallback driver', async () => {
		const id = '回退会话-中性-🌿'
		const legacy: SessionLegacyStore = {
			listSessionKeys: async () => [id],
			getSession: async () => createLegacySession(id),
			unsetSession: async () => {},
			getMeta: async () => ({ meta: null, index: [] }),
			isUsingIndexedDb: () => false,
		}
		const { backend, writes } = createBackend()
		const checkpoint = createCheckpoint()

		const result = await importLegacyChatSessions(
			legacy,
			backend,
			createRehydrate(),
			checkpoint.checkpoint,
		)
		expect(result).toMatchObject({ migrated: true, completed: false })
		expect(writes).toEqual([id])
		expect(checkpoint.value).toBeUndefined()
	})
})
