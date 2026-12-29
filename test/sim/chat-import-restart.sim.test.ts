import { encodeChatSessionForStorage } from '~/ai/chat/session/session-persistence'
import { ChatState } from '~/ai/chat/runtime/chat-state'
import { RuntimeStates } from '~/ai/chat/runtime/runtime-state'
import { enqueueUserSubmission } from '~/ai/chat/runtime/master-turn-scheduler'
import { Selection } from '~/ai/chat/runtime/selection'
import { DEFAULT_SETTINGS } from '~/settings'
import { SessionStore } from '~/ai/chat/session/session-store'
import { createEmptyMasterAgent } from '~/ai/chat/messages/ui-message'
import { MemoryVault } from '@test/harness/memory-vault'
import { expect, it } from 'vitest'
import {
	SessionsFileBackend,
	getChatSessionPath,
} from '~/ai/chat/session/session-files'
import { migrateChatSessions } from '~/migrations/lsm/chat/migration'
import {
	getLocalObjectStorageDir,
	readLocalBinary,
	writeLocalBinary,
} from '~/utils/local-vault-io'
import { statMatchingLocalFile } from '~/utils/stat-vault-item'
import {
	createIndexedDbStorage,
	PLUGIN_CACHE_DB_NAME,
} from '~/migrations/lsm/shared/indexed-db'

it('retains the IDB source until the existing vault file is readable and matches the session ID', async () => {
	const mem = new MemoryVault({ name: 'chat-import-restart' })
	const source = createIndexedDbStorage(PLUGIN_CACHE_DB_NAME, 'chat_sessions')
	const backend = new SessionsFileBackend(mem.app)
	const id = 'restart'
	const session = {
		id,
		createdAt: 1,
		updatedAt: 2,
		activeFragmentId: 'part',
		fragments: [{ id: 'part', createdAt: 1, updatedAt: 2, messages: [] }],
	}
	await source.set(id, session)
	const path = getChatSessionPath(id)
	try {
		mem.seedFile(path, '{')
		await expect(migrateChatSessions(mem.app)).resolves.toBeUndefined()
		expect(await source.get(id)).toEqual(session)

		mem.seedFile(path, JSON.stringify({ session: { ...session, id: 'other' } }))
		await expect(migrateChatSessions(mem.app)).resolves.toBeUndefined()
		expect(await source.get(id)).toEqual(session)

		mem.removeDirect(path)
		await backend.writeSessionFile(id, {
			session: await encodeChatSessionForStorage({
				schemaVersion: 2,
				id,
				createdAt: 1,
				updatedAt: 3,
				subagents: { master: createEmptyMasterAgent(1) },
			}),
		})
		await expect(migrateChatSessions(mem.app)).resolves.toBeUndefined()
		expect(await source.get(id)).toEqual(session)
		expect((await backend.readSessionFile(id)).session.updatedAt).toBe(3)

		await backend.deleteSessionFile(id)
		await migrateChatSessions(mem.app)
		expect((await backend.readSessionFile(id)).session.id).toBe(id)
		expect(await source.get(id)).toBeNull()
	} finally {
		await source.unset(id)
	}
})

it('preserves newer metadata and damaged or newer sessions while upgrading readable files', async () => {
	const mem = new MemoryVault({ name: 'mixed-versions' })
	const backend = new SessionsFileBackend(mem.app)
	const future = JSON.stringify({
		session: { schemaVersion: 99, id: 'future' },
	})
	const meta = JSON.stringify({
		schemaVersion: 99,
		orderedSessionIds: ['future'],
	})
	mem.seedFile(metaPath, meta)
	mem.seedFile('.agents/nutstore-sync/sessions/future.json', future)
	mem.seedFile('.agents/nutstore-sync/sessions/broken.json', '{')
	mem.seedFile(
		'.agents/nutstore-sync/sessions/readable.json',
		JSON.stringify({
			session: {
				id: 'readable',
				createdAt: 1,
				updatedAt: 2,
				activeFragmentId: 'part',
				fragments: [{ id: 'part', createdAt: 1, updatedAt: 2, messages: [] }],
			},
		}),
	)
	await migrateChatSessions(mem.app)
	expect((await backend.readSessionFile('readable')).session.id).toBe(
		'readable',
	)
	expect(mem.readTextDirect(metaPath)).toBe(meta)
	expect(mem.readTextDirect('.agents/nutstore-sync/sessions/future.json')).toBe(
		future,
	)
	expect(mem.readTextDirect('.agents/nutstore-sync/sessions/broken.json')).toBe(
		'{',
	)
})

