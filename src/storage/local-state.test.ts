import { createDeferred } from '@test/harness/async-scheduler'
import { MemoryVault } from '@test/harness/memory-vault'
import { describe, expect, it, vi } from 'vitest'
import type {
	FileSyncRecordModel,
	SyncRecordModel,
} from '~/model/sync-record.model'
import { createEncryptedLocalState } from './local-crypto'
import { getLocalStateDir, LocalState } from './local-state'
import { SyncRecord } from './sync-record'
import {
	BASELINE_BUCKET_IDS,
	getBaselineBucketId,
	SyncLocalState,
} from './sync-state'

const TEST_DIGEST = `${'A'.repeat(43)}=`

function createTestRecord(
	path: string,
	mtime = 1,
	contentHash = TEST_DIGEST,
): FileSyncRecordModel {
	const basename = path.split('/').pop() ?? path
	return {
		local: {
			path,
			basename,
			isDir: false,
			isDeleted: false,
			mtime,
			size: 1,
		},
		remote: {
			path,
			basename,
			isDir: false,
			isDeleted: false,
			mtime,
			size: 1,
			etag: `etag-${mtime}`,
		},
		contentHash,
	}
}

describe('device-local state', () => {
	it('isolates a baseline and merge base by account, endpoint, and normalized remote directory', async () => {
		const memory = new MemoryVault()
		const personal = 'https://personal.example.test/dav'
		const enterprise = 'https://team.example.test/tenant/dav'
		const folder = '/样式🌱/条目📘/'
		const state = new SyncLocalState(memory.app, '账号🌱', personal, folder)
		const bytes = new TextEncoder().encode('共同版本 📘').buffer
		const key = await state.storeBase(bytes)
		const recordPath = '条目📘.md'
		const record: SyncRecordModel = {
			local: {
				path: recordPath,
				basename: recordPath,
				isDir: false,
				isDeleted: false,
				mtime: 1,
				size: 1,
			},
			remote: {
				path: recordPath,
				basename: recordPath,
				isDir: false,
				isDeleted: false,
				mtime: 1,
				size: 1,
				etag: 'meaningless-etag',
			},
			contentHash: key,
		}
		await new SyncRecord(state).setRecords(new Map([[recordPath, record]]))
		const rawBaseline = await memory.adapter.read(
			state.baseline.bucketPathFor(recordPath),
		)
		expect(rawBaseline).toContain('"format":"nutstore-sync-aead"')
		expect(rawBaseline).not.toContain(recordPath)
		const rawBase = await memory.adapter.readBinary(
			`${state.directory}/bases/${encodeURIComponent(key)}`,
		)
		expect(new TextDecoder().decode(rawBase)).not.toContain('共同版本')
		const equivalent = new SyncLocalState(
			memory.app,
			'账号🌱',
			personal,
			'/样式🌱//条目📘/.',
		)
		expect([...(await new SyncRecord(equivalent).getRecords()).keys()]).toEqual(
			[recordPath],
		)
		expect(await (await equivalent.getBase(key))?.arrayBuffer()).toEqual(bytes)
		const enterpriseState = new SyncLocalState(
			memory.app,
			'账号🌱',
			enterprise,
			folder,
		)
		expect(await new SyncRecord(enterpriseState).getRecords()).toEqual(
			new Map(),
		)
		expect(await enterpriseState.getBase(key)).toBeNull()
		expect([...(await new SyncRecord(state).getRecords()).keys()]).toEqual([
			recordPath,
		])
		for (const other of [
			new SyncLocalState(memory.app, '另一个账号🍃', personal, folder),
			new SyncLocalState(memory.app, '账号🌱', personal, '/另一目录🌱/'),
		]) {
			expect(await new SyncRecord(other).getRecords()).toEqual(new Map())
			expect(await other.getBase(key)).toBeNull()
		}
	})

	it('writes standard JSON, rejects a silently dropped write, and reports a torn file instead of a partial value', async () => {
		const { vault, adapter } = new MemoryVault()
		const path = `${getLocalStateDir(vault.configDir)}/条目🌱.json`
		const state = new LocalState(
			vault,
			path,
			(value): value is string => typeof value === 'string',
		)
		const write = vi.spyOn(adapter, 'write').mockResolvedValueOnce(undefined)
		await expect(state.write('初版 📘')).rejects.toThrow('did not verify')
		write.mockRestore()
		expect(await state.read()).toEqual({ damaged: false })

		await state.write('有效版本 🌿')
		expect(JSON.parse(await adapter.read(path))).toBe('有效版本 🌿')
		expect(await state.read()).toEqual({ value: '有效版本 🌿', damaged: false })

		await adapter.write(path, '{"半截 🧩')
		expect(await state.read()).toEqual({ damaged: true })
		await adapter.write(path, '616')
		expect(await state.read()).toEqual({ damaged: true })

		await state.write('核对后恢复 🌱')
		expect(await state.read()).toEqual({
			value: '核对后恢复 🌱',
			damaged: false,
		})
	})

	it('encrypts sensitive local state, rejects a dropped write, and fails closed on tampering or key loss', async () => {
		const memory = new MemoryVault({ configDir: '.配置 ⚙️' })
		const path = `${getLocalStateDir(memory.vault.configDir)}/settings.json`
		const accepts = (value: unknown): value is { token: string } =>
			typeof value === 'object' &&
			value !== null &&
			'token' in value &&
			typeof (value as { token?: unknown }).token === 'string'
		const state = createEncryptedLocalState(memory.app, path, accepts)
		const write = vi
			.spyOn(memory.adapter, 'write')
			.mockResolvedValueOnce(undefined)
		await expect(state.write({ token: '示例凭据 🔑' })).rejects.toThrow(
			'did not verify',
		)
		write.mockRestore()
		expect(await state.read()).toEqual({ damaged: false })

		await state.write({ token: '有效的示例凭据 🌱' })
		const raw = await memory.adapter.read(path)
		expect(raw).toContain('"format":"nutstore-sync-aead"')
		expect(raw).not.toContain('有效的示例凭据')
		expect(raw).not.toContain('token')
		expect(await state.read()).toEqual({
			value: { token: '有效的示例凭据 🌱' },
			damaged: false,
		})

		const envelope = JSON.parse(raw) as { ciphertext: string }
		const replacement = envelope.ciphertext[0] === 'A' ? 'B' : 'A'
		const tampered = JSON.stringify({
			...envelope,
			ciphertext: `${replacement}${envelope.ciphertext.slice(1)}`,
		})
		await memory.adapter.write(path, tampered)
		expect(await state.read()).toEqual({ damaged: true })

		await state.write({ token: '恢复后的示例凭据 🌿' })
		memory.secrets.values.clear()
		const fresh = createEncryptedLocalState(memory.app, path, accepts)
		expect(await fresh.read()).toEqual({ damaged: true })
	})

	it('shards baseline into 16 path-hash buckets with differential writes and single-bucket lookup', async () => {
		const memory = new MemoryVault()
		const { adapter } = memory
		const state = new SyncLocalState(
			memory.app,
			'账号🌱',
			'https://personal.example.test/dav',
			'/样式🌱/',
		)

		// Verify deterministic normalization & strict 16-bucket keyspace with CJK/Emoji
		expect(getBaselineBucketId('/目录🌿//笔记📘.md')).toBe(
			getBaselineBucketId('目录🌿\\笔记📘.md'),
		)
		const allPaths = Array.from(
			{ length: 48 },
			(_, i) => `分区-${i}/条目-${i}🌱📘.md`,
		)
		const bucketsByPath = new Map(
			allPaths.map((p) => [p, getBaselineBucketId(p)] as const),
		)
		for (const id of bucketsByPath.values()) {
			expect(BASELINE_BUCKET_IDS).toContain(id)
		}

		// Pick three paths in distinct buckets
		const distinctPaths: string[] = []
		const seenBuckets = new Set<string>()
		for (const [p, id] of bucketsByPath) {
			if (!seenBuckets.has(id)) {
				seenBuckets.add(id)
				distinctPaths.push(p)
				if (distinctPaths.length === 3) break
			}
		}
		expect(distinctPaths).toHaveLength(3)
		const [pathA, pathB, pathC] = distinctPaths

		const syncRecord = new SyncRecord(state)
		const initial = new Map<string, SyncRecordModel>([
			[pathA, createTestRecord(pathA, 1)],
			[pathB, createTestRecord(pathB, 1)],
			[pathC, createTestRecord(pathC, 1)],
		])
		await syncRecord.setRecords(initial)

		expect(await adapter.exists(`${state.directory}/baseline.json`)).toBe(false)
		const { files: createdFiles } = await adapter.list(state.baseline.directory)
		expect(createdFiles.sort()).toEqual(
			distinctPaths.map((p) => state.baseline.bucketPathFor(p)).sort(),
		)

		// Updating a single record writes only its bucket
		const writeSpy = vi.spyOn(adapter, 'write')
		const removeSpy = vi.spyOn(adapter, 'remove')
		const next = await syncRecord.getRecords()
		next.set(pathA, createTestRecord(pathA, 2))
		await syncRecord.setRecords(next)
		expect(writeSpy.mock.calls.map(([p]) => p)).toEqual([
			state.baseline.bucketPathFor(pathA),
		])
		expect(removeSpy).not.toHaveBeenCalled()

		// Deleting all records in one bucket removes only that emptied bucket file
		writeSpy.mockClear()
		removeSpy.mockClear()
		await syncRecord.batchDelete([pathB])
		expect(writeSpy).not.toHaveBeenCalled()
		expect(removeSpy.mock.calls.map(([p]) => p)).toEqual([
			state.baseline.bucketPathFor(pathB),
		])
		expect(await adapter.exists(state.baseline.bucketPathFor(pathB))).toBe(
			false,
		)

		// Fresh SyncRecord.getRecord reads only the target bucket file
		const readSpy = vi.spyOn(adapter, 'read')
		const freshReader = new SyncRecord(state)
		expect(await freshReader.getRecord(pathA)).toEqual(
			createTestRecord(pathA, 2),
		)
		expect(readSpy.mock.calls.map(([p]) => p)).toEqual([
			state.baseline.bucketPathFor(pathA),
		])
		expect(await freshReader.getRecord(pathB)).toBeUndefined()

		// Clear removes the entire sharded directory
		await state.baseline.clear()
		expect(await adapter.exists(state.baseline.directory)).toBe(false)
		expect(await new SyncRecord(state).getRecords()).toEqual(new Map())
	})

	it('isolates a damaged or mismatched bucket without losing other buckets or GC safety', async () => {
		const memory = new MemoryVault()
		const { adapter } = memory
		const state = new SyncLocalState(
			memory.app,
			'账号🌱',
			'https://personal.example.test/dav',
			'/样式🌱/',
		)
		const pathA = '目录🌿/条目-A📘.md'
		const pathB = Array.from(
			{ length: 48 },
			(_, i) => `其他-${i}/条目-${i}🧩.md`,
		).find((p) => getBaselineBucketId(p) !== getBaselineBucketId(pathA))!
		const bucketA = state.baseline.bucketPathFor(pathA)
		const bucketB = state.baseline.bucketPathFor(pathB)

		const retainedBase = await state.storeBase(
			new TextEncoder().encode('保留基底 📘').buffer,
		)
		const orphanBase = await state.storeBase(
			new TextEncoder().encode('孤立基底 🌿').buffer,
		)

		const syncRecord = new SyncRecord(state)
		await syncRecord.setRecords(
			new Map([
				[pathA, createTestRecord(pathA, 1)],
				[pathB, createTestRecord(pathB, 1, retainedBase)],
			]),
		)

		// Corrupt only bucket A; bucket B stays intact
		await adapter.write(bucketA, '{"半截 🧩')
		const partialRead = await state.baseline.read()
		expect(partialRead.damaged).toBe(true)
		expect([...partialRead.records.keys()]).toEqual([pathB])

		// GC must skip deletion while any bucket is damaged
		expect(await state.collectBases()).toBe(0)
		expect(await state.getBase(orphanBase)).not.toBeNull()

		// Ciphertext bound to another bucket path is also treated as damaged
		const encryptedBucketB = await adapter.read(bucketB)
		await adapter.write(bucketA, encryptedBucketB)
		const mismatchedRead = await state.baseline.read()
		expect(mismatchedRead.damaged).toBe(true)
		expect([...mismatchedRead.records.keys()]).toEqual([pathB])

		// Writing clean records heals/clears the damaged bucket so GC can proceed
		await new SyncRecord(state).setRecords(
			new Map([[pathB, createTestRecord(pathB, 1, retainedBase)]]),
		)
		expect(await state.baseline.read()).toMatchObject({ damaged: false })
		expect(await adapter.exists(bucketA)).toBe(false)
		expect(await state.collectBases()).toBe(1)
		expect(await state.getBase(orphanBase)).toBeNull()
		expect(await state.getBase(retainedBase)).not.toBeNull()
	})

	it('holds the baseline lock until outstanding bucket writes settle after a failure', async () => {
		const memory = new MemoryVault()
		const { adapter } = memory
		const state = new SyncLocalState(
			memory.app,
			'账号 🌱',
			'https://example.test/dav',
			'/样例 📘/',
		)
		const slowPath = '写入中的条目 🌱.md'
		const failedPath = Array.from(
			{ length: 32 },
			(_, i) => `失败分片-${i} 🧩.md`,
		).find(
			(path) => getBaselineBucketId(path) !== getBaselineBucketId(slowPath),
		)!
		const slowBucket = state.baseline.bucketPathFor(slowPath)
		const failedBucket = state.baseline.bucketPathFor(failedPath)
		const originalWrite = adapter.write.bind(adapter)
		const delayed = createDeferred()
		const started = createDeferred()
		const fault = new Error('分片写入失败 📘')
		const write = vi
			.spyOn(adapter, 'write')
			.mockImplementation(async (path, data) => {
				if (path === failedBucket) throw fault
				if (path === slowBucket) {
					started.resolve()
					await delayed.promise
				}
				await originalWrite(path, data)
			})

		const first = state.baseline
			.write(
				new Map([
					[slowPath, createTestRecord(slowPath)],
					[failedPath, createTestRecord(failedPath)],
				]),
			)
			.catch((error: unknown) => error)
		await started.promise
		const retry = new SyncLocalState(
			memory.app,
			'账号 🌱',
			'https://example.test/dav',
			'/样例 📘/',
		)
		let readSettled = false
		const read = retry.baseline.read().then((snapshot) => {
			readSettled = true
			return snapshot
		})
		try {
			await new Promise<void>((resolve) => window.setTimeout(resolve, 0))
			expect(readSettled).toBe(false)
		} finally {
			delayed.resolve()
			await first
			await read
			write.mockRestore()
		}
		expect(await first).toBe(fault)
		expect((await read).records).toEqual(
			new Map([[slowPath, createTestRecord(slowPath)]]),
		)
	})
})
