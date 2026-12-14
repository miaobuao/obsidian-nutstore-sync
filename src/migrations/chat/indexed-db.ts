import type {
	ChatSession,
	ChatSessionIndexItem,
	LegacyChatSession,
} from '~/ai/chat/domain'
import type { SessionsFileBackend } from '~/ai/chat/session/session-files'
import {
	readLegacyChatSession,
	type ChatMetaRecord,
	type SessionLegacyStore,
} from '~/ai/chat/session/legacy-session-store'
import { encodeChatSessionForStorage } from '~/ai/chat/session/session-persistence'
import type { LocalState } from '~/storage/local-state'
import logger from '~/utils/logger'
import { runMigration } from '../linear'

export interface LegacyMigrationResult {
	meta: ChatMetaRecord | null
	index: ChatSessionIndexItem[]
	migrated: boolean
	completed: boolean
}

type SessionStorageState =
	{ version: 0; session: ChatSession | LegacyChatSession } | { version: 1 }

async function writeLegacyChatCheckpoint(
	checkpoint: Pick<LocalState<1>, 'read' | 'write'> | undefined,
): Promise<boolean> {
	if (!checkpoint) return true
	try {
		await checkpoint.write(1)
		return true
	} catch (error) {
		logger.warn('Could not persist legacy chat migration checkpoint', error)
		return false
	}
}

export async function importLegacyChatSessions(
	legacy: SessionLegacyStore,
	backend: Pick<SessionsFileBackend, 'listSessionIds' | 'writeSessionFile'>,
	rehydrate: (stored: ChatSession | LegacyChatSession) => {
		session: ChatSession
	},
	checkpoint?: Pick<LocalState<1>, 'read' | 'write'>,
): Promise<LegacyMigrationResult | null> {
	if (checkpoint) {
		try {
			const marker = await checkpoint.read()
			if (marker.value === 1) {
				return null
			}
		} catch (error) {
			logger.warn('Could not read legacy chat migration checkpoint', error)
		}
	}

	let keys: string[]
	try {
		keys = await legacy.listSessionKeys()
	} catch {
		return null
	}
	if (keys.length === 0) {
		await writeLegacyChatCheckpoint(checkpoint)
		return null
	}
	let meta = {
		meta: null as ChatMetaRecord | null,
		index: [] as ChatSessionIndexItem[],
	}
	try {
		meta = await legacy.getMeta()
	} catch {
		/* keep defaults */
	}
	const diskIds = new Set(await backend.listSessionIds())
	let migrated = false
	let allSucceeded = true
	for (const key of keys) {
		if (diskIds.has(key)) {
			continue
		}
		try {
			const decoded = await readLegacyChatSession(legacy, key)
			if (!decoded) continue
			const rehydrated = rehydrate(decoded)
			const snapshot = await encodeChatSessionForStorage(rehydrated.session)
			const item = meta.index.find((entry) => entry.id === key)
			try {
				await runMigration<SessionStorageState, 1>(
					{ version: 0, session: decoded },
					1,
					{
						0: async () => {
							await backend.writeSessionFile(key, {
								session: snapshot,
								title: item?.title,
							})
							return { version: 1 as const }
						},
					},
				)
				migrated = true
			} catch (writeError) {
				allSucceeded = false
				logger.warn(
					`Failed to write migrated chat session ${key}, will retry later`,
					writeError,
				)
			}
		} catch (error) {
			logger.warn(`Failed to migrate chat session ${key}, skipping it`, error)
		}
	}
	const completed =
		allSucceeded && (await writeLegacyChatCheckpoint(checkpoint))
	return { ...meta, migrated, completed }
}