const root = '.agents/nutstore-sync/sessions'
const metaPath = '.agents/nutstore-sync/chat-meta.json'
function fragmentFile(id: string, title: string) {
	return JSON.stringify({
		title,
		session: {
			id,
			createdAt: 1,
			updatedAt: 2,
			activeFragmentId: 'part',
			fragments: [{ id: 'part', createdAt: 1, updatedAt: 2, messages: [] }],
		},
	})
}

it('does not enumerate or read v2 during the startup migration', async () => {
	const mem = new MemoryVault()
	const backend = new SessionsFileBackend(mem.app)
	const original = root + '/note.json'
	mem.seedFile(original, fragmentFile('note', '标题 🌱'))
	await migrateChatSessions(mem.app)
	expect(mem.nodes.has(original)).toBe(false)
	expect(mem.nodes.has(getChatSessionPath('note'))).toBe(true)
	expect(await backend.readSessionFile('note')).toMatchObject({
		title: '标题 🌱',
		session: { schemaVersion: 2, id: 'note' },
	})
	expect(mem.nodes.has(metaPath)).toBe(false)
	const lists: string[] = []
	const reads: string[] = []
	mem.faults.onList = (path) => {
		lists.push(path)
	}
	mem.faults.onRead = (path) => {
		reads.push(path)
	}
	await migrateChatSessions(mem.app)
	expect(lists).toEqual([root])
	expect(reads).toEqual([])
	mem.seedFile(root + '/later.json', fragmentFile('later', '同步过来的会话'))
	await migrateChatSessions(mem.app)
	expect(mem.nodes.has(getChatSessionPath('later'))).toBe(true)
	expect(reads).not.toContain(getChatSessionPath('note'))
})

it('resumes an interrupted v1 cleanup without rewriting v2 and preserves divergent copies', async () => {
	const mem = new MemoryVault()
	const old = root + '/note.json'
	const current = getChatSessionPath('note')
	const initial = fragmentFile('note', '原始')
	mem.seedFile(old, initial)
	mem.faults.onRemove = (path) =>
		path === old ? new Error('interrupted') : undefined
	await migrateChatSessions(mem.app)
	expect(mem.readTextDirect(old)).toBe(initial)
	const upgraded = mem.readTextDirect(current)
	mem.faults.onRemove = undefined
	const writes: string[] = []
	mem.faults.onWrite = (path) => {
		writes.push(path)
	}
	await migrateChatSessions(mem.app)
	expect(mem.nodes.has(old)).toBe(false)
	const conflict = fragmentFile('note', '其他设备')
	mem.seedFile(old, conflict)
	await migrateChatSessions(mem.app)
	expect(mem.readTextDirect(old)).toBe(conflict)
	expect(mem.readTextDirect(current)).toBe(upgraded)
	expect(writes).toEqual([])
})

it('recovers the intermediate JSON after a failed v2 write', async () => {
	const mem = new MemoryVault()
	const source = createIndexedDbStorage(PLUGIN_CACHE_DB_NAME, 'chat_sessions')
	const id = 'two-edges'
	const old = root + '/' + id + '.json'
	const current = getChatSessionPath(id)
	await source.set(id, JSON.parse(fragmentFile(id, '')).session)
	try {
		mem.faults.onWrite = (path) =>
			path === current ? new Error('interrupted') : undefined
		await migrateChatSessions(mem.app)
		expect(mem.nodes.has(old)).toBe(true)
		expect(mem.nodes.has(current)).toBe(false)
		expect(await source.get(id)).not.toBeNull()
		mem.faults.onWrite = undefined
		await migrateChatSessions(mem.app)
		expect(mem.nodes.has(old)).toBe(false)
		expect(mem.nodes.has(current)).toBe(true)
		expect(await source.get(id)).toBeNull()
	} finally {
		await source.unset(id)
	}
})

it('keeps legacy index titles in the migrated sessions before removing the index', async () => {
	const mem = new MemoryVault()
	const id = 'indexed'
	mem.seedFile(root + '/' + id + '.json', fragmentFile(id, ''))
	mem.seedFile(
		metaPath,
		JSON.stringify({
			activeSessionId: id,
			orderedSessionIds: [id],
			sessions: { [id]: { title: '旧标题 🌱', createdAt: 1, updatedAt: 2 } },
		}),
	)
	await migrateChatSessions(mem.app)
	const backend = new SessionsFileBackend(mem.app)
	expect((await backend.readSessionFile(id)).title).toBe('旧标题 🌱')
	expect(mem.nodes.has(metaPath)).toBe(false)
})

