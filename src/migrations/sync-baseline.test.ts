import 'fake-indexeddb/auto'
import { describe, expect, it } from 'vitest'
import { MemoryVault } from '@test/harness/memory-vault'
import { objectHash } from 'ohash'
import { join } from 'path-browserify'
import type { SyncRecordModel } from '~/model/sync-record.model'
import { getLocalStateDir } from '~/storage/local-state'
import { SyncLocalState } from '~/storage/sync-state'
import { sha256Base64, sha256Hex } from '~/utils/sha256'
import { stdRemotePath } from '~/utils/std-remote-path'
import {
	legacyBaseBlobKV,
	legacySyncRecordKV,
	markLegacySyncBaselineSkipped,
	migrateSyncBaseline,
} from './sync-baseline'

async function digestOf(text: string): Promise<string> {
	return sha256Base64(new TextEncoder().encode(text).buffer)
}

function bindingFor(
	vaultName: string,
	accountId: string,
	remoteBaseDir: string,
): Promise<string> {
	return sha256Hex(
		new TextEncoder().encode(
			JSON.stringify([
				'v1',
				vaultName,
				accountId,
				'https://dav.example.test/dav',
				stdRemotePath(remoteBaseDir),
			]),
		).buffer,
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
			base: { key: baseKey },
			contentHash: baseKey,
		}
		const malformedRecord = {
			local: { path: 123, isDir: false, isDeleted: false },
			remote: validRecord.remote,
		} as unknown as SyncRecordModel
		const recordWithBadBase: SyncRecordModel = {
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
		await legacySyncRecordKV.set(
			namespace,
			new Map<string, SyncRecordModel>([
				[validPath, validRecord],
				['非法记录.md', malformedRecord],
				['损坏 基线 🌿.md', recordWithBadBase],
			]),
		)

		const legacyDir = join(
			getLocalStateDir(mem.vault.configDir),
			'legacy-baseline',
			namespace,
		)
		const bindingPath = join(legacyDir, 'binding.json')
		await mem.vault.adapter.write(bindingPath, '{corrupted json')

		const target = new SyncLocalState(
			mem.vault,
			'账号 🌿',
			'https://dav.example.test/dav',
			remoteBaseDir,
		)
		const binding = await bindingFor(
			mem.vault.getName(),
			'账号 🌿',
			remoteBaseDir,
		)

		await migrateSyncBaseline(mem.vault, remoteBaseDir, binding, target)

		const { records } = await target.baseline.read()
		const migrated = records.get(validPath)
		expect(migrated?.base?.key).toBe(baseKey)
		expect(migrated?.contentHash).toBe(baseKey)
		const migratedSanitized = records.get('损坏 基线 🌿.md')
		expect(migratedSanitized).toBeDefined()
		expect(migratedSanitized?.base).toBeUndefined()
		expect(records.get('非法记录.md')).toBeUndefined()

		const storedBase = await target.getBase(baseKey)
		expect(storedBase).not.toBeNull()
		expect(new TextDecoder().decode(await storedBase!.arrayBuffer())).toBe(
			contentText,
		)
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
			mem.vault,
			'acc-1',
			'https://dav.example.test/dav',
			remoteSkipped,
		)
		await migrateSyncBaseline(
			mem.vault,
			remoteSkipped,
			await bindingFor(mem.vault.getName(), 'acc-1', remoteSkipped),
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
		const evictedBinding = await bindingFor(
			mem.vault.getName(),
			'acc-1',
			remoteEvicted,
		)
		const evictedDir = join(
			getLocalStateDir(mem.vault.configDir),
			'legacy-baseline',
			nsEvicted,
		)
		await mem.vault.adapter.write(
			join(evictedDir, 'binding.json'),
			JSON.stringify(evictedBinding),
		)
		const targetEvicted = new SyncLocalState(
			mem.vault,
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
})
