import {
	isPersistedChatSession,
	isSessionFilePayload,
} from '~/migrations/versioned-types/chat-session'
import { normalizePath, type App } from 'obsidian'
import { sha256 } from 'ohash'
import { dirname } from 'path-browserify'
import { isAbortError } from '~/utils/abort'
import { runAsyncPool } from '~/utils/async-pool'
import logger from '~/utils/logger'
import { mkdirsVault } from '~/utils/mkdirs-vault'
import {
	UnsupportedChatSchemaVersionError,
	getUnsupportedChatSessionSchemaVersion,
	repairSessionTimestamps,
} from '~/ai/chat/session/session-schema'
import type { ChatSessionFilePayload } from '~/migrations/versioned-types'
import { invalidateSessionTime, rememberSessionWrite } from './session-times'
import {
	emitLocalPathChanged,
	onLocalPathChanged,
	readLocalText,
	removeLocalPath,
	writeLocalTextAtomic,
} from '~/utils/local-vault-io'

export const CHAT_ROOT_DIR = '.agents/nutstore-sync'
export const CHAT_SESSIONS_DIR = `${CHAT_ROOT_DIR}/sessions/v2`

export function getChatSessionPath(id: string) {
	return sessionPath(id, `${CHAT_SESSIONS_DIR}/${sha256(id)[0]}`)
}

export function getChatSessionId(path: string) {
	const prefix = `${CHAT_SESSIONS_DIR}/`
	if (!path.startsWith(prefix)) return
	const [bucket, name, ...extra] = path.slice(prefix.length).split('/')
	const id = name && sessionIdFromFilename(name)
	if (id && !extra.length && sha256(id)[0] === bucket) return id
}

export class SessionFileCorruptError extends Error {
	constructor(
		public readonly filePath: string,
		options?: { cause: unknown },
	) {
		super(`Corrupted chat session file: ${filePath}`, options)
		this.name = 'SessionFileCorruptError'
	}
}

function validSessionId(id: string) {
	return id !== '' && id !== '.' && id !== '..' && !/[/\\]/.test(id)
}

function sessionIdFromFilename(name: string) {
	if (!name.endsWith('.json')) return
	const id = name.slice(0, -5)
	if (validSessionId(id)) return id
}

function sessionPath(id: string, directory: string) {
	if (!validSessionId(id)) throw new Error('Invalid session identity')
	return normalizePath(`${directory}/${id}.json`)
}

function parseChatFile(content: string) {
	let parsed: unknown
	try {
		parsed = JSON.parse(content)
	} catch {
		return undefined
	}
	const futureVersion = getUnsupportedChatSessionSchemaVersion(parsed)
	if (futureVersion !== undefined)
		throw new UnsupportedChatSchemaVersionError(futureVersion, 'session')
	if (
		!parsed ||
		typeof parsed !== 'object' ||
		!('session' in parsed) ||
		!parsed.session ||
		typeof parsed.session !== 'object'
	)
		return
	return {
		content,
		record: parsed,
		session: parsed.session,
		title:
			'title' in parsed && typeof parsed.title === 'string'
				? parsed.title
				: undefined,
	}
}

type SessionEnvelope = NonNullable<ReturnType<typeof parseChatFile>>

export class SessionsFileBackend {
	private readonly source = Symbol()

	constructor(
		readonly app: Pick<App, 'vault' | 'fileManager' | 'secretStorage'>,
		private readonly flatDirectory?: string,
	) {}

	onExternalChange(listener: (id: string) => void) {
		return onLocalPathChanged((path, source) => {
			if (source === this.source) return
			const id = getChatSessionId(path)
			if (id) listener(id)
		})
	}

	private pathFor(id: string) {
		return this.flatDirectory
			? sessionPath(id, this.flatDirectory)
			: getChatSessionPath(id)
	}

	private get vault() {
		return this.app.vault
	}

	private get adapter() {
		return this.vault.adapter
	}

	async statSessionFile(id: string) {
		try {
			const stat = await this.adapter.stat(this.pathFor(id))
			if (stat?.type === 'file') return { mtime: stat.mtime, size: stat.size }
		} catch (error) {
			if (isAbortError(error)) throw error
			// Stat is optional. The session remains readable without a cache entry.
		}
	}

	private async prepareWrite(filePath: string, id: string) {
		let existing: string
		try {
			existing = await readLocalText(this.vault, filePath)
		} catch (error) {
			if (await this.adapter.exists(filePath)) throw error
			await mkdirsVault(this.vault, dirname(filePath))
			return
		}
		const file = parseChatFile(existing)
		if (file && 'id' in file.session && file.session.id === id)
			return file.record
	}

	async writeSessionFile(id: string, payload: ChatSessionFilePayload) {
		if (payload.session.id !== id) throw new Error('Session ID mismatch')
		const filePath = this.pathFor(id)
		const existing = await this.prepareWrite(filePath, id)
		const record = { ...existing, ...payload, title: payload.title }
		await writeLocalTextAtomic(
			this.vault,
			filePath,
			`${JSON.stringify(record)}\n`,
			this.source,
		)
		if (!this.flatDirectory) await rememberSessionWrite(this, payload.session)
	}