function openHistory(mem: MemoryVault) {
	const files = new SessionsFileBackend(mem.app)
	const state = new ChatState()
	const selection = new Selection(
		() => DEFAULT_SETTINGS.ai,
		state,
		() => {},
		async () => {},
	)
	const runtimes = new RuntimeStates(state)
	const store = new SessionStore(state, selection, files, (id) =>
		runtimes.resetExecution(id),
	)
	return { files, state, store, runtimes }
}

function timesPath(mem: MemoryVault) {
	return (
		getLocalObjectStorageDir(mem.configDir, mem.app.appId) +
		'/plain/data/chat/session-times-v1.json'
	)
}

async function sessionFile(id: string, createdAt: number, updatedAt: number) {
	return JSON.stringify({
		title: id,
		session: await encodeChatSessionForStorage({
			id,
			schemaVersion: 2,
			createdAt,
			updatedAt,
			subagents: { master: createEmptyMasterAgent(createdAt) },
		}),
	})
}

function missingUpdate(id: string) {
	const master = createEmptyMasterAgent(7)
	master.timeline.push({
		id: 'question',
		role: 'user',
		parts: [{ type: 'text', text: '保留这条消息' }],
		metadata: { createdAt: 8 },
	})
	return { schemaVersion: 2, id, createdAt: 7, subagents: { master } }
}

it('keeps a derived title in memory until the next edit and preserves unknown fields during repair', async () => {
	const mem = new MemoryVault()
	const path = getChatSessionPath('untitled')
	const original = {
		extra: { keep: true },
		session: { ...missingUpdate('untitled'), providerData: { opaque: 123 } },
	}
	mem.seedFile(path, JSON.stringify(original))
	const { store, state } = openHistory(mem)
	const session = await store.loadInitialSession()
	if (!session) throw new Error('Expected the repaired session')
	expect(state.sessionIndex.get(session.id)?.title).toBe('保留这条消息')
	expect(JSON.parse(await mem.adapter.read(path))).toEqual({
		...original,
		session: { ...original.session, updatedAt: 8 },
	})
	expect(mem.mutations.filter((entry) => entry.path === path)).toHaveLength(1)
	session.updatedAt = 25
	await store.persistSession(session)
	expect(JSON.parse(await mem.adapter.read(path))).toMatchObject({
		extra: original.extra,
		title: '保留这条消息',
		session: { updatedAt: 25, providerData: original.session.providerData },
	})
})

it('does not overwrite a concurrent sync when opening an untitled conversation', async () => {
	const mem = new MemoryVault()
	const { store } = openHistory(mem)
	const id = 'concurrent'
	const path = getChatSessionPath(id)
	mem.seedFile(path, JSON.stringify({ session: missingUpdate(id) }))
	await store.refreshSessionIds()
	const local = await readLocalBinary(mem.vault, path)
	const mtime = (await mem.adapter.stat(path))?.mtime
	const remote = missingUpdate(id)
	remote.subagents.master.timeline.push({
		id: 'new',
		role: 'user',
		parts: [{ type: 'text', text: '来自另一台设备' }],
		metadata: { createdAt: 53 },
	})
	const synced = JSON.stringify({
		title: '同步',
		session: { ...remote, updatedAt: 53 },
	})
	const sync = async () => {
		expect(
			await statMatchingLocalFile(mem.vault, path, local, mtime),
		).toBeDefined()
		await writeLocalBinary(
			mem.vault,
			path,
			new TextEncoder().encode(synced).buffer,
		)
	}
	await Promise.all([store.loadSessionById(id), sync()])
	expect(mem.readTextDirect(path)).toBe(synced)
})

it('refreshes the time and content of a previously opened conversation without switching chats', async () => {
	const mem = new MemoryVault()
	const old = getChatSessionPath('old')
	mem.seedFile(old, await sessionFile('old', 1, 10))
	mem.seedFile(getChatSessionPath('active'), await sessionFile('active', 2, 20))
	const { state, store } = openHistory(mem)
	const active = await store.loadInitialSession()
	await store.loadSessionById('old')
	mem.clock.advance(1000)
	mem.seedFile(old, await sessionFile('old', 1, 30))
	await store.refreshSessionIds()
	expect(state.sessionIds).toEqual(['old', 'active'])
	expect(state.loadedActiveSession).toBe(active)
	expect((await store.loadSessionById('old')).updatedAt).toBe(30)
	expect(state.sessionIndex.get('old')?.updatedAt).toBe(30)
})

