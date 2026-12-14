import type {
	DynamicToolUIPart,
	FilePart,
	ModelMessage,
	UserModelMessage,
} from 'ai'
import { runMigration } from '../linear'
import type {
	AppUIMessage,
	ChatAgentState,
	LegacyChatMessageRecord,
	ReversibleToolOp,
} from '~/ai/chat/types'
import type {
	ChatFragment,
	ChatSession,
	LegacyChatSession,
} from '~/ai/chat/domain'
import {
	createEmptyMasterAgent,
	getMessageText,
	modelMessageToUIMessage,
	selectContextTimeline,
} from '~/ai/chat/messages/ui-message'
import { toImageFilePart } from '~/ai/chat/messages/message-utils'
import { normalizeReversibleToolOpRecord } from '~/ai/chat/messages/reversible-op-utils'
import createId from '~/utils/create-id'

import {
	getUnsupportedChatSessionSchemaVersion,
	UnsupportedChatSchemaVersionError,
} from '~/ai/chat/session/session-schema'

export function normalizeLegacySession(
	session: LegacyChatSession,
): LegacyChatSession {
	const fragments =
		Array.isArray(session.fragments) && session.fragments.length > 0
			? session.fragments.map(normalizeLegacyFragment)
			: [
					{
						id: createId('fragment'),
						createdAt: Date.now(),
						updatedAt: Date.now(),
						messages: [],
					},
				]
	return {
		id: session.id,
		createdAt: session.createdAt,
		updatedAt: session.updatedAt || session.createdAt,
		model: session.model ? { ...session.model } : undefined,
		systemPrompt: session.systemPrompt,
		fragments,
		activeFragmentId: session.activeFragmentId,
	}
}

function normalizeLegacyFragment(fragment: ChatFragment): ChatFragment {
	const { id, createdAt, updatedAt, summary, readVaultPaths, messages } =
		fragment
	return {
		id,
		createdAt,
		updatedAt: updatedAt || createdAt,
		summary,
		readVaultPaths: Array.isArray(readVaultPaths)
			? readVaultPaths.filter(
					(path) => typeof path === 'string' && path.length > 0,
				)
			: undefined,
		messages: Array.isArray(messages)
			? messages.map(normalizeLegacyRecord)
			: [],
	}
}

function normalizeLegacyRecord(
	record: LegacyChatMessageRecord,
): LegacyChatMessageRecord {
	const { meta, reversibleOps } = record
	return {
		...record,
		reversibleOps: Array.isArray(reversibleOps)
			? reversibleOps.map(normalizeLegacyOperation).filter((op) => op !== null)
			: undefined,
		message: migrateStoredMessage(record.message),
		meta: meta
			? { ...meta, usage: meta.usage ? { ...meta.usage } : undefined }
			: undefined,
	}
}

function normalizeLegacyOperation(
	op: ReversibleToolOp,
): ReversibleToolOp | null {
	if (!op || typeof op.vaultPath !== 'string') return null
	const kind = op.before?.kind
	switch (op.operation) {
		case 'create':
		case 'delete':
			if (kind !== 'file' && kind !== 'dir') return null
			break
		case 'update':
			if (kind !== 'file') return null
			break
		default:
			return null
	}
	return normalizeReversibleToolOpRecord(op)
}

function isV2Session(value: unknown): value is ChatSession {
	return (
		!!value &&
		typeof value === 'object' &&
		(value as { schemaVersion?: unknown }).schemaVersion === 2 &&
		!!(value as { subagents?: { master?: unknown } }).subagents?.master
	)
}

function appendLegacyRecord(
	agent: ChatAgentState,
	record: LegacyChatMessageRecord,
) {
	if (record.message.role === 'tool') {
		mergeLegacyToolRecord(agent.timeline, record, agent.operations)
		return
	}
	const message = modelMessageToUIMessage(record.message, {
		id: record.id,
		createdAt: record.createdAt,
		meta: record.meta,
		isError: record.isError,
		workspaceContextDelta: record.workspaceContextDelta,
		userContext: record.userContext,
		todos: record.todos,
	})
	agent.timeline.push(message)
	if (record.reversibleOps?.length) {
		agent.operations[message.id] = record.reversibleOps
	}
}

