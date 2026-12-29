import { CHAT_META_VERSION } from '~/migrations/versioned-types/chat-meta'
import {
	CHAT_SESSION_VERSION,
	type PersistedAgent,
	type PersistedChatSession,
} from '~/migrations/versioned-types/chat-session'

export function getMessageTimestamp(
	message: PersistedAgent['timeline'][number],
) {
	const createdAt = message?.metadata?.createdAt
	return typeof createdAt === 'number' && Number.isFinite(createdAt)
		? createdAt
		: undefined
}

function lastMessageTimestamp(timeline: PersistedAgent['timeline']) {
	if (!Array.isArray(timeline)) return
	for (let i = timeline.length - 1; i >= 0; i--) {
		const time = getMessageTimestamp(timeline[i])
		if (time !== undefined) return time
	}
}

/** Repair only missing session times. The result still needs full validation. */
export function repairSessionTimestamps(
	value: unknown,
	fallbackUpdatedAt?: number,
): unknown {
	if (!value || typeof value !== 'object') return value
	const session = value as Partial<PersistedChatSession>
	const master = session.subagents?.master
	if (
		session.schemaVersion !== CHAT_SESSION_VERSION ||
		!master ||
		typeof master !== 'object' ||
		(session.createdAt != null &&
			session.updatedAt != null &&
			master.createdAt != null)
	)
		return value
	const updatedAt =
		session.updatedAt ??
		lastMessageTimestamp(master.timeline) ??
		session.createdAt ??
		master.createdAt ??
		fallbackUpdatedAt
	// A sync merge must not use the device clock to decide which edit wins.
	if (updatedAt === undefined) return value
	const createdAt = session.createdAt ?? master.createdAt ?? updatedAt
	const repaired = { ...value, createdAt, updatedAt }
	if (master.createdAt != null) return repaired
	return {
		...repaired,
		subagents: { ...session.subagents, master: { ...master, createdAt } },
	}
}

export class UnsupportedChatSchemaVersionError extends Error {
	constructor(
		public readonly schemaVersion: number,
		kind: 'session' | 'meta' = 'session',
	) {
		super(`Unsupported chat ${kind} schemaVersion: ${schemaVersion}`)
		this.name = 'UnsupportedChatSchemaVersionError'
	}
}

function readFutureSchemaVersion(
	value: unknown,
	maxSupported: number,
): number | undefined {
	if (!value || typeof value !== 'object') return undefined
	const version = (value as { schemaVersion?: unknown }).schemaVersion
	if (
		typeof version === 'number' &&
		Number.isFinite(version) &&
		version > maxSupported
	) {
		return version
	}
	return undefined
}

/**
 * Returns the unsupported future schema version when a chat session (or its
 * persisted `{ session }` file envelope) targets a newer plugin schema.
 */
export function getUnsupportedChatSessionSchemaVersion(
	value: unknown,
): number | undefined {
	const direct = readFutureSchemaVersion(value, CHAT_SESSION_VERSION)
	if (direct !== undefined) return direct
	if (value && typeof value === 'object' && 'session' in value) {
		return readFutureSchemaVersion(
			(value as { session?: unknown }).session,
			CHAT_SESSION_VERSION,
		)
	}
	return undefined
}

export function getUnsupportedChatMetaSchemaVersion(
	value: unknown,
): number | undefined {
	return readFutureSchemaVersion(value, CHAT_META_VERSION)
}