it('ignores its own writes and refreshes synced history without dropping the active chat or draft', async () => {
	const mem = new MemoryVault()
	const { store, state, runtimes } = openHistory(mem)
	const old = getChatSessionPath('old')
	const active = getChatSessionPath('active')
	mem.seedFile(old, await sessionFile('old', 1, 10))
	mem.seedFile(
		active,
		JSON.stringify({ session: missingUpdate('active'), title: 'active' }),
	)
	const changes: boolean[] = []
	const stop = store.watchSessionFiles((changed) => changes.push(changed))
	try {
		await store.refreshSessionIds()
		const session = await store.loadSessionById('active')
		state.activeSessionId = session.id
		runtimes.get('active').draft.text = '尚未发送'
		session.updatedAt = 20
		await store.persistSession(session)
		const previous = await store.loadSessionById('old')
		expect(changes).toEqual([])

		const before = await mem.adapter.stat(old)
		const encoder = new TextEncoder()
		await writeLocalBinary(
			mem.vault,
			old,
			encoder.encode(await sessionFile('old', 1, 30)).buffer,
		)
		expect(await mem.adapter.stat(old)).toEqual(before)
		expect(changes).toEqual([true])
		await store.refreshSessionIds()
		expect(state.sessionIds).toEqual(['old', 'active'])
		const newest = await store.loadSessionById('old')
		expect(newest).not.toBe(previous)
		expect(newest.updatedAt).toBe(30)

		await writeLocalBinary(
			mem.vault,
			active,
			encoder.encode(await sessionFile('active', 7, 40)).buffer,
		)
		await store.refreshSessionIds()
		expect(state.sessionIds).toEqual(['active', 'old'])
		expect(state.loadedActiveSession).toBe(session)
		expect(state.sessionIndex.get('active')?.updatedAt).toBe(40)
		expect(runtimes.get('active').draft.text).toBe('尚未发送')
		state.activeSessionId = 'old'
		expect((await store.loadSessionById('active')).updatedAt).toBe(40)
		expect(runtimes.get('active').draft.text).toBe('尚未发送')
	} finally {
		stop()
	}
})

it('protects queued work and unsaved edits from sync invalidation, including failed saves', async () => {
	const mem = new MemoryVault()
	const { store, state, runtimes } = openHistory(mem)
	for (const id of ['queued', 'dirty', 'failed'])
		mem.seedFile(getChatSessionPath(id), await sessionFile(id, 1, 10))
	await store.refreshSessionIds()
	const queued = await store.loadSessionById('queued')
	const dirty = await store.loadSessionById('dirty')
	const failed = await store.loadSessionById('failed')
	const runtime = runtimes.get('queued')
	enqueueUserSubmission(runtime, { text: '排队中', userContext: [] })
	dirty.updatedAt = 60
	failed.systemPrompt = '尚未保存'
	mem.faults.onWrite = (path) =>
		path === getChatSessionPath('failed') ? new Error('read-only') : undefined
	await expect(store.persistSession(failed)).rejects.toThrow('read-only')
	mem.faults.onWrite = undefined
	for (const session of [queued, dirty, failed]) {
		const { id } = session
		mem.seedFile(getChatSessionPath(id), await sessionFile(id, 1, 30))
		store.invalidateHistoryItem(id)
	}
	await store.refreshSessionIds()
	expect(state.sessionIds[0]).toBe('dirty')
	for (const session of [queued, dirty, failed])
		expect(await store.loadSessionById(session.id)).toBe(session)
	expect(runtime.scheduler.queued).toHaveLength(1)
	runtime.scheduler.queued.length = 0
	expect((await store.loadSessionById('queued')).updatedAt).toBe(30)
})

it('checks the original snapshot before saving a model repair and keeps the latest copy', async () => {
	const mem = new MemoryVault()
	const id = 'model'
	const path = getChatSessionPath(id)
	const original = {
		extra: { keep: true },
		session: {
			...missingUpdate(id),
			updatedAt: 8,
			model: { providerId: 'missing', modelId: 'missing' },
			providerData: { opaque: 123 },
		},
	}
	mem.seedFile(path, JSON.stringify(original))
	const restored = await openHistory(mem).store.loadSessionById(id)
	expect(restored.model).not.toEqual(original.session.model)
	const repaired = JSON.parse(await mem.adapter.read(path))
	expect(repaired.session.model).toEqual(restored.model)
	expect(repaired).toMatchObject({
		extra: original.extra,
		session: { providerData: original.session.providerData },
	})
	const newer = await sessionFile(id, 1, 53)
	mem.seedFile(path, JSON.stringify(original))
	let reads = 0
	mem.faults.onRead = (target) => {
		if (target === path && ++reads === 2) mem.seedFile(path, newer)
	}
	expect((await openHistory(mem).store.loadSessionById(id)).updatedAt).toBe(53)
	expect(mem.readTextDirect(path)).toBe(newer)
})