function appendFragment(
	agent: ChatAgentState,
	fragment: ChatFragment,
	fragmentIndex: number,
) {
	let records = Array.isArray(fragment.messages) ? fragment.messages : []
	if (fragmentIndex > 0) {
		const mode = fragment.summary ? 'summary' : 'reset'
		agent.timeline.push({
			id: `checkpoint-${fragment.id}`,
			role: 'user',
			metadata: {
				createdAt: fragment.createdAt,
			},
			parts: [
				{
					type: 'data-context-checkpoint',
					data: {
						mode,
						...(fragment.summary ? { summary: fragment.summary } : {}),
					},
				},
			],
		})

		// V1 compression stored the same summary both on the fragment and as its
		// first synthetic user message. The checkpoint replaces that duplicate.
		if (fragment.summary && records[0]?.message.role === 'user') {
			const first = modelMessageToUIMessage(records[0].message, {
				id: records[0].id,
				createdAt: records[0].createdAt,
			})
			if (getMessageText(first).trim() === fragment.summary.trim()) {
				records = records.slice(1)
			}
		}
	}

	for (const record of records) appendLegacyRecord(agent, record)
	if (fragment.readVaultPaths?.length) {
		agent.readVaultPaths = Array.from(
			new Set([...(agent.readVaultPaths ?? []), ...fragment.readVaultPaths]),
		)
	}
}

function migrateLegacySession(session: LegacyChatSession): ChatSession {
	const master = createEmptyMasterAgent(session.createdAt)
	for (const [index, fragment] of (session.fragments ?? []).entries()) {
		appendFragment(master, fragment, index)
	}
	// Legacy tasks are intentionally not migrated. Their persisted records cannot
	// resume in the agent runtime and retaining them would only preserve inert
	// implementation history in every subsequently saved V2 session.
	return {
		schemaVersion: 2,
		id: session.id,
		createdAt: session.createdAt,
		updatedAt: session.updatedAt || session.createdAt,
		model: session.model ? { ...session.model } : undefined,
		systemPrompt: session.systemPrompt,
		subagents: { master },
	}
}

/**
 * Early V2 checkpoints counted user turns. Resolve that relative count once,
 * while loading the complete history, into the same message identities used by
 * snapshot checkpoints. Process oldest first so nested checkpoints see the
 * context established by their already migrated predecessors.
 */
function migrateAgentCheckpoints(agent: ChatAgentState): {
	agent: ChatAgentState
	changed: boolean
} {
	let changed = false
	const timeline: AppUIMessage[] = []
	for (const message of agent.timeline ?? []) {
		const parts = message.parts.map((part) => {
			if (part.type !== 'data-context-checkpoint') return part
			if (!part.data || typeof part.data !== 'object') {
				throw new Error('Invalid checkpoint data')
			}
			if (!('preservedTurnCount' in part.data)) return part
			const { preservedTurnCount, ...data } = part.data
			changed = true
			// Reset and snapshot checkpoints already have unambiguous semantics.
			if (
				data.mode === 'reset' ||
				data.summarizedThroughMessageId ||
				data.retainedMessageIds ||
				preservedTurnCount === undefined
			) {
				return { ...part, data }
			}
			if (
				typeof preservedTurnCount !== 'number' ||
				!Number.isSafeInteger(preservedTurnCount) ||
				preservedTurnCount < 0
			) {
				throw new Error('Invalid legacy checkpoint turn count')
			}
			const priorContext = selectContextTimeline(timeline)
			// Preserve the historical reader's zero-count behavior as well: it
			// walked all available turns rather than stopping before the scan.
			let remaining = preservedTurnCount
			let start = priorContext.length
			for (let index = priorContext.length - 1; index >= 0; index--) {
				const previous = priorContext[index]
				if (
					previous.role !== 'user' ||
					previous.parts.some(
						(value) => value.type === 'data-context-checkpoint',
					)
				)
					continue
				start = index
				remaining--
				if (remaining === 0) break
			}
			return {
				...part,
				data: {
					...data,
					retainedMessageIds: priorContext
						.slice(start)
						.map((value) => value.id),
				},
			}
		})
		timeline.push(
			parts.some((part, index) => part !== message.parts[index])
				? { ...message, parts }
				: message,
		)
	}
	const subagents: ChatAgentState['subagents'] = {}
	for (const id of Object.keys(agent.subagents ?? {})) {
		const migrated = migrateAgentCheckpoints(agent.subagents[id])
		changed = migrated.changed || changed
		subagents[id] = migrated.agent
	}
	return { agent: changed ? { ...agent, timeline, subagents } : agent, changed }
}

