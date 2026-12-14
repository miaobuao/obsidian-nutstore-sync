import { isAbortError } from '~/utils/abort'
import { Notice } from 'obsidian'
import type { ChatSession, LegacyChatSession } from '~/ai/chat/domain'

import { ChatSessionIndexItem } from '~/ai/chat/domain'
import { deriveTitle } from '~/ai/chat/messages/message-utils'
import type { ChatState } from '~/ai/chat/runtime/chat-state'
import type { Selection } from '~/ai/chat/runtime/selection'
import {
	SessionFileCorruptError,
	SessionsFileBackend,
	getChatSessionPath,
	type ChatMetaFile,
	type ChatMetaSessionInfo,
	type ChatSessionFilePayload,
} from '~/ai/chat/session/session-files'
import i18n from '~/i18n'
import {
	decodeChatSessionFromStorage,
	encodeChatSessionForStorage,
} from '~/ai/chat/session/session-persistence'
import { UnsupportedChatSchemaVersionError } from '~/ai/chat/session/session-schema'
import { migrateChatSession } from '~/migrations/chat/session'
import {
	readLegacyChatSession,
	type SessionLegacyStore,
} from '~/ai/chat/session/legacy-session-store'
import {
	importLegacyChatSessions,
	type LegacyMigrationResult,
} from '~/migrations/chat/indexed-db'
import type { LocalState } from '~/storage/local-state'
import type { ChatAgentState, ReversibleToolOp } from '~/ai/chat/types'
import { normalizeReversibleToolOpRecord } from '~/ai/chat/messages/reversible-op-utils'
import { MASTER_AGENT_ID } from '~/ai/chat/agents/registry'
import { normalizeRehydratedExecution } from '~/ai/chat/session/rehydration-execution'
import logger from '~/utils/logger'

export class SessionUnavailableError extends Error {
	constructor(
		public readonly sessionId: string,
		options?: { cause?: unknown },
	) {
		super(i18n.t('chatbox.errors.sessionNotFound'), options)
		this.name = 'SessionUnavailableError'
	}
}

export class SessionStore {
	private persistQueues = new Map<string, Promise<void>>()
	private metaProtectedByFutureVersion = false
	private legacyMigrationCompleted = false
	private preservedFutureMeta = new Map<
		string,
		ChatMetaSessionInfo | undefined
	>()
	private preservedFutureOrder: string[] = []
	private preservedFutureActiveId?: string

	constructor(
		private state: ChatState,
		private selection: Selection,
		private backend: SessionsFileBackend,
		private legacy: SessionLegacyStore,
		private resetSessionExecution: (
			sessionId: string,
			session: ChatSession,
		) => void = () => {},
		private legacyCheckpoint?: Pick<LocalState<1>, 'read' | 'write'>,
	) {}

	private async readMetaFileSafe(): Promise<ChatMetaFile | null> {
		try {
			const meta = await this.backend.readMetaFile()
			this.metaProtectedByFutureVersion = false
			return meta
		} catch (error) {
			if (error instanceof UnsupportedChatSchemaVersionError) {
				this.metaProtectedByFutureVersion = true
				logger.warn(
					`Chat meta file uses unsupported future schemaVersion ${error.schemaVersion}; keeping on-disk file untouched`,
				)
				return null
			}
			throw error
		}
	}

	private async isLegacyMigrationComplete(): Promise<boolean> {
		if (this.legacyMigrationCompleted) return true
		if (!this.legacyCheckpoint) return false
		try {
			const marker = await this.legacyCheckpoint.read()
			if (marker.value === 1) {
				this.legacyMigrationCompleted = true
				return true
			}
		} catch {
			/* fall back to attempting migration/read */
		}
		return false
	}

	async loadSessionIndex() {
		const legacyMigration = await importLegacyChatSessions(
			this.legacy,
			this.backend,
			(stored) => this.rehydrateSession(stored),
			this.legacyCheckpoint,
		)
		if (legacyMigration === null) {
			this.legacyMigrationCompleted = await this.isLegacyMigrationComplete()
		} else if (legacyMigration.completed) {
			this.legacyMigrationCompleted = true
		}
		const diskIds = new Set(await this.backend.listSessionIds())
		const meta = await this.readMetaFileSafe()
		const cachedIndex = legacyMigration?.migrated
			? null
			: buildSessionIndexFromMeta(meta, diskIds)
		if (cachedIndex) {
			this.preservedFutureMeta.clear()
			this.preservedFutureOrder = []
			this.preservedFutureActiveId = undefined
			this.state.sessionIndex = cachedIndex
			this.state.activeSessionId =
				meta?.activeSessionId && diskIds.has(meta.activeSessionId)
					? meta.activeSessionId
					: cachedIndex[0]?.id
			return
		}
		await this.reconcileSessionIndex(legacyMigration, { diskIds, meta })
	}