it('skips a conversation deleted during a model repair without recreating it', async () => {
	const mem = new MemoryVault()
	const path = getChatSessionPath('deleted')
	mem.seedFile(
		path,
		JSON.stringify({
			session: {
				...missingUpdate('deleted'),
				updatedAt: 8,
				model: { providerId: 'missing', modelId: 'missing' },
			},
		}),
	)
	mem.seedFile(getChatSessionPath('other'), await sessionFile('other', 1, 2))
	const { store, state } = openHistory(mem)
	await store.refreshSessionIds()
	let reads = 0
	mem.faults.onRead = (target) => {
		if (target === path && ++reads === 2) mem.removeDirect(path)
	}
	expect((await store.loadFirstAvailableSession())?.id).toBe('other')
	expect(state.loadedSessions.has('deleted')).toBe(false)
	expect(mem.nodes.has(path)).toBe(false)
})

it('uses the last timestamped message without displacing a newer conversation, even after cache loss', async () => {
	const mem = new MemoryVault()
	const path = getChatSessionPath('repair')
	const session = missingUpdate('repair')
	session.subagents.master.timeline.push({
		id: 'untimed',
		role: 'assistant',
		parts: [{ type: 'text', text: '没有时间的回复' }],
	})
	const original = {
		title: '我的会话',
		extra: { keep: true },
		session: { ...session, providerData: { opaque: 123 } },
	}
	mem.seedFile(path, JSON.stringify(original))
	const other = getChatSessionPath('other')
	mem.seedFile(other, await sessionFile('other', 1, 42))
	const { state, store } = openHistory(mem)
	expect((await store.loadInitialSession())?.id).toBe('other')
	const repaired = await mem.adapter.read(path)
	expect(JSON.parse(repaired)).toEqual({
		...original,
		session: { ...original.session, updatedAt: 8 },
	})
	expect(state.sessionIds).toEqual(['other', 'repair'])
	await store.loadHistoryItems(['repair'])
	expect(state.sessionIndex.get('repair')).toMatchObject({
		title: original.title,
		createdAt: 7,
		updatedAt: 8,
	})
	expect((await store.loadSessionById('repair')).updatedAt).toBe(8)

	const restart = new MemoryVault()
	restart.seedFile(path, repaired)
	restart.seedFile(other, await mem.adapter.read(other))
	const history = openHistory(restart)
	expect((await history.store.loadInitialSession())?.id).toBe('other')
	expect((await history.store.loadSessionById('repair')).updatedAt).toBe(8)
	expect(
		restart.mutations.filter((entry) => entry.path.startsWith(root)),
	).toEqual([])
})

it('recovers creation time from the master without changing an existing update time', async () => {
	const mem = new MemoryVault()
	const path = getChatSessionPath('creation')
	const session = {
		...missingUpdate('creation'),
		createdAt: undefined,
		updatedAt: 51,
	}
	mem.seedFile(path, JSON.stringify({ title: '记录', session }))
	const { files } = openHistory(mem)
	expect((await files.readSessionFile('creation')).session).toMatchObject({
		createdAt: 7,
		updatedAt: 51,
	})
	expect(JSON.parse(await mem.adapter.read(path)).session).toEqual({
		...session,
		createdAt: 7,
	})
})

it('opens a read-only session and retries the timestamp repair after writes recover', async () => {
	const mem = new MemoryVault()
	const path = getChatSessionPath('retry')
	const content = JSON.stringify({
		session: { ...missingUpdate('retry'), createdAt: undefined },
	})
	mem.seedFile(path, content)
	mem.faults.onWrite = (target) =>
		target === path ? new Error('read-only') : undefined
	const { store, state } = openHistory(mem)
	expect(await store.loadInitialSession()).toMatchObject({
		id: 'retry',
		createdAt: 7,
		updatedAt: 8,
	})
	expect(state.sessionIndex.get('retry')?.title).toBe('保留这条消息')
	await expect(
		store.persistSession(await store.loadSessionById('retry')),
	).rejects.toThrow('read-only')
	expect(mem.readTextDirect(path)).toBe(content)
	mem.faults.onWrite = undefined
	await openHistory(mem).store.refreshSessionIds()
	expect(JSON.parse(await mem.adapter.read(path)).session.updatedAt).toBe(8)
})