type SessionMigrationState =
	| { version: 1; session: LegacyChatSession }
	| { version: 2; session: ChatSession; changed: boolean }
	| { version: 3; session: ChatSession; changed: boolean }

export function migrateChatSession(value: unknown): {
	session: ChatSession
	changed: boolean
} {
	const futureVersion = getUnsupportedChatSessionSchemaVersion(value)
	if (futureVersion !== undefined) {
		throw new UnsupportedChatSchemaVersionError(futureVersion, 'session')
	}
	const current = isV2Session(value)
	if (
		!current &&
		(!value ||
			typeof value !== 'object' ||
			('schemaVersion' in value && value.schemaVersion !== undefined))
	) {
		throw new Error('Malformed versioned chat session')
	}
	const start: SessionMigrationState = current
		? { version: 2, session: value, changed: false }
		: { version: 1, session: value as LegacyChatSession }
	// Both checkpoint encodings belong to the public session schema v2.
	const { session, changed } = runMigration<SessionMigrationState, 3>(
		start,
		3,
		{
			1: ({ session }) => ({
				version: 2,
				session: migrateLegacySession(normalizeLegacySession(session)),
				changed: true,
			}),
			2: ({ session, changed }) => {
				const checkpoints = migrateAgentCheckpoints(session.subagents.master)
				return {
					version: 3,
					session: checkpoints.changed
						? {
								...session,
								subagents: { ...session.subagents, master: checkpoints.agent },
							}
						: session,
					changed: changed || checkpoints.changed,
				}
			},
		},
	)
	return { session, changed }
}

function migrateStoredMessage(message: ModelMessage): ModelMessage {
	const current = needsV0Migration(message)
		? migrateMessageFromV0(message)
		: message
	return migrateDeprecatedImageParts(current)
}

function migrateMessageFromV0(msg: unknown): ModelMessage {
	if (!msg || typeof msg !== 'object') {
		return msg as ModelMessage
	}
	const m = msg as Record<string, unknown>
	const role = m.role as string

	if (role === 'assistant') {
		const oldContent = Array.isArray(m.content) ? m.content : []
		const oldToolCalls = Array.isArray(m.tool_calls) ? m.tool_calls : []
		const contentParts: unknown[] = oldContent.map((part: unknown) => {
			const p = part as Record<string, unknown>
			if (p.type === 'image_url' && p.image_url) {
				const iu = p.image_url as Record<string, unknown>
				return toImageFilePart(iu.url as FilePart['data'])
			}
			if (p.type === 'unknown') {
				return { type: 'text', text: JSON.stringify(p.value) }
			}
			return { type: 'text', text: p.text ?? '' }
		})
		const toolCallParts = oldToolCalls.map((tc: unknown) => {
			const t = tc as Record<string, unknown>
			const fn = (t.function ?? {}) as Record<string, unknown>
			let input: unknown = {}
			try {
				input = JSON.parse((fn.arguments as string) || '{}')
			} catch (_e) {
				// keep default empty object
			}
			return {
				type: 'tool-call',
				toolCallId: t.id,
				toolName: fn.name,
				input,
			}
		})
		return {
			role: 'assistant',
			content: [...contentParts, ...toolCallParts],
		} as ModelMessage
	}

	if (role === 'tool') {
		const oldContent = Array.isArray(m.content) ? m.content : []
		const textValue = oldContent
			.filter((p: unknown) => (p as Record<string, unknown>).type === 'text')
			.map((p: unknown) => (p as Record<string, string>).text)
			.join('\n')
		return {
			role: 'tool',
			content: [
				{
					type: 'tool-result',
					toolCallId: m.tool_call_id as string,
					toolName: m.name as string,
					output: { type: 'text', value: textValue },
				},
			],
		}
	}

	if (role === 'user') {
		const oldContent = Array.isArray(m.content) ? m.content : []
		const parts = oldContent.map((part: unknown) => {
			const p = part as Record<string, unknown>
			if (p.type === 'image_url' && p.image_url) {
				const iu = p.image_url as Record<string, unknown>
				return toImageFilePart(iu.url as FilePart['data'])
			}
			if (p.type === 'unknown') {
				return { type: 'text', text: JSON.stringify(p.value) }
			}
			return { type: 'text', text: p.text ?? '' }
		})
		return { role: 'user', content: parts } as ModelMessage
	}

	return msg as ModelMessage
}