	async loadInitialSession() {
		await this.loadSessionIndex()
		const activeSessionId = this.state.activeSessionId
		if (!activeSessionId) return undefined

		try {
			return await this.loadSessionById(activeSessionId)
		} catch (error) {
			if (!(error instanceof SessionUnavailableError)) throw error
		}

		await this.reconcileSessionIndex(null)
		const fallbackSessionId = this.state.activeSessionId
		if (!fallbackSessionId) return undefined
		return this.loadSessionById(fallbackSessionId)
	}

	private async reconcileSessionIndex(
		legacyMigration: LegacyMigrationResult | null,
		known?: {
			diskIds: Set<string>
			meta: ChatMetaFile | null
		},
	) {
		const diskIds =
			known?.diskIds ?? new Set(await this.backend.listSessionIds())
		const meta = known ? known.meta : await this.readMetaFileSafe()
		const validItems = new Map<string, ChatSessionIndexItem>()
		const futureMeta = new Map<string, ChatMetaSessionInfo | undefined>()
		for (const id of diskIds) {
			try {
				const payload = await this.backend.readSessionFile(id)
				const stored = decodeChatSessionFromStorage(payload.session)
				const { session } = this.rehydrateSession(stored)
				const cached = meta?.sessions?.[id]
				validItems.set(id, {
					id,
					title: payload.title || cached?.title || i18n.t('chatbox.newChat'),
					createdAt: cached?.createdAt ?? numberOrZero(session.createdAt),
					updatedAt: cached?.updatedAt ?? numberOrZero(session.updatedAt),
					appId: session.appId,
				})
			} catch (error) {
				if (error instanceof UnsupportedChatSchemaVersionError) {
					futureMeta.set(id, meta?.sessions?.[id])
				}
				/* skip unreadable/future session files from active index */
			}
		}

		const legacyOrder =
			legacyMigration?.meta?.orderedSessionIds ??
			legacyMigration?.index.map((item) => item.id) ??
			[]
		const preferredOrders =
			legacyMigration?.migrated || !meta
				? [legacyOrder, meta?.orderedSessionIds ?? []]
				: [meta.orderedSessionIds, legacyOrder]
		const items: ChatSessionIndexItem[] = []
		const indexedIds = new Set<string>()
		const orderedAllIds: string[] = []
		const seenOrderIds = new Set<string>()
		for (const id of [...preferredOrders.flat(), ...diskIds]) {
			if (!seenOrderIds.has(id) && (validItems.has(id) || futureMeta.has(id))) {
				seenOrderIds.add(id)
				orderedAllIds.push(id)
			}
			const item = validItems.get(id)
			if (!item || indexedIds.has(id)) {
				continue
			}
			items.push(item)
			indexedIds.add(id)
		}

		this.preservedFutureMeta = futureMeta
		this.preservedFutureOrder = orderedAllIds
		this.preservedFutureActiveId =
			meta?.activeSessionId && futureMeta.has(meta.activeSessionId)
				? meta.activeSessionId
				: undefined
		this.state.sessionIndex = items
		const preferredActive =
			legacyMigration?.migrated || !meta
				? [legacyMigration?.meta?.activeSessionId, meta?.activeSessionId]
				: [meta.activeSessionId, legacyMigration?.meta?.activeSessionId]
		this.state.activeSessionId =
			preferredActive.find((id): id is string => !!id && validItems.has(id)) ??
			items[0]?.id
		await this.persistMetaAndIndex()
	}

	async loadSessionById(sessionId: string) {
		try {
			return await this.loadSessionByIdUnchecked(sessionId)
		} catch (error) {
			if (!(error instanceof SessionUnavailableError)) throw error
			if (!(error.cause instanceof UnsupportedChatSchemaVersionError)) {
				try {
					await this.reconcileSessionIndex(null)
				} catch (reconcileError) {
					logger.warn(
						`Failed to reconcile unavailable chat session ${sessionId}`,
						reconcileError,
					)
				}
			}
			throw error
		}
	}

