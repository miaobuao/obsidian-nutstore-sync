import { isAbortError, throwIfAborted } from '~/utils/abort'
import { Notice } from 'obsidian'
import { runAsyncPool } from '~/utils/async-pool'
import type {
	ChatSession,
	ChatSessionIndexItem,
	ChatAgentState,
} from '~/ai/chat/types'
import type {
	PersistedChatSession,
	ReversibleToolOp,
} from '~/migrations/versioned-types'

import { deriveTitle } from '~/ai/chat/messages/message-utils'
import type { ChatState } from '~/ai/chat/runtime/chat-state'
import { isSessionBusy } from '~/ai/chat/runtime/runtime-state'
import type { Selection } from '~/ai/chat/runtime/selection'
import {
	getChatSessionPath,
	SessionFileCorruptError,
	SessionsFileBackend,
} from '~/ai/chat/session/session-files'
import i18n from '~/i18n'
import {
	decodeChatSessionFromStorage,
	encodeChatSessionForStorage,
} from '~/ai/chat/session/session-persistence'
import { UnsupportedChatSchemaVersionError } from '~/ai/chat/session/session-schema'
import { invalidateSessionTime, readSessionTimes } from './session-times'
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
	private static readonly noopReset = () => {}
	private readonly persistQueues = new Map<string, Promise<void>>()
	// Only a successful load or save establishes a clean baseline. A later
	// external change can invalidate it even if the two timestamps are equal.
	private readonly saved = new WeakMap<
		ChatSession,
		{ updatedAt: number; stale: boolean }
	>()
	private readonly sessionReads = new Map<string, Promise<ChatSession>>()
	private readonly metadataReads = new Map<
		string,
		Promise<ChatSessionIndexItem>
	>()
	private readonly unavailableMetadata = new Set<string>()
	private sessionTimes = new Map<string, number | undefined>()
	private readonly state: ChatState
	private readonly selection: Selection
	private readonly backend: SessionsFileBackend
	private readonly resetSessionExecution: (
		sessionId: string,
		session: ChatSession,
	) => void

	constructor(
		state: ChatState,
		selection: Selection,
		backend: SessionsFileBackend,
		resetSessionExecution: (
			sessionId: string,
			session: ChatSession,
		) => void = SessionStore.noopReset,
	) {
		this.state = state
		this.selection = selection
		this.backend = backend
		this.resetSessionExecution = resetSessionExecution
	}

	async refreshSessionIds(signal?: AbortSignal) {
		// A save completed during the scan takes precedence over its earlier stat.
		const before = new Map(
			[...this.state.loadedSessions.values()].map((session) => [
				session,
				this.saved.get(session),
			]),
		)
		const listed = await this.backend.listSessionIds(signal)
		throwIfAborted(signal)
		const times = await readSessionTimes(this.backend, listed, signal)
		throwIfAborted(signal)
		let refreshActive: string | undefined
		for (const session of this.state.loadedSessions.values()) {
			const { id } = session
			const saved = this.saved.get(session)
			if (
				!saved ||
				saved !== before.get(session) ||
				this.hasLocalWork(session)
			) {
				times.set(id, session.updatedAt)
				continue
			}
			if (times.has(id) && times.get(id) === undefined) {
				// A transient read failure must not discard a readable conversation.
				times.set(id, session.updatedAt)
				continue
			}
			if (!saved.stale && times.get(id) === saved.updatedAt) continue
			saved.stale = true
			if (id !== this.state.activeSessionId) {
				this.state.loadedSessions.delete(id)
				this.removeHistoryItem(id)
			} else if (times.has(id)) {
				this.removeHistoryItem(id)
				refreshActive = id
			} else {
				times.set(id, session.updatedAt)
			}
		}
		for (const id of this.state.deletedSessionIds) times.delete(id)
		this.sessionTimes = times
		this.sortSessions()
		if (refreshActive) await this.loadHistoryItems([refreshActive], signal)
	}

	private hasLocalWork(session: ChatSession) {
		return (
			this.persistQueues.has(session.id) ||
			this.saved.get(session)?.updatedAt !== session.updatedAt ||
			isSessionBusy(session, this.state.runtimeBySessionId.get(session.id))
		)
	}

	private sortSessions() {
		this.state.sessionIds = [...this.sessionTimes.keys()].sort(
			(a, b) =>
				(this.sessionTimes.get(b) ?? -Infinity) -
					(this.sessionTimes.get(a) ?? -Infinity) || b.localeCompare(a),
		)
	}

	private updateHistoryItems(items: ChatSessionIndexItem[]) {
		const next = new Map(this.state.sessionIndex)
		let reorder = false
		for (const item of items) {
			const { id, updatedAt } = item
			next.set(id, item)
			const previous = this.sessionTimes.get(id)
			if (previous === updatedAt) continue
			this.sessionTimes.set(id, updatedAt)
			// Most writes are further edits to the conversation already at the top.
			if (
				this.state.sessionIds[0] !== id ||
				previous === undefined ||
				updatedAt < previous
			)
				reorder = true
		}
		this.state.sessionIndex = next
		if (reorder) this.sortSessions()
	}

	async loadInitialSession(signal?: AbortSignal) {
		await this.refreshSessionIds(signal)
		return this.loadFirstAvailableSession(signal)
	}

	async loadFirstAvailableSession(signal?: AbortSignal) {
		for (const id of this.state.sessionIds) {
			throwIfAborted(signal)
			try {
				const session = await this.loadSessionByIdUnchecked(id, false)
				this.state.activeSessionId = id
				return session
			} catch (error) {
				if (!(error instanceof SessionUnavailableError)) throw error
			}
		}
	}

	async loadHistoryItems(ids: string[], signal?: AbortSignal) {
		const reads = new Map<string, Promise<ChatSessionIndexItem>>()
		const entries: ChatSessionIndexItem[] = []
		try {
			await runAsyncPool(
				ids,
				async (id) => {
					throwIfAborted(signal)
					if (
						this.state.sessionIndex.has(id) ||
						this.state.deletedSessionIds.has(id) ||
						this.unavailableMetadata.has(id) ||
						this.metadataReads.has(id)
					)
						return
					const read = this.readHistoryItem(id)
					reads.set(id, read)
					this.metadataReads.set(id, read)
					try {
						return await read
					} catch (error) {
						if (isAbortError(error)) throw error
						if (this.metadataReads.get(id) === read)
							this.unavailableMetadata.add(id)
					}
				},
				(item) => {
					if (item) entries.push(item)
				},
				{ concurrency: 4, signal },
			)
			const added = entries.filter(
				({ id }) =>
					this.metadataReads.get(id) === reads.get(id) &&
					this.sessionTimes.has(id) &&
					!this.state.deletedSessionIds.has(id) &&
					!this.state.sessionIndex.has(id),
			)
			if (!added.length) return false
			this.updateHistoryItems(added)
			return true
		} finally {
			for (const [id, read] of reads)
				if (this.metadataReads.get(id) === read) this.metadataReads.delete(id)
		}
	}

	retryUnavailableHistoryItems() {
		this.unavailableMetadata.clear()
	}

	watchSessionFiles(onChange: (metadataChanged: boolean) => void) {
		return this.backend.onExternalChange((id) => {
			if (!this.state.deletedSessionIds.has(id))
				onChange(this.invalidateHistoryItem(id))
		})
	}

	invalidateHistoryItem(id: string) {
		invalidateSessionTime(this.backend, id)
		this.sessionReads.delete(id)
		const loaded = this.state.loadedSessions.get(id)
		if (loaded && !this.state.deletedSessionIds.has(id)) {
			const saved = this.saved.get(loaded)
			if (saved) saved.stale = true
			if (id === this.state.activeSessionId || this.hasLocalWork(loaded))
				return false
			this.state.loadedSessions.delete(id)
		}
		return this.removeHistoryItem(id)
	}

	private removeHistoryItem(id: string) {
		const pending = this.metadataReads.delete(id)
		const unavailable = this.unavailableMetadata.delete(id)
		if (!this.state.sessionIndex.has(id)) {
			if (pending || unavailable)
				this.state.sessionIndex = new Map(this.state.sessionIndex)
			return pending || unavailable
		}
		const next = new Map(this.state.sessionIndex)
		next.delete(id)
		this.state.sessionIndex = next
		return true
	}

	private async readHistoryItem(id: string): Promise<ChatSessionIndexItem> {
		const item = await this.backend.readSessionMetadata(id)
		return { ...item, title: item.title || i18n.t('chatbox.newChat') }
	}

	async loadSessionById(sessionId: string) {
		return this.loadSessionByIdUnchecked(sessionId)
	}

	private async loadSessionByIdUnchecked(
		sessionId: string,
		report = true,
	): Promise<ChatSession> {
		const cached = this.state.loadedSessions.get(sessionId)
		if (cached) {
			if (
				!this.saved.get(cached)?.stale ||
				sessionId === this.state.activeSessionId ||
				this.hasLocalWork(cached)
			)
				return cached
			this.state.loadedSessions.delete(sessionId)
		}
		const pending = this.sessionReads.get(sessionId)
		if (pending) return pending
		const read: Promise<ChatSession> = this.readSession(
			sessionId,
			report,
			() => this.sessionReads.get(sessionId) === read,
		)
		this.sessionReads.set(sessionId, read)
		try {
			return await read
		} finally {
			if (this.sessionReads.get(sessionId) === read)
				this.sessionReads.delete(sessionId)
		}
	}

	private decodeSession(stored: PersistedChatSession) {
		try {
			return this.rehydrateSession(decodeChatSessionFromStorage(stored))
		} catch (error) {
			if (
				isAbortError(error) ||
				error instanceof UnsupportedChatSchemaVersionError
			)
				throw error
			throw new SessionFileCorruptError(getChatSessionPath(stored.id), {
				cause: error,
			})
		}
	}

	private async readSession(
		sessionId: string,
		report: boolean,
		isCurrent: () => boolean,
	): Promise<ChatSession> {
		let session: ChatSession
		let embeddedTitle: string | undefined
		try {
			const file = await this.backend.readSessionSnapshot(sessionId)
			embeddedTitle = file.title
			const rehydrated = this.decodeSession(file.session)
			session = rehydrated.session
			if (rehydrated.changed && isCurrent()) {
				const snapshot = await encodeChatSessionForStorage(session)
				if (isCurrent() && !this.state.deletedSessionIds.has(sessionId)) {
					const result = await this.backend.saveRepair(
						sessionId,
						file,
						snapshot,
					)
					if (result.changedOnDisk && isCurrent())
						this.sessionReads.delete(sessionId)
				}
			}
		} catch (error) {
			if (isAbortError(error)) throw error
			if (report && error instanceof UnsupportedChatSchemaVersionError) {
				new Notice(
					i18n.t('chatbox.errors.unsupportedSessionSchemaVersion', {
						path: sessionId,
					}),
					10000,
				)
			} else if (report && error instanceof SessionFileCorruptError) {
				new Notice(
					i18n.t('chatbox.errors.corruptSessionFile', {
						path: error.filePath,
					}),
					10000,
				)
			}
			throw new SessionUnavailableError(sessionId, { cause: error })
		}
		if (this.state.deletedSessionIds.has(sessionId))
			throw new SessionUnavailableError(sessionId)
		if (!isCurrent()) return this.loadSessionByIdUnchecked(sessionId, report)
		this.resetSessionExecution(sessionId, session)
		this.state.loadedSessions.set(sessionId, session)
		this.saved.set(session, { updatedAt: session.updatedAt, stale: false })

		// Deriving a display title does not justify rewriting a whole snapshot.
		// The next edit will persist it through getIndexedTitle.
		const existing = this.state.sessionIndex.get(sessionId)
		const freshTitle =
			embeddedTitle && embeddedTitle !== i18n.t('chatbox.newChat')
				? embeddedTitle
				: existing?.title && existing.title !== i18n.t('chatbox.newChat')
					? existing.title
					: deriveTitle(session)
		this.upsertSessionIndexItem(session, freshTitle)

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
		if (
			this.state.sessionIndex.get(sessionId)?.updatedAt !== session.updatedAt ||
			this.sessionTimes.get(sessionId) !== session.updatedAt
		)
			this.upsertSessionIndexItem(session)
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
				this.saved.set(session, { updatedAt: snapshot.updatedAt, stale: false })
			})
		this.persistQueues.set(sessionId, write)
		try {
			await write
		} catch (error) {
			this.saved.delete(session)
			if (!isAbortError(error))
				logger.error('Failed to persist chat session', error)
			throw error
		} finally {
			if (this.persistQueues.get(sessionId) === write)
				this.persistQueues.delete(sessionId)
		}
	}

	async deleteSession(sessionId: string) {
		this.state.deletedSessionIds.add(sessionId)
		await this.persistQueues.get(sessionId)?.catch(() => undefined)
		await this.backend.deleteSessionFile(sessionId)
		this.sessionTimes.delete(sessionId)
		this.state.sessionIds = this.state.sessionIds.filter(
			(id) => id !== sessionId,
		)
		this.invalidateHistoryItem(sessionId)
	}

	private getIndexedTitle(session: ChatSession): string | undefined {
		const title = this.state.sessionIndex.get(session.id)?.title
		if (title && title !== i18n.t('chatbox.newChat')) {
			return title
		}
		return undefined
	}

	rehydrateSession(session: ChatSession) {
		const { session: rehydrated, changed: opsRewritten } =
			this.normalizeSession(session)
		const selectionChanged = this.selection.sanitizeSessionSelection(rehydrated)
		let changed = selectionChanged || opsRewritten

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
				...agent,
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
				...session,
				model: session.model ? { ...session.model } : undefined,
				disabledMcpServers: Array.isArray(session.disabledMcpServers)
					? session.disabledMcpServers.filter(
							(name): name is string => typeof name === 'string',
						)
					: undefined,
				subagents: { ...session.subagents, master },
			},
			changed,
		}
	}

	upsertSessionIndexItem(session: ChatSession, title?: string) {
		if (this.state.deletedSessionIds.has(session.id)) {
			return
		}
		const existingTitle = this.state.sessionIndex.get(session.id)?.title
		this.updateHistoryItems([
			{
				id: session.id,
				title: title ?? existingTitle ?? i18n.t('chatbox.newChat'),
				createdAt: session.createdAt,
				updatedAt: session.updatedAt,
				appId: session.appId,
			},
		])
	}
}