it('preserves a concurrent sync edit and refuses to patch invalid or future snapshots', async () => {
	const mem = new MemoryVault()
	const path = getChatSessionPath('sync')
	const synced = await sessionFile('sync', 1, 53)
	mem.seedFile(path, JSON.stringify({ session: missingUpdate('sync') }))
	let reads = 0
	mem.faults.onRead = (target) => {
		if (target === path && ++reads === 2) mem.seedFile(path, synced)
	}
	const { files } = openHistory(mem)
	expect((await files.readSessionFile('sync')).session.updatedAt).toBe(53)
	expect(mem.readTextDirect(path)).toBe(synced)
	mem.seedFile(path, JSON.stringify({ session: missingUpdate('sync') }))
	reads = 0
	mem.faults.onRead = (target) => {
		if (target === path && ++reads === 2) mem.removeDirect(path)
	}
	await expect(files.readSessionFile('sync')).rejects.toThrow()
	expect(mem.nodes.has(path)).toBe(false)
	mem.faults.onRead = undefined
	for (const changes of [
		{ schemaVersion: 99 },
		{ id: 'wrong' },
		{ subagents: {} },
		{ updatedAt: 'yesterday' },
	]) {
		const content = JSON.stringify({
			session: { ...missingUpdate('sync'), ...changes },
		})
		mem.seedFile(path, content)
		await expect(files.readSessionMetadata('sync')).rejects.toThrow()
		await expect(files.readSessionFile('sync')).rejects.toThrow()
		expect(mem.readTextDirect(path)).toBe(content)
	}
	expect(mem.mutations).toEqual([])
})

it('recovers message times throughout flat file and IndexedDB migration, including resumed cleanup', async () => {
	const mem = new MemoryVault()
	const source = createIndexedDbStorage(PLUGIN_CACHE_DB_NAME, 'chat_sessions')
	const id = 'idb-repair'
	const path = getChatSessionPath(id)
	const old = root + '/flat-repair.json'
	const original = { title: '旧标题', session: missingUpdate('flat-repair') }
	mem.seedFile(old, JSON.stringify(original))
	await source.set(id, missingUpdate(id))
	try {
		await migrateChatSessions(mem.app)
		const saved = JSON.parse(await mem.adapter.read(path))
		expect(saved.session.updatedAt).toBe(8)
		expect(await source.get(id)).toBeNull()
		expect(mem.nodes.has(old)).toBe(false)
		const current = getChatSessionPath('flat-repair')
		const flat = JSON.parse(await mem.adapter.read(current))
		expect(flat.title).toBe(original.title)
		expect(flat.session.updatedAt).toBe(8)

		// A mismatched target must not override evidence in the source.
		await source.set(id, missingUpdate(id))
		mem.seedFile(old, JSON.stringify(original))
		mem.seedFile(
			path,
			JSON.stringify({
				...saved,
				session: { ...saved.session, updatedAt: 99 },
			}),
		)
		mem.seedFile(
			current,
			JSON.stringify({ ...flat, session: { ...flat.session, updatedAt: 99 } }),
		)
		await migrateChatSessions(mem.app)
		expect(await source.get(id)).not.toBeNull()
		expect(mem.readTextDirect(old)).toBe(JSON.stringify(original))

		mem.seedFile(path, JSON.stringify(saved))
		mem.seedFile(current, JSON.stringify(flat))
		await migrateChatSessions(mem.app)
		expect(await source.get(id)).toBeNull()
		expect(mem.nodes.has(old)).toBe(false)
		expect(mem.readTextDirect(path)).toBe(JSON.stringify(saved))
		expect(mem.readTextDirect(current)).toBe(JSON.stringify(flat))

		// A damaged destination must not be repaired in memory to pass verification.
		await source.set(id, saved.session)
		const incomplete = JSON.stringify({ session: missingUpdate(id) })
		mem.seedFile(path, incomplete)
		await migrateChatSessions(mem.app)
		expect(await source.get(id)).toEqual(saved.session)
		expect(mem.readTextDirect(path)).toBe(incomplete)
	} finally {
		await source.unset(id)
	}
})