	async hasSessionFile(id: string) {
		return this.adapter.exists(this.pathFor(id))
	}

	async readSessionFile(
		id: string,
		options?: { repair?: boolean },
	): Promise<ChatSessionFilePayload> {
		const { session, title } = await this.readSessionSnapshot(id, options)
		return { session, title }
	}

	async readSessionSnapshot(id: string, { repair = true } = {}) {
		const payload = repair
			? await this.readCurrentSession(id)
			: await this.readSessionEnvelope(id)
		if (!isPersistedChatSession(payload.session) || payload.session.id !== id)
			throw new SessionFileCorruptError(this.pathFor(id))
		return { ...payload, session: payload.session }
	}

	async readSessionMetadata(id: string) {
		const { title, session } = await this.readCurrentSession(id)
		if (
			!('id' in session) ||
			session.id !== id ||
			!('createdAt' in session) ||
			typeof session.createdAt !== 'number' ||
			!Number.isFinite(session.createdAt) ||
			!('updatedAt' in session) ||
			typeof session.updatedAt !== 'number' ||
			!Number.isFinite(session.updatedAt)
		)
			throw new SessionFileCorruptError(this.pathFor(id))
		return {
			id,
			title,
			createdAt: session.createdAt,
			updatedAt: session.updatedAt,
			appId:
				'appId' in session && typeof session.appId === 'string'
					? session.appId
					: undefined,
		}
	}

	private async readCurrentSession(id: string) {
		const envelope = await this.readSessionEnvelope(id)
		if (this.flatDirectory) return envelope
		const session = repairSessionTimestamps(envelope.session, Date.now())
		if (session === envelope.session) return envelope

		const repaired = await this.saveRepair(id, envelope, session)
		return repaired.file
	}

	// A repair is valid only for the exact file that was read. Preserve the
	// envelope, including its original title and any unrecognized fields.
	async saveRepair(id: string, envelope: SessionEnvelope, session: unknown) {
		const payload = { ...envelope.record, session }
		const path = this.pathFor(id)
		if (!isSessionFilePayload(payload) || payload.session.id !== id)
			throw new SessionFileCorruptError(path)
		let content: string
		try {
			content = await this.adapter.process(path, (current) => {
				if (current !== envelope.content)
					throw new Error('Chat session changed during repair')
				return `${JSON.stringify(payload)}\n`
			})
		} catch (error) {
			if (isAbortError(error)) throw error
			// Only use the in-memory repair if the file still exists and matches.
			// A sync edit or deletion takes precedence over a failed repair.
			invalidateSessionTime(this, id)
			const latest = await this.readSessionEnvelope(id)
			if (latest.content !== envelope.content)
				return { changedOnDisk: true, file: latest } as const
			logger.warn(`Could not save repaired chat session ${id}`, error)
			content = envelope.content
		}
		if (content !== envelope.content) {
			emitLocalPathChanged(path, this.source)
			await rememberSessionWrite(this, payload.session)
		}
		return {
			changedOnDisk: false,
			file: {
				content,
				record: payload,
				session: payload.session,
				title: payload.title,
			},
		} as const
	}

	async readSessionText(id: string) {
		const filePath = this.pathFor(id)
		try {
			return await readLocalText(this.vault, filePath)
		} catch {
			const exists = await this.adapter.exists(filePath)
			if (!exists) {
				throw new Error(`Session file not found: ${filePath}`)
			}
			throw new SessionFileCorruptError(filePath)
		}
	}

	// The migration reader also accepts fragment sessions without schemaVersion.
	async readSessionEnvelope(id: string) {
		const file = parseChatFile(await this.readSessionText(id))
		if (!file) throw new SessionFileCorruptError(this.pathFor(id))
		return file
	}

	async deleteSessionFile(id: string) {
		await removeLocalPath(this.app, this.pathFor(id))
		if (!this.flatDirectory) invalidateSessionTime(this, id)
	}

	async listSessionIds(signal?: AbortSignal): Promise<string[]> {
		const root = this.flatDirectory ?? CHAT_SESSIONS_DIR
		let listing: Awaited<ReturnType<App['vault']['adapter']['list']>>
		try {
			listing = await this.adapter.list(root)
		} catch (error) {
			if (await this.adapter.exists(root)) throw error
			return []
		}
		if (this.flatDirectory)
			return listing.files.flatMap((path) => {
				const id = sessionIdFromFilename(path.slice(root.length + 1))
				return id ? [id] : []
			})
		const buckets = listing.folders.filter((path) =>
			/^[0-9a-f]$/.test(path.slice(root.length + 1)),
		)
		const ids: string[] = []
		await runAsyncPool(
			buckets,
			(path) => this.adapter.list(path),
			({ files: entries }) => {
				for (const path of entries) {
					const id = getChatSessionId(path)
					if (id) ids.push(id)
				}
			},
			{ concurrency: 4, signal },
		)
		return ids
	}
}
