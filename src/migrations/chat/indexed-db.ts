import type {
	ChatSession,
	ChatSessionIndexItem,
	LegacyChatSession,
} from '~/ai/chat/domain'
import type { SessionsFileBackend } from '~/ai/chat/session/session-files'
import {
	decodeLegacyChatSession,
	type ChatMetaRecord,
	type SessionLegacyStore,
} from '~/ai/chat/session/legacy-session-store'
import { encodeChatSessionForStorage } from '~/ai/chat/session/session-persistence'
import { UnsupportedChatSchemaVersionError } from '~/ai/chat/session/session-schema'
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
	} catch (error) {
		logger.warn('Could not list legacy chat sessions, will retry later', error)
		return null
	}
	if (keys.length === 0) {
		if (legacy.isUsingIndexedDb?.() !== false) {
			await writeLegacyChatCheckpoint(checkpoint)
		}
		return null
	}
	let meta: {
		meta: ChatMetaRecord | null
		index: ChatSessionIndexItem[]
	}
	try {
		meta = await legacy.getMeta()
	} catch (error) {
		logger.warn('Could not read legacy chat metadata, will retry later', error)
		return null
	}
	let allSucceeded = true
	const diskIds = new Set(await backend.listSessionIds())
	let migrated = false
	for (const key of keys) {
		if (diskIds.has(key)) {
			continue
		}
		let stored: unknown
		try {
			stored = await legacy.getSession(key)
		} catch (error) {
			allSucceeded = false
			logger.warn(
				`Could not read legacy chat session ${key}, will retry later`,
				error,
			)
			continue
		}
		let decoded: ReturnType<typeof decodeLegacyChatSession>
		try {
			decoded = decodeLegacyChatSession(stored)
		} catch (error) {
			logger.warn(`Skipping corrupt legacy chat session ${key}`, error)
			continue
		}
		if (!decoded) continue
		let rehydrated: ReturnType<typeof rehydrate>
		try {
			rehydrated = rehydrate(decoded)
		} catch (error) {
			if (error instanceof UnsupportedChatSchemaVersionError) {
				allSucceeded = false
				logger.warn(
					`Legacy chat session ${key} uses unsupported schemaVersion ${error.schemaVersion}, will retry later`,
					error,
				)
			} else {
				logger.warn(`Skipping invalid legacy chat session ${key}`, error)
			}
			continue
		}
		try {
			const snapshot = await encodeChatSessionForStorage(rehydrated.session)
			const item = meta.index.find((entry) => entry.id === key)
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
		} catch (error) {
			allSucceeded = false
			logger.warn(
				`Failed to migrate chat session ${key}, will retry later`,
				error,
			)
		}
	}
	const completed =
		allSucceeded &&
		legacy.isUsingIndexedDb?.() !== false &&
		(await writeLegacyChatCheckpoint(checkpoint))
	return { ...meta, migrated, completed }
}
