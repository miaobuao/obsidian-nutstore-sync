import 'fake-indexeddb/auto'
import {
	chatMetaKV,
	chatSessionKV,
} from '~/ai/chat/session/legacy-session-store'

/**
 * Resets all `localforage` IndexedDB stores used by legacy chat persistence so
 * each simulation run starts from a hermetically isolated database state.
 */
export async function clearAllPluginStorage(): Promise<void> {
	await Promise.all([chatSessionKV.clear(), chatMetaKV.clear()])
}