it('only uses the clock when all historical times are missing, and reuses it after interrupted cleanup', async () => {
	const mem = new MemoryVault()
	const id = 'untimed'
	const old = root + '/' + id + '.json'
	const path = getChatSessionPath(id)
	const master = { ...createEmptyMasterAgent(1), createdAt: undefined }
	const session = { schemaVersion: 2, id, subagents: { master } }
	mem.seedFile(old, JSON.stringify({ session }))
	mem.faults.onRemove = (target) =>
		target === old ? new Error('interrupted') : undefined
	const before = Date.now()
	await migrateChatSessions(mem.app)
	const saved = await mem.adapter.read(path)
	const copy = JSON.parse(saved).session
	expect(copy.updatedAt).toBeGreaterThanOrEqual(before)
	expect(copy.updatedAt).toBeLessThanOrEqual(Date.now())
	expect(copy.createdAt).toBe(copy.updatedAt)
	expect(copy.subagents.master.createdAt).toBe(copy.updatedAt)
	expect(mem.nodes.has(old)).toBe(true)
	mem.faults.onRemove = undefined
	await migrateChatSessions(mem.app)
	expect(mem.nodes.has(old)).toBe(false)
	expect(mem.readTextDirect(path)).toBe(saved)
})

it('opens the most recently edited conversation across migrated word IDs and new UUIDs', async () => {
	const mem = new MemoryVault()
	const latest = 'session-apple-jade-river'
	const earlier = 'session-zebra-green-hill'
	const recent = 'session-019b0000-0000-7000-8000-000000000000'
	mem.seedFile(root + '/' + latest + '.json', await sessionFile(latest, 1, 60))
	mem.seedFile(
		root + '/' + earlier + '.json',
		await sessionFile(earlier, 2, 10),
	)
	await migrateChatSessions(mem.app)
	mem.clock.advance(1000)
	mem.seedFile(getChatSessionPath(recent), await sessionFile(recent, 30, 30))
	const { state, store } = openHistory(mem)
	expect((await store.loadInitialSession())?.id).toBe(latest)
	expect(state.sessionIds).toEqual([latest, recent, earlier])
	expect([...state.loadedSessions.keys()]).toEqual([latest])
	const reopened = await store.loadSessionById(earlier)
	expect(state.sessionIds).toEqual([latest, recent, earlier])
	reopened.updatedAt = 70
	await store.persistSession(reopened)
	expect(state.sessionIndex.get(earlier)?.updatedAt).toBe(70)
	expect(state.sessionIds).toEqual([earlier, latest, recent])
	const restart = openHistory(mem)
	expect((await restart.store.loadInitialSession())?.id).toBe(earlier)
	expect(restart.state.sessionIds).toEqual(state.sessionIds)
})

it('reuses unchanged timestamps on restart and reorders synced conversations without switching the active chat', async () => {
	const mem = new MemoryVault()
	const old = getChatSessionPath('old')
	const active = getChatSessionPath('active')
	mem.seedFile(old, await sessionFile('old', 1, 10))
	mem.seedFile(active, await sessionFile('active', 2, 20))
	await openHistory(mem).store.refreshSessionIds()
	expect(mem.nodes.has(timesPath(mem))).toBe(true)

	const restarted = new MemoryVault()
	for (const [path, bytes] of mem.snapshotFiles())
		restarted.seedFile(path, bytes)
	const { state, store } = openHistory(restarted)
	const reads: string[] = []
	restarted.faults.onRead = (path) => {
		if (path.startsWith(root)) reads.push(path)
	}
	expect((await store.loadInitialSession())?.id).toBe('active')
	expect(reads).toEqual([active])
	expect(restarted.mutations).toEqual([])
	expect(state.sessionIndex.has('old')).toBe(false)

	// A sync notification invalidates even a same-length edit within one clock tick.
	const before = await restarted.adapter.stat(old)
	restarted.seedFile(old, await sessionFile('old', 1, 30))
	expect(await restarted.adapter.stat(old)).toEqual(before)
	store.invalidateHistoryItem('old')
	await store.refreshSessionIds()
	expect(reads).toEqual([active, old])
	expect(state.sessionIds).toEqual(['old', 'active'])
	expect(state.activeSessionId).toBe('active')
	expect(await store.loadHistoryItems(['old'])).toBe(true)
	expect(state.sessionIndex.get('old')?.updatedAt).toBe(30)

	restarted.clock.advance(1000)
	restarted.seedFile(old, await sessionFile('old', 1, 11))
	const afterSync = openHistory(restarted)
	await afterSync.store.refreshSessionIds()
	expect(afterSync.state.sessionIds).toEqual(['active', 'old'])
	expect(reads).toEqual([active, old, old, old])
})

