import type { ChatSessionIndexItem } from '~/ai/chat/domain'
import {
	decodeChatSessionFromStorage,
	type PersistedChatSession,
} from '~/ai/chat/session/session-persistence'
import { createIndexedDbStorage } from '~/storage/indexed-db-storage'
import { PLUGIN_CACHE_DB_NAME } from '~/storage/kv'

const CHAT_META_KEY = 'chat_meta'
const CHAT_INDEX_KEY = 'chat_index'

export interface ChatMetaRecord {
	activeSessionId?: string
	orderedSessionIds: string[]
}

export const chatSessionKV = createIndexedDbStorage<PersistedChatSession>(
	PLUGIN_CACHE_DB_NAME,
	'chat_sessions',
)

export const chatMetaKV = createIndexedDbStorage<
	ChatMetaRecord | ChatSessionIndexItem[]
>(PLUGIN_CACHE_DB_NAME, 'chat_meta')

/**
 * Optional access to the legacy IndexedDB-backed session storage. Used once to
 * migrate existing sessions into vault JSON files and as a read fallback for
 * sessions whose file is not present on disk. Kept behind an interface so the
 * store stays testable without a live IndexedDB.
 */
export interface SessionLegacyStore {
	listSessionKeys(): Promise<string[]>
	getSession(id: string): Promise<unknown>
	unsetSession(id: string): Promise<void>
	getMeta(): Promise<{
		meta: ChatMetaRecord | null
		index: ChatSessionIndexItem[]
	}>
	/** False when localforage fell back instead of reading the IndexedDB store. */
	isUsingIndexedDb?(): boolean
}

export function createLegacySessionStore(): SessionLegacyStore {
	return {
		listSessionKeys: () => chatSessionKV.keys(),
		getSession: (id) => chatSessionKV.get(id),
		unsetSession: (id) => chatSessionKV.unset(id),
		getMeta: async () => {
			const [metaRaw, indexRaw] = await Promise.all([
				chatMetaKV.get(CHAT_META_KEY),
				chatMetaKV.get(CHAT_INDEX_KEY),
			])
			const meta = isChatMetaRecord(metaRaw) ? metaRaw : null
			const index = Array.isArray(indexRaw)
				? indexRaw.filter(isChatSessionIndexItem)
				: []
			return { meta, index }
		},
		isUsingIndexedDb: () =>
			chatSessionKV.isUsingIndexedDb() && chatMetaKV.isUsingIndexedDb(),
	}
}

function isChatMetaRecord(value: unknown): value is ChatMetaRecord {
	return (
		!!value &&
		typeof value === 'object' &&
		Array.isArray((value as ChatMetaRecord).orderedSessionIds)
	)
}

function isChatSessionIndexItem(value: unknown): value is ChatSessionIndexItem {
	return (
		!!value &&
		typeof value === 'object' &&
		typeof (value as ChatSessionIndexItem).id === 'string' &&
		typeof (value as ChatSessionIndexItem).title === 'string' &&
		typeof (value as ChatSessionIndexItem).createdAt === 'number' &&
		typeof (value as ChatSessionIndexItem).updatedAt === 'number'
	)
}

export function decodeLegacyChatSession(stored: unknown) {
	if (stored && typeof stored === 'object') {
		return decodeChatSessionFromStorage(stored as PersistedChatSession)
	}
	return undefined
}

export async function readLegacyChatSession(
	legacy: SessionLegacyStore,
	id: string,
) {
	return decodeLegacyChatSession(await legacy.getSession(id))
}