	private async loadSessionByIdUnchecked(sessionId: string) {
		const cached = this.state.loadedSessions.get(sessionId)
		if (cached) {
			return cached
		}

		let payload: ChatSessionFilePayload | undefined
		try {
			payload = await this.backend.readSessionFile(sessionId)
		} catch (error) {
			if (error instanceof UnsupportedChatSchemaVersionError) {
				new Notice(
					i18n.t('chatbox.errors.unsupportedSessionSchemaVersion', {
						path: getChatSessionPath(sessionId),
					}),
					10000,
				)
				throw new SessionUnavailableError(sessionId, {
					cause: error,
				})
			}
			if (error instanceof SessionFileCorruptError) {
				new Notice(
					i18n.t('chatbox.errors.corruptSessionFile', {
						path: error.filePath,
					}),
					10000,
				)
				throw new SessionUnavailableError(sessionId, {
					cause: error,
				})
			}
			payload = undefined
		}

		let stored: ChatSession | LegacyChatSession | undefined
		let embeddedTitle: string | undefined
		if (payload) {
			try {
				stored = decodeChatSessionFromStorage(payload.session)
			} catch (error) {
				new Notice(
					i18n.t('chatbox.errors.corruptSessionFile', {
						path: getChatSessionPath(sessionId),
					}),
					10000,
				)
				throw new SessionUnavailableError(sessionId, { cause: error })
			}
			embeddedTitle = payload.title
		} else if (!(await this.isLegacyMigrationComplete())) {
			stored = await readLegacyChatSession(this.legacy, sessionId).catch(
				() => undefined,
			)
		}
		if (!stored) {
			throw new SessionUnavailableError(sessionId)
		}

		let rehydrated: ReturnType<SessionStore['rehydrateSession']>
		try {
			// Migration and normalization validate persisted history too; report
			// their failures through the same boundary as decoding failures.
			rehydrated = this.rehydrateSession(stored)
		} catch (error) {
			new Notice(
				i18n.t(
					error instanceof UnsupportedChatSchemaVersionError
						? 'chatbox.errors.unsupportedSessionSchemaVersion'
						: 'chatbox.errors.corruptSessionFile',
					{
						path: getChatSessionPath(sessionId),
					},
				),
				10000,
			)
			throw new SessionUnavailableError(sessionId, { cause: error })
		}
		const { session, changed } = rehydrated
		this.resetSessionExecution(sessionId, session)
		this.state.loadedSessions.set(sessionId, session)

		const existing = this.state.sessionIndex.find(
			(item) => item.id === sessionId,
		)
		const freshTitle =
			embeddedTitle && embeddedTitle !== i18n.t('chatbox.newChat')
				? embeddedTitle
				: existing?.title && existing.title !== i18n.t('chatbox.newChat')
					? existing.title
					: deriveTitle(session)
		this.upsertSessionIndexItem(session, freshTitle)

		if (changed || !payload || !embeddedTitle) {
			await this.persistSession(session)
			await this.persistMetaAndIndex()
		}
		return session
	}

	async persistSession(
		session: ChatSession,
		isCurrent: () => boolean = () =>
			this.state.loadedSessions.get(session.id) === session,
	) {
		if (this.state.deletedSessionIds.has(session.id) || !isCurrent()) {
			return
		}
		const sessionId = session.id
		const previous = this.persistQueues.get(sessionId) ?? Promise.resolve()
		const title = this.getIndexedTitle(session)
		const write = previous
			.catch(() => undefined)
			.then(async () => {
				if (this.state.deletedSessionIds.has(sessionId) || !isCurrent()) return
				const snapshot = await encodeChatSessionForStorage(session)
				if (this.state.deletedSessionIds.has(sessionId) || !isCurrent()) return
				await this.backend.writeSessionFile(sessionId, {
					session: snapshot,
					title,
				})
			})
		this.persistQueues.set(sessionId, write)
		void write
			.finally(() => {
				if (this.persistQueues.get(sessionId) === write) {
					this.persistQueues.delete(sessionId)
				}
			})
			.catch((error) => {
				if (!isAbortError(error))
					logger.error('Failed to persist chat session', error)
			})
		await write
	}