it('rebuilds times without a working cache, keeps ties stable and skips unreadable sessions', async () => {
	const mem = new MemoryVault()
	mem.seedFile(timesPath(mem), 'broken')
	mem.seedFile(getChatSessionPath('a'), await sessionFile('a', 2, 15))
	mem.seedFile(getChatSessionPath('b'), await sessionFile('b', 2, 15))
	mem.seedFile(getChatSessionPath('z'), '{')
	mem.faults.onStat = (path) =>
		path === getChatSessionPath('b') ? new Error('stat unavailable') : undefined
	mem.faults.onWrite = (path) =>
		path === timesPath(mem) ? new Error('read-only cache') : undefined
	const { state, store } = openHistory(mem)
	expect((await store.loadInitialSession())?.id).toBe('b')
	expect(state.sessionIds).toEqual(['b', 'a', 'z'])
	expect(mem.readTextDirect(timesPath(mem))).toBe('broken')
	mem.faults.onWrite = undefined
	mem.faults.onStat = undefined
	await store.refreshSessionIds()
	expect(mem.readTextDirect(timesPath(mem))).not.toBe('broken')
	expect(state.sessionIds).toEqual(['b', 'a', 'z'])
	await store.deleteSession('b')
	expect((await store.loadFirstAvailableSession())?.id).toBe('a')
	expect(state.sessionIds).toEqual(['a', 'z'])
})

it('lists at most sixteen buckets and reads history titles only when requested', async () => {
	const mem = new MemoryVault()
	const { files, state, store } = openHistory(mem)
	const ids = Array.from(
		{ length: 64 },
		(_, index) =>
			`session-019b0000-0000-7000-8000-${String(index).padStart(12, '0')}`,
	)
	const activeId = ids[63]
	const historyId = ids[1]
	const corruptId = ids[0]
	for (const [index, id] of ids.entries()) {
		await files.writeSessionFile(id, {
			title: `标题 ${index}`,
			session: await encodeChatSessionForStorage({
				id,
				schemaVersion: 2,
				createdAt: index + 1,
				updatedAt: index + 1,
				subagents: { master: createEmptyMasterAgent(index + 1) },
			}),
		})
	}
	mem.seedFile(getChatSessionPath(corruptId), '{')
	const lists: string[] = []
	const reads: string[] = []
	mem.faults.onList = (path) => {
		lists.push(path)
	}
	mem.faults.onRead = (path) => {
		if (path.startsWith(root)) reads.push(path)
	}
	const active = await store.loadInitialSession()
	expect(active?.id).toBe(activeId)
	expect(lists[0]).toBe(root + '/v2')
	expect(new Set(lists).size).toBe(lists.length)
	expect(lists.length).toBeLessThanOrEqual(17)
	expect(state.sessionIds).toEqual(ids.slice().reverse())
	// Only the file changed since its write and the active session need a read.
	expect(reads).toEqual([
		getChatSessionPath(corruptId),
		getChatSessionPath(activeId),
	])
	expect([...state.sessionIndex.keys()]).toEqual([activeId])
	reads.length = 0

	expect(await store.loadHistoryItems([historyId, corruptId])).toBe(true)
	expect(state.sessionIndex.get(historyId)?.title).toBe('标题 1')
	expect(state.sessionIndex.has(corruptId)).toBe(false)
	expect(state.loadedSessions.has(historyId)).toBe(false)
	expect(reads.sort()).toEqual(
		[historyId, corruptId].map(getChatSessionPath).sort(),
	)
	expect(await store.loadHistoryItems([historyId, corruptId])).toBe(false)
	expect(reads).toHaveLength(2)
	expect(lists.length).toBeLessThanOrEqual(17)

	expect(active).toBeDefined()
	if (!active) throw new Error('Expected the active session')
	const previousPaths = [...mem.nodes.keys()]
	store.upsertSessionIndexItem(active, '标题改了 🌱')
	await store.persistSession(active)
	expect([...mem.nodes.keys()]).toEqual(previousPaths)
	expect((await files.readSessionFile(activeId)).title).toBe('标题改了 🌱')
	expect(mem.nodes.has(metaPath)).toBe(false)
	await store.deleteSession(historyId)
	expect(mem.nodes.has(getChatSessionPath(historyId))).toBe(false)
})