function needsV0Migration(msg: unknown): boolean {
	if (!msg || typeof msg !== 'object') return false
	const m = msg as Record<string, unknown>
	return (
		(m.role === 'assistant' && 'tool_calls' in m) ||
		(m.role === 'tool' && 'tool_call_id' in m)
	)
}

function migrateImagePartsToFiles(
	content: UserModelMessage['content'],
): UserModelMessage['content'] {
	if (typeof content === 'string') return content
	let changed = false
	const next = content.map((part) => {
		if (part.type === 'image') {
			changed = true
			return toImageFilePart(part.image, {
				mediaType: part.mediaType ?? '',
				providerOptions: part.providerOptions,
			})
		}
		return part
	})
	return changed ? next : content
}

function migrateDeprecatedImageParts(msg: ModelMessage): ModelMessage {
	if (msg.role !== 'user') return msg
	const migrated = migrateImagePartsToFiles(msg.content)
	if (migrated === msg.content) return msg
	return { ...msg, content: migrated }
}

function toolOutputValue(output: unknown): unknown {
	if (!output || typeof output !== 'object') return output
	const value = output as Record<string, unknown>
	if (
		(value.type === 'text' || value.type === 'error-text') &&
		typeof value.value === 'string'
	) {
		return value.value
	}
	if (value.type === 'json' || value.type === 'error-json') return value.value
	return output
}

function legacyToolPart(
	result: Record<string, unknown>,
	toolCallId: string,
	previous: DynamicToolUIPart | undefined,
	isError: boolean,
): DynamicToolUIPart {
	const output = toolOutputValue(result.output)
	const common = {
		type: 'dynamic-tool' as const,
		toolName:
			typeof result.toolName === 'string'
				? result.toolName
				: (previous?.toolName ?? 'unknown-tool'),
		toolCallId,
		input: previous && 'input' in previous ? previous.input : undefined,
	}
	return isError
		? {
				...common,
				state: 'output-error',
				errorText:
					typeof output === 'string'
						? output
						: (JSON.stringify(output) ?? String(output)),
			}
		: { ...common, state: 'output-available', output }
}

function mergeLegacyToolRecord(
	timeline: AppUIMessage[],
	record: LegacyChatMessageRecord,
	operations: Record<string, ReversibleToolOp[]>,
) {
	const rawParts = Array.isArray(record.message.content)
		? record.message.content
		: []
	const targets: AppUIMessage[] = []
	const orphanParts: DynamicToolUIPart[] = []
	for (const rawPart of rawParts) {
		if (!rawPart || typeof rawPart !== 'object') continue
		const result = rawPart as Record<string, unknown>
		if (
			result.type !== 'tool-result' ||
			typeof result.toolCallId !== 'string'
		) {
			continue
		}
		let target: AppUIMessage | undefined
		for (let index = timeline.length - 1; index >= 0; index -= 1) {
			const message = timeline[index]
			const partIndex = message.parts.findIndex(
				(part) =>
					part.type === 'dynamic-tool' && part.toolCallId === result.toolCallId,
			)
			if (partIndex < 0) continue
			const previous = message.parts[partIndex]
			if (previous.type !== 'dynamic-tool') continue
			message.parts[partIndex] = legacyToolPart(
				result,
				result.toolCallId,
				previous,
				Boolean(record.isError),
			)
			target = message
			break
		}
		if (target) {
			if (!targets.includes(target)) targets.push(target)
		} else {
			orphanParts.push(
				legacyToolPart(
					result,
					result.toolCallId,
					undefined,
					Boolean(record.isError),
				),
			)
		}
	}

	if (orphanParts.length) {
		const orphanMessage: AppUIMessage = {
			id: record.id,
			role: 'assistant',
			metadata: {
				createdAt: record.createdAt,
				...(record.isError ? { status: 'error' as const } : {}),
			},
			parts: orphanParts,
		}
		timeline.push(orphanMessage)
		targets.push(orphanMessage)
	}

	const metadataTarget = targets[targets.length - 1]
	if (metadataTarget) {
		if (record.todos?.length) {
			metadataTarget.parts.push({
				type: 'data-todos',
				data: { items: record.todos.map((todo) => ({ ...todo })) },
			})
		}
		if (record.reversibleOps?.length) {
			operations[metadataTarget.id] = [
				...(operations[metadataTarget.id] ?? []),
				...record.reversibleOps,
			]
		}
	}
}