	async persistMetaAndIndex() {
		if (this.metaProtectedByFutureVersion) {
			return
		}
		const sessions: ChatMetaFile['sessions'] = {}
		const currentIds = new Set<string>()
		for (const item of this.state.sessionIndex) {
			currentIds.add(item.id)
			sessions[item.id] = {
				title: item.title,
				createdAt: item.createdAt,
				updatedAt: item.updatedAt,
				appId: item.appId,
			}
		}
		const preservedIds = new Set<string>()
		for (const [id, info] of this.preservedFutureMeta) {
			if (this.state.deletedSessionIds.has(id) || currentIds.has(id)) continue
			preservedIds.add(id)
			if (info) sessions[id] = info
		}
		const orderedSessionIds: string[] = []
		const seenOrder = new Set<string>()
		for (const item of this.state.sessionIndex) {
			if (!seenOrder.has(item.id)) {
				seenOrder.add(item.id)
				orderedSessionIds.push(item.id)
			}
		}
		for (const id of this.preservedFutureOrder) {
			if (preservedIds.has(id) && !seenOrder.has(id)) {
				seenOrder.add(id)
				orderedSessionIds.push(id)
			}
		}
		for (const id of preservedIds) {
			if (!seenOrder.has(id)) {
				seenOrder.add(id)
				orderedSessionIds.push(id)
			}
		}
		const meta: ChatMetaFile = {
			activeSessionId:
				this.state.activeSessionId ??
				(this.preservedFutureActiveId &&
				preservedIds.has(this.preservedFutureActiveId)
					? this.preservedFutureActiveId
					: undefined),
			orderedSessionIds,
			sessions,
		}
		try {
			await this.backend.writeMetaFile(meta)
		} catch (error) {
			if (error instanceof UnsupportedChatSchemaVersionError) {
				this.metaProtectedByFutureVersion = true
				logger.warn(
					`Skipped overwriting chat meta file with unsupported future schemaVersion ${error.schemaVersion}`,
				)
				return
			}
			throw error
		}
	}

	async deleteSession(sessionId: string) {
		this.state.deletedSessionIds.add(sessionId)
		await this.persistQueues.get(sessionId)?.catch(() => undefined)
		await this.backend.deleteSessionFile(sessionId)
		try {
			await this.legacy.unsetSession(sessionId)
		} catch {
			/* best-effort legacy cleanup */
		}
	}

	private getIndexedTitle(session: ChatSession): string | undefined {
		const title = this.state.sessionIndex.find(
			(item) => item.id === session.id,
		)?.title
		if (title && title !== i18n.t('chatbox.newChat')) {
			return title
		}
		return undefined
	}

	rehydrateSession(session: ChatSession | LegacyChatSession) {
		const migrated = migrateChatSession(session)
		const { session: rehydrated, changed: opsRewritten } =
			this.normalizeSession(migrated.session)
		const selectionChanged = this.selection.sanitizeSessionSelection(rehydrated)
		let changed = migrated.changed || selectionChanged || opsRewritten

		changed = normalizeRehydratedExecution(rehydrated) || changed

		return {
			session: rehydrated,
			changed,
		}
	}

