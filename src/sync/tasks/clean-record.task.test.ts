import { describe, expect, it, vi } from 'vitest'
import type { Vault } from 'obsidian'
import type { WebDAVClient } from 'webdav'
import type { StatModel } from '~/model/stat.model'
import { SyncRecord } from '~/storage/sync-record'
import { SyncLocalState } from '~/storage/sync-state'
import { SyncScope } from '~/sync/scope'
import CleanRecordTask from '~/sync/tasks/clean-record.task'
import { optimizeTasksForExecution } from '~/sync/utils/optimize-tasks'
import { MemoryVault } from '@test/harness/memory-vault'

function recordsFixture() {
	return new SyncRecord(
		new SyncLocalState(
			new MemoryVault().app,
			'账号🌱',
			'https://example.test/dav',
			'/条目📘',
		),
	)
}

function makeStat(path: string): Extract<StatModel, { isDir: false }> {
	return {
		path,
		basename: path.split('/').pop() ?? path,
		isDir: false,
		isDeleted: false,
		mtime: 1000,
		size: 32,
	}
}

describe('CleanRecordTask batching and SyncRecord.batchDelete', () => {
	it('merges CleanRecordTask entries and deletes orphaned records in one checkpoint', async () => {
		const syncRecord = recordsFixture()
		const keepPath = '保留目录 Keep 🌱/重要笔记.md'
		const orphanPaths = [
			'归档 Archive 📘/已删记录-1.md',
			'归档 Archive 📘/已删记录-2🌱.md',
			'临时 Temp/条目-3.md',
		]
		const initial = new Map(
			[keepPath, ...orphanPaths].map((p) => {
				const stat = makeStat(p)
				return [
					p,
					{ local: stat, remote: stat, contentHash: `${'A'.repeat(43)}=` },
				]
			}),
		)
		await syncRecord.setRecords(initial)

		const setSpy = vi.spyOn(syncRecord.storage.baseline, 'write')

		const common = {
			vault: {} as Vault,
			webdav: {} as WebDAVClient,
			remoteBaseDir: '/Vault/',
			syncRecord,
			logger: { info() {}, debug() {}, warn() {}, error() {} },
		}

		const tasks = orphanPaths.map(
			(p) =>
				new CleanRecordTask({
					...common,
					localPath: p,
					remotePath: p,
				}),
		)
		const optimized = optimizeTasksForExecution(tasks)
		expect(optimized).toHaveLength(1)
		expect(optimized[0]).toBeInstanceOf(CleanRecordTask)

		const result = await optimized[0].exec()
		expect(result).toEqual({ success: true, skipRecord: true })
		expect(setSpy).toHaveBeenCalledTimes(1)

		const remaining = await syncRecord.getRecords()
		expect([...remaining.keys()]).toEqual([keepPath])
	})

	it('rejects a merged CleanRecordTask in SyncScope when any target path is protected', () => {
		const syncRecord = recordsFixture()
		const common = {
			vault: {} as Vault,
			webdav: {} as WebDAVClient,
			remoteBaseDir: '/Vault/',
			syncRecord,
			logger: { info() {}, debug() {}, warn() {}, error() {} },
		}

		const safe = new CleanRecordTask({
			...common,
			localPath: 'healthy/安全记录🌱.md',
			remotePath: 'healthy/安全记录🌱.md',
		})
		const protectedTask = new CleanRecordTask({
			...common,
			localPath: 'blocked/受保护记录📘.md',
			remotePath: 'blocked/受保护记录📘.md',
		})

		const scope = new SyncScope()
		scope.protect('blocked')

		const mergedAll = optimizeTasksForExecution([safe, protectedTask])
		expect(mergedAll).toHaveLength(1)
		expect(scope.allowsTask(mergedAll[0])).toBe(false)

		const filteredThenOptimized = optimizeTasksForExecution(
			[safe, protectedTask].filter((t) => scope.allowsTask(t)),
		)
		expect(filteredThenOptimized).toHaveLength(1)
		expect(scope.allowsTask(filteredThenOptimized[0])).toBe(true)
	})
})
