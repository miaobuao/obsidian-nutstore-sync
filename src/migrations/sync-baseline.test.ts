import 'fake-indexeddb/auto'
import { describe, expect, it, vi } from 'vitest'
import { MemoryVault } from '@test/harness/memory-vault'
import { objectHash, sha256 } from 'ohash'
import { join } from 'path-browserify'
import type { SyncRecordModel } from '~/model/sync-record.model'
import { getLocalStateDir } from '~/storage/local-state'
import { SyncRecord } from '~/storage/sync-record'
import { SyncLocalState } from '~/storage/sync-state'
import { sha256Base64 } from '~/utils/sha256'
import { stdRemotePath } from '~/utils/std-remote-path'
import { getSyncBindingKey } from '~/utils/sync-binding'
import {
	legacyBaseBlobKV,
	legacySyncRecordKV,
	markLegacySyncBaselineSkipped,
	migrateSyncBaseline,
} from './sync-baseline'

async function digestOf(text: string): Promise<string> {
	return sha256Base64(new TextEncoder().encode(text).buffer)
}

function fileRecord(
	path: string,
	baseKey: string,
	size: number,
	etag: string,
): SyncRecordModel {
	const basename = path.split('/').pop() ?? path
	return {
		local: {
			path,
			basename,
			isDir: false,
			isDeleted: false,
			mtime: 100,
			size,
		},
		remote: {
			path,
			basename,
			isDir: false,
			isDeleted: false,
			mtime: 100,
			size,
			etag,
		},
		contentHash: baseKey,
	}
}

function bindingFor(accountId: string, remoteBaseDir: string): string {
	return getSyncBindingKey(
		accountId,
		'https://dav.example.test/dav',
		remoteBaseDir,
	)
}