	normalizeSession(session: ChatSession): {
		session: ChatSession
		changed: boolean
	} {
		let changed = false
		const normalizeMessage = (message: ChatAgentState['timeline'][number]) => ({
			...message,
			metadata: message.metadata
				? {
						...message.metadata,
						llm: message.metadata.llm ? { ...message.metadata.llm } : undefined,
					}
				: { createdAt: session.createdAt },
			parts: [...message.parts],
		})
		const normalizeAgent = (agent: ChatAgentState): ChatAgentState => {
			const normalizeTimestamp = (value: unknown) =>
				typeof value === 'number' && Number.isFinite(value) ? value : undefined
			const subagents = Object.fromEntries(
				Object.entries(agent.subagents ?? {}).map(([id, child]) => [
					id,
					normalizeAgent(child),
				]),
			)
			const normalizeOperations = (operations: ReversibleToolOp[]) => {
				const normalized: ReversibleToolOp[] = []
				for (const operation of operations) {
					const canonical = normalizeReversibleToolOpRecord(operation)
					if (!canonical) {
						changed = true
						continue
					}
					if (canonical.vaultPath !== operation.vaultPath) {
						changed = true
					}
					normalized.push(canonical)
				}
				return normalized
			}
			const storedPendingInputs = Array.isArray(agent.pendingInputs)
				? agent.pendingInputs
				: []
			const pendingInputs = storedPendingInputs.map(normalizeMessage)
			const timeline = Array.isArray(agent.timeline)
				? agent.timeline.map(normalizeMessage)
				: []
			const model =
				agent.model &&
				typeof agent.model.providerId === 'string' &&
				typeof agent.model.modelId === 'string'
					? {
							providerId: agent.model.providerId,
							modelId: agent.model.modelId,
						}
					: undefined
			if (agent.model !== undefined && !model) changed = true
			return {
				id: agent.id,
				type:
					agent.type ||
					(agent.id === MASTER_AGENT_ID ? MASTER_AGENT_ID : 'subagent'),
				model,
				status: agent.id === MASTER_AGENT_ID ? 'idle' : agent.status,
				createdAt: agent.createdAt || session.createdAt,
				startedAt: normalizeTimestamp(agent.startedAt),
				finishedAt: normalizeTimestamp(agent.finishedAt),
				resultPath:
					typeof agent.resultPath === 'string' ? agent.resultPath : undefined,
				executionId: agent.executionId,
				executions: agent.executions,
				timeline,
				pendingInputs,
				operations: Object.fromEntries(
					Object.entries(agent.operations ?? {}).map(
						([messageId, operations]) => [
							messageId,
							normalizeOperations(operations ?? []),
						],
					),
				),
				toolTimings: Object.fromEntries(
					Object.entries(agent.toolTimings ?? {}).flatMap(
						([toolCallId, timing]) => {
							const startedAt = normalizeTimestamp(timing?.startedAt)
							if (startedAt === undefined) return []
							const finishedAt = normalizeTimestamp(timing.finishedAt)
							return [
								[
									toolCallId,
									{
										startedAt,
										...(finishedAt === undefined ? {} : { finishedAt }),
									},
								],
							]
						},
					),
				),
				readVaultPaths: Array.isArray(agent.readVaultPaths)
					? agent.readVaultPaths.filter((path) => typeof path === 'string')
					: undefined,
				subagents,
			}
		}
		const master = normalizeAgent(session.subagents.master)
		return {
			session: {
				schemaVersion: 2,
				id: session.id,
				createdAt: session.createdAt,
				updatedAt: session.updatedAt || session.createdAt,
				model: session.model ? { ...session.model } : undefined,
				systemPrompt: session.systemPrompt,
				disabledMcpServers: Array.isArray(session.disabledMcpServers)
					? session.disabledMcpServers.filter(
							(name): name is string => typeof name === 'string',
						)
					: undefined,
				subagents: { master },
				appId: session.appId,
			},
			changed,
		}
	}

	upsertSessionIndexItem(
		session: ChatSession,
		title?: string,
		prepend = false,
	) {
		if (this.state.deletedSessionIds.has(session.id)) {
			return
		}
		const existingTitle =
			this.state.sessionIndex.find((e) => e.id === session.id)?.title ??
			i18n.t('chatbox.newChat')
		const item: ChatSessionIndexItem = {
			id: session.id,
			title: title ?? existingTitle,
			createdAt: session.createdAt,
			updatedAt: session.updatedAt,
			appId: session.appId,
		}
		const existingIndex = this.state.sessionIndex.findIndex(
			(entry) => entry.id === session.id,
		)
		if (existingIndex === -1) {
			this.state.sessionIndex = prepend
				? [item, ...this.state.sessionIndex]
				: [...this.state.sessionIndex, item]
			return
		}

		const nextIndex = this.state.sessionIndex.slice()
		nextIndex[existingIndex] = item
		if (prepend && existingIndex > 0) {
			nextIndex.splice(existingIndex, 1)
			nextIndex.unshift(item)
		}
		this.state.sessionIndex = nextIndex
	}
}

function numberOrZero(value: unknown): number {
	return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function buildSessionIndexFromMeta(
	meta: ChatMetaFile | null,
	diskIds: Set<string>,
): ChatSessionIndexItem[] | null {
	if (!meta || meta.orderedSessionIds.length !== diskIds.size) return null

	const indexedIds = new Set<string>()
	const items: ChatSessionIndexItem[] = []
	for (const id of meta.orderedSessionIds) {
		const info = meta.sessions[id]
		if (
			!diskIds.has(id) ||
			indexedIds.has(id) ||
			!info ||
			typeof info.title !== 'string' ||
			!Number.isFinite(info.createdAt) ||
			!Number.isFinite(info.updatedAt)
		) {
			return null
		}
		indexedIds.add(id)
		items.push({ id, ...info })
	}

	return Object.keys(meta.sessions).length === diskIds.size ? items : null
}