describe('sync-baseline legacy migration', () => {
	it('sanitizes invalid legacy records, recovers damaged binding.json, and migrates CJK/Emoji baselines', async () => {
		const mem = new MemoryVault({ name: '迁移仓库 🌱', configDir: '.配置 ⚙️' })
		const remoteBaseDir = '/样本目录 📘/'
		const namespace = objectHash({
			vaultName: mem.vault.getName(),
			remoteBaseDir: stdRemotePath(remoteBaseDir),
		})
		const contentText = '基线正文 Baseline 🌱\n第二行 📘'
		const contentBytes = new TextEncoder().encode(contentText).buffer
		const baseKey = await digestOf(contentText)
		const badDigest = 'not-a-valid-digest'

		await legacyBaseBlobKV.set(baseKey, new Blob([contentBytes]))
		const validPath = '文档 目录 📁/示例 笔记 🌱.md'
		const validRecord: SyncRecordModel = {
			local: {
				path: validPath,
				basename: '示例 笔记 🌱.md',
				isDir: false,
				isDeleted: false,
				mtime: 100,
				size: contentBytes.byteLength,
			},
			remote: {
				path: validPath,
				basename: '示例 笔记 🌱.md',
				isDir: false,
				isDeleted: false,
				mtime: 100,
				size: contentBytes.byteLength,
				etag: 'etag-1',
			},
			contentHash: baseKey,
		}
		const malformedRecord = {
			local: { path: 123, isDir: false, isDeleted: false },
			remote: validRecord.remote,
		} as unknown as SyncRecordModel
		const recordWithBadBase = {
			local: {
				path: '损坏 基线 🌿.md',
				basename: '损坏 基线 🌿.md',
				isDir: false,
				isDeleted: false,
				mtime: 200,
				size: 4,
			},
			remote: {
				path: '损坏 基线 🌿.md',
				basename: '损坏 基线 🌿.md',
				isDir: false,
				isDeleted: false,
				mtime: 200,
				size: 4,
				etag: 'etag-2',
			},
			base: { key: badDigest },
		}
		const unhashedBinaryRecord = {
			local: {
				path: '未哈希图片 🖼️.png',
				basename: '未哈希图片 🖼️.png',
				isDir: false,
				isDeleted: false,
				mtime: 300,
				size: 16,
			},
			remote: {
				path: '未哈希图片 🖼️.png',
				basename: '未哈希图片 🖼️.png',
				isDir: false,
				isDeleted: false,
				mtime: 300,
				size: 16,
				etag: 'etag-bin',
			},
		}
		await legacySyncRecordKV.set(
			namespace,
			new Map<string, unknown>([
				[validPath, validRecord],
				['非法记录.md', malformedRecord],
				['损坏 基线 🌿.md', recordWithBadBase],
				['未哈希图片 🖼️.png', unhashedBinaryRecord],
			]),
		)

		const legacyDir = join(
			getLocalStateDir(mem.vault.configDir),
			'legacy-baseline',
			sha256(namespace),
		)
		expect(legacyDir.split('/').at(-1)).toMatch(/^[0-9a-f]{64}$/)
		expect(legacyDir).not.toContain(namespace)
		const bindingPath = join(legacyDir, 'binding.json')
		await mem.vault.adapter.write(bindingPath, '{corrupted json')

		const target = new SyncLocalState(
			mem.app,
			'账号 🌿',
			'https://dav.example.test/dav',
			remoteBaseDir,
		)
		const binding = bindingFor('账号 🌿', remoteBaseDir)

		await migrateSyncBaseline(mem.vault, remoteBaseDir, binding, target)

		const { records } = await target.baseline.read()
		const migrated = records.get(validPath)
		expect(migrated?.contentHash).toBe(baseKey)
		expect(records.get('损坏 基线 🌿.md')).toBeUndefined()
		expect(records.get('非法记录.md')).toBeUndefined()

		expect(records.get('未哈希图片 🖼️.png')).toBeUndefined()
		const storedBase = await target.getBase(baseKey)
		expect(storedBase).not.toBeNull()
		expect(new TextDecoder().decode(await storedBase!.arrayBuffer())).toBe(
			contentText,
		)
		const bucketRaw =
			mem.readTextDirect(target.baseline.bucketPathFor(validPath)) ?? ''
		expect(bucketRaw).toContain('"format":"nutstore-sync-aead"')
		expect(bucketRaw).not.toContain(validPath)
		expect(bucketRaw).not.toContain('etag-1')
		const baseRaw = mem.readBytesDirect(
			join(target.directory, 'bases', encodeURIComponent(baseKey)),
		)
		expect(baseRaw?.slice(0, 4)).toEqual(
			new Uint8Array([0x4e, 0x53, 0x41, 0x45]),
		)
		expect(new TextDecoder().decode(baseRaw)).not.toContain(contentText)
		expect(await mem.vault.adapter.exists(join(legacyDir, 'v1.json'))).toBe(
			true,
		)

		await legacySyncRecordKV.unset(namespace)
		await legacyBaseBlobKV.unset(baseKey)
	})

	it('recovers cleanly when claimed IndexedDB data is evicted and skips after markLegacySyncBaselineSkipped', async () => {
		const mem = new MemoryVault({ name: '跳过迁移 🧩', configDir: '.设置' })
		const remoteSkipped = '/跳过 目录 🚀/'
		const nsSkipped = objectHash({
			vaultName: mem.vault.getName(),
			remoteBaseDir: stdRemotePath(remoteSkipped),
		})
		await legacySyncRecordKV.set(
			nsSkipped,
			new Map([
				[
					'不应导入 🌿.md',
					{
						local: {
							path: '不应导入 🌿.md',
							basename: '不应导入 🌿.md',
							isDir: false,
							isDeleted: false,
							mtime: 10,
							size: 2,
						},
						remote: {
							path: '不应导入 🌿.md',
							basename: '不应导入 🌿.md',
							isDir: false,
							isDeleted: false,
							mtime: 10,
							size: 2,
							etag: 'e1',
						},
					},
				],
			]),
		)

		await markLegacySyncBaselineSkipped(mem.vault, remoteSkipped)
		const targetSkipped = new SyncLocalState(
			mem.app,
			'acc-1',
			'https://dav.example.test/dav',
			remoteSkipped,
		)
		await migrateSyncBaseline(
			mem.vault,
			remoteSkipped,
			bindingFor('acc-1', remoteSkipped),
			targetSkipped,
		)
		const { records: skippedRecords } = await targetSkipped.baseline.read()
		expect(skippedRecords.get('不应导入 🌿.md')).toBeUndefined()
		await legacySyncRecordKV.unset(nsSkipped)

		// Post-claim eviction: binding.json exists for this binding while IndexedDB was cleared.
		const remoteEvicted = '/已清理 📁/'
		const nsEvicted = objectHash({
			vaultName: mem.vault.getName(),
			remoteBaseDir: stdRemotePath(remoteEvicted),
		})
		const evictedBinding = bindingFor('acc-1', remoteEvicted)
		const evictedDir = join(
			getLocalStateDir(mem.vault.configDir),
			'legacy-baseline',
			sha256(nsEvicted),
		)
		await mem.vault.adapter.write(
			join(evictedDir, 'binding.json'),
			JSON.stringify(evictedBinding),
		)
		const targetEvicted = new SyncLocalState(
			mem.app,
			'acc-1',
			'https://dav.example.test/dav',
			remoteEvicted,
		)
		await migrateSyncBaseline(
			mem.vault,
			remoteEvicted,
			evictedBinding,
			targetEvicted,
		)
		expect(await mem.vault.adapter.exists(join(evictedDir, 'v1.json'))).toBe(
			true,
		)
	})

	it('continues without blocking on legacy record failures, retries before disk write, and retires legacy once a new baseline commits', async () => {
		const mem = new MemoryVault({
			name: '无感自愈仓库 🌱',
			configDir: '.配置 ⚙️',
		})
		const remoteBaseDir = '/恢复目录 📘/'
		const namespace = objectHash({
			vaultName: mem.vault.getName(),
			remoteBaseDir: stdRemotePath(remoteBaseDir),
		})
		const contentText = '基线正文 Baseline 🌱\n第二行 📘'
		const contentBytes = new TextEncoder().encode(contentText).buffer
		const baseKey = await digestOf(contentText)
		const recordPath = '笔记 目录 🌿/示例 🌱.md'
		await legacyBaseBlobKV.set(baseKey, new Blob([contentBytes]))
		await legacySyncRecordKV.set(
			namespace,
			new Map([
				[
					recordPath,
					fileRecord(recordPath, baseKey, contentBytes.byteLength, 'etag-1'),
				],
			]),
		)
		const markerPath = join(
			getLocalStateDir(mem.vault.configDir),
			'legacy-baseline',
			sha256(namespace),
			'v1.json',
		)
		const readSpy = vi
			.spyOn(legacySyncRecordKV, 'get')
			.mockRejectedValueOnce(new Error('旧同步记录读取失败 🌧️'))

		try {
			// Run 1: read failure does not throw or write v1.json when sync aborts before committing records.
			const firstRun = new SyncRecord(
				new SyncLocalState(
					mem.app,
					'账号 🌿',
					'https://dav.example.test/dav',
					remoteBaseDir,
				),
			)
			expect((await firstRun.getRecords()).size).toBe(0)
			expect(await mem.vault.adapter.exists(markerPath)).toBe(false)

			// Fallback driver without IndexedDB also stays non-blocking and retryable before commit.
			const driverSpy = vi
				.spyOn(legacySyncRecordKV, 'isUsingIndexedDb')
				.mockReturnValueOnce(false)
			const fallbackRun = new SyncRecord(
				new SyncLocalState(
					mem.app,
					'账号 🌿',
					'https://dav.example.test/dav',
					remoteBaseDir,
				),
			)
			expect((await fallbackRun.getRecords()).size).toBe(0)
			expect(await mem.vault.adapter.exists(markerPath)).toBe(false)
			driverSpy.mockRestore()

			// Run 2: once IndexedDB recovers before any new disk baseline is committed, migration succeeds.
			const retryRun = new SyncRecord(
				new SyncLocalState(
					mem.app,
					'账号 🌿',
					'https://dav.example.test/dav',
					remoteBaseDir,
				),
			)
			expect((await retryRun.getRecords()).get(recordPath)?.contentHash).toBe(
				baseKey,
			)
			expect(await mem.vault.adapter.exists(markerPath)).toBe(true)
		} finally {
			readSpy.mockRestore()
			await legacySyncRecordKV.unset(namespace)
			await legacyBaseBlobKV.unset(baseKey)
		}

		// Permanent IndexedDB failure (even with a leftover claim): completing a sync commits a new baseline and retires legacy.
		const healedDir = '/自愈接管目录 🚀/'
		const healedNs = objectHash({
			vaultName: mem.vault.getName(),
			remoteBaseDir: stdRemotePath(healedDir),
		})
		const healedBinding = bindingFor('账号 🌿', healedDir)
		const healedStateDir = join(
			getLocalStateDir(mem.vault.configDir),
			'legacy-baseline',
			sha256(healedNs),
		)
		const stalePath = '旧记录 目录 📁/过期条目 🧩.md'
		const freshPath = '新基线 目录 🌿/当前条目 ✨.md'
		await legacySyncRecordKV.set(
			healedNs,
			new Map([[stalePath, fileRecord(stalePath, baseKey, 12, 'etag-old')]]),
		)
		await mem.vault.adapter.write(
			join(healedStateDir, 'binding.json'),
			JSON.stringify(healedBinding),
		)
		const failOnce = vi
			.spyOn(legacySyncRecordKV, 'get')
			.mockRejectedValueOnce(new Error('IndexedDB 损坏 🌧️'))
		try {
			const healingSync = new SyncRecord(
				new SyncLocalState(
					mem.app,
					'账号 🌿',
					'https://dav.example.test/dav',
					healedDir,
				),
			)
			expect((await healingSync.getRecords()).size).toBe(0)
			const freshRecord = fileRecord(freshPath, baseKey, 24, 'etag-new')
			await healingSync.setRecords(new Map([[freshPath, freshRecord]]))

			expect(
				await mem.vault.adapter.exists(join(healedStateDir, 'v1.json')),
			).toBe(true)
			expect(
				await mem.vault.adapter.exists(join(healedStateDir, 'binding.json')),
			).toBe(false)

			// Later runs keep the new disk baseline even if IndexedDB becomes readable again.
			const nextSync = new SyncRecord(
				new SyncLocalState(
					mem.app,
					'账号 🌿',
					'https://dav.example.test/dav',
					healedDir,
				),
			)
			const committed = await nextSync.getRecords()
			expect([...committed.keys()]).toEqual([freshPath])
		} finally {
			failOnce.mockRestore()
			await legacySyncRecordKV.unset(healedNs)
		}
	})

	it('migrates sync records and preserves content digest when legacy base blobs are unreadable', async () => {
		const mem = new MemoryVault({
			name: '快照容错仓库 🧩',
			configDir: '.配置 ⚙️',
		})
		const remoteBaseDir = '/快照目录 📘/'
		const namespace = objectHash({
			vaultName: mem.vault.getName(),
			remoteBaseDir: stdRemotePath(remoteBaseDir),
		})
		const contentText = '快照正文 Snapshot 🌿\n第二行 🚀'
		const contentBytes = new TextEncoder().encode(contentText).buffer
		const baseKey = await digestOf(contentText)
		const conflictKey = await digestOf('冲突基底 Conflict 🧩')
		const recordPath = '快照 目录 🌿/示例 🧩.md'
		const legacyTextRecord = {
			local: {
				path: recordPath,
				basename: '示例 🧩.md',
				isDir: false,
				isDeleted: false,
				mtime: 100,
				size: contentBytes.byteLength,
			},
			remote: {
				path: recordPath,
				basename: '示例 🧩.md',
				isDir: false,
				isDeleted: false,
				mtime: 100,
				size: contentBytes.byteLength,
				etag: 'etag-2',
			},
			base: { key: baseKey },
			conflictBase: {
				ancestorHash: conflictKey,
				originalHash: baseKey,
			},
		}
		await legacySyncRecordKV.set(
			namespace,
			new Map<string, unknown>([[recordPath, legacyTextRecord]]),
		)
		const target = new SyncLocalState(
			mem.app,
			'账号 🌿',
			'https://dav.example.test/dav',
			remoteBaseDir,
		)
		const binding = bindingFor('账号 🌿', remoteBaseDir)
		const markerPath = join(
			getLocalStateDir(mem.vault.configDir),
			'legacy-baseline',
			sha256(namespace),
			'v1.json',
		)
		const readSpy = vi
			.spyOn(legacyBaseBlobKV, 'get')
			.mockRejectedValue(new Error('旧快照读取失败 🌧️'))

		try {
			await expect(
				migrateSyncBaseline(mem.vault, remoteBaseDir, binding, target),
			).resolves.toBe(true)
			const migrated = (await target.baseline.read()).records.get(recordPath)
			expect(migrated).toBeDefined()
			expect(migrated?.remote).toMatchObject({ etag: 'etag-2' })
			expect(migrated?.contentHash).toBe(baseKey)
			expect(Object.hasOwn(migrated!, 'conflictBase')).toBe(false)
			expect(await mem.vault.adapter.exists(markerPath)).toBe(true)
		} finally {
			readSpy.mockRestore()
			await legacySyncRecordKV.unset(namespace)
		}
	})
})
