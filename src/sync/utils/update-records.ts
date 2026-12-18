import type { SyncScope } from '../scope'
import { chunk } from 'es-toolkit/compat'
import type { Vault } from 'obsidian'
import { emitSyncUpdateMtimeProgress } from '~/events'
import {
	isFileSyncRecordModel,
	type FileStatModel,
	type SyncRecordModel,
} from '~/model/sync-record.model'
import type { SyncRecord } from '~/storage/sync-record'
import type { SyncLogger } from '~/sync/log'
import MkdirsRemoteTask from '~/sync/tasks/mkdirs-remote.task'
import type {
	BaseTask,
	SyncReceipt,
	TaskResult,
} from '~/sync/tasks/task.interface'
import { shouldStoreBase } from '~/sync/core/path-classifier'
import { AsyncMutex } from '~/utils/async-lock'
import { isSub } from '~/utils/is-sub'
import { statVaultItem } from '~/utils/stat-vault-item'
import { hashStableLocalFile } from '~/utils/hash-local-file'
import RemoveRemoteRecursivelyTask from '../tasks/remove-remote-recursively.task'

// Hash inputs at or above this size are serialized so batch updates do not spike memory.
const SERIALIZE_LARGE_HASH_AT_BYTES = 2 * 1024 * 1024

type PreparedRecordUpdate =
	| {
			kind: 'move'
			fromLocalPath: string
			localPath: string
			nextRecord: SyncRecordModel
	  }
	| {
			kind: 'removeRecursive'
			localPath: string
	  }
	| {
			kind: 'delete'
			localPath: string
	  }
	| {
			kind: 'set'
			localPath: string
			nextRecord: SyncRecordModel
	  }

async function ensureLocalMergeBase(
	vault: Vault,
	localPath: string,
	expected: FileStatModel,
	largeFileHashMutex: AsyncMutex,
	syncRecord: SyncRecord,
	expectedHash: string,
	signal?: AbortSignal,
): Promise<void> {
	const run = async () => {
		const snapshot = await hashStableLocalFile(
			vault,
			{ ...expected, path: localPath },
			{ signal, capture: true },
		)
		if (!snapshot || snapshot.contentHash !== expectedHash || !snapshot.bytes)
			return
		await syncRecord.storage.storeBase(snapshot.bytes)
	}
	return expected.size >= SERIALIZE_LARGE_HASH_AT_BYTES
		? await largeFileHashMutex.runExclusive(run)
		: await run()
}

export interface UpdateMtimeProgress {
	total: number
	completed: number
}

export function countRecordUpdateOperations(tasks: BaseTask[]): number {
	return tasks.reduce(
		(total, task) =>
			total +
			(task instanceof MkdirsRemoteTask ? task.getAllPaths().length : 1),
		0,
	)
}

/**
 * Updates `SyncRecord` strictly from each task's witnessed `SyncReceipt`
 * (and local directory stats for `mkdir` tasks), never from a post-task remote re-walk.
 */
export async function updateMtimeInRecord(
	vault: Vault,
	syncRecord: SyncRecord,
	tasks: BaseTask[],
	results: TaskResult[],
	batch_size: number,
	logger: SyncLogger,
	progress: UpdateMtimeProgress,
	scope?: SyncScope,
	isCancelled?: () => boolean,
	signal?: AbortSignal,
): Promise<void> {
	if (tasks.length === 0) {
		return
	}

	const operationCount = countRecordUpdateOperations(tasks)
	const tasksNeedingUpdate = tasks
		.map((task, idx) => ({ task, result: results[idx] }))
		.filter(
			(
				item,
			): item is {
				task: BaseTask
				result: Extract<TaskResult, { success: true }>
			} =>
				Boolean(
					item.result?.success &&
					!item.result.skipRecord &&
					(!scope || scope.allowsTask(item.task)),
				),
		)

	if (tasksNeedingUpdate.length === 0) {
		progress.completed += operationCount
		emitSyncUpdateMtimeProgress(progress.total, progress.completed)
		return
	}

	const expandedTasks: Array<{
		task: BaseTask
		localPath: string
		receipt?: SyncReceipt
	}> = []
	let additionalCopies = 0
	for (const { task, result } of tasksNeedingUpdate) {
		if (task instanceof MkdirsRemoteTask) {
			for (const pathInfo of task.getAllPaths()) {
				expandedTasks.push({
					task,
					localPath: pathInfo.localPath,
					receipt: result.receipt,
				})
			}
		} else {
			if (result.receipt?.kind === 'conflict-copy') {
				additionalCopies++
				for (const file of [result.receipt.original, result.receipt.copy]) {
					expandedTasks.push({
						task,
						localPath: file.local.path,
						receipt: { kind: 'synced', ...file },
					})
				}
				continue
			}
			expandedTasks.push({
				task,
				localPath: task.localPath,
				receipt: result.receipt,
			})
		}
	}

	const records = await syncRecord.getRecords()
	const startAt = Date.now()

	const largeFileHashMutex = new AsyncMutex()
	const taskChunks = chunk(expandedTasks, batch_size)
	progress.total += additionalCopies
	progress.completed += operationCount + additionalCopies - expandedTasks.length
	emitSyncUpdateMtimeProgress(progress.total, progress.completed)

	{
		for (const taskChunk of taskChunks) {
			// Persist all already-witnessed receipts even after cancellation so
			// completed tasks are not re-evaluated as conflicts on the next sync.
			const cancelled = isCancelled?.() ?? false
			// Phase 1: prepare mutations using only witnessed receipts + local reads.
			const batch = taskChunk.map(
				async ({
					task,
					localPath,
					receipt,
				}): Promise<PreparedRecordUpdate | null> => {
					try {
						if (scope && !scope.allowsTask(task)) {
							return null
						}

						if (receipt?.kind === 'unverified') {
							if (receipt.movedFromLocalPath) {
								return {
									kind: 'delete',
									localPath: receipt.movedFromLocalPath,
								}
							}
							return null
						}

						if (receipt?.kind === 'deleted') {
							if (
								receipt.recursive ||
								task instanceof RemoveRemoteRecursivelyTask
							) {
								return {
									kind: 'removeRecursive',
									localPath,
								}
							}
							return {
								kind: 'delete',
								localPath,
							}
						}

						if (receipt?.kind === 'synced') {
							const { movedFromLocalPath } = receipt
							let nextRecord: SyncRecordModel
							if (isFileSyncRecordModel(receipt)) {
								const { local, remote, contentHash } = receipt
								const shouldCaptureBase = shouldStoreBase(
									localPath,
									vault.configDir,
								)
								// A move or ETag-only equality check can still need a merge base.
								// A later local edit cannot replace the witnessed digest.
								if (
									!cancelled &&
									shouldCaptureBase &&
									!(await syncRecord.storage.hasBase(contentHash))
								) {
									try {
										await ensureLocalMergeBase(
											vault,
											localPath,
											local,
											largeFileHashMutex,
											syncRecord,
											contentHash,
											signal,
										)
									} catch (error) {
										// Optional snapshot I/O must not discard a witnessed receipt.
										logger.debug(
											'Could not store an optional local merge base',
											localPath,
											error,
										)
									}
								}
								nextRecord = { local, remote, contentHash }
							} else {
								nextRecord = { local: receipt.local, remote: receipt.remote }
							}
							if (movedFromLocalPath) {
								return {
									kind: 'move',
									fromLocalPath: movedFromLocalPath,
									localPath,
									nextRecord,
								}
							}
							return { kind: 'set', localPath, nextRecord }
						}

						// Directory creation tasks (`MkdirRemoteTask`, `MkdirsRemoteTask`, `MkdirLocalTask`)
						const local = await statVaultItem(vault, localPath)
						if (!local || !local.isDir) {
							return null
						}
						return {
							kind: 'set',
							localPath,
							nextRecord: {
								local,
								remote: {
									path: localPath,
									basename: local.basename,
									isDir: true,
									isDeleted: false,
									mtime: local.mtime,
								},
							},
						}
					} catch (e) {
						const normalizedError =
							e instanceof Error ? e : new Error(String(e))
						logger.error(
							'updateMtimeInRecord',
							{
								errorName: normalizedError.name,
								errorMsg: normalizedError.message,
							},
							task.toJSON(),
						)
						return null
					}
				},
			)

			// Phase 2: apply mutations synchronously in exact task execution order.
			const preparedUpdates = await Promise.all(batch)
			for (const update of preparedUpdates) {
				if (!update) continue
				switch (update.kind) {
					case 'move':
						records.delete(update.fromLocalPath)
						records.set(update.localPath, update.nextRecord)
						break
					case 'removeRecursive':
						for (const [k, record] of records) {
							if (
								isSub(update.localPath, k) &&
								(!scope || scope.allowsRecord(k, record))
							) {
								records.delete(k)
							}
						}
						records.delete(update.localPath)
						break
					case 'delete':
						records.delete(update.localPath)
						break
					case 'set':
						records.set(update.localPath, update.nextRecord)
						break
				}
			}

			progress.completed += taskChunk.length
			emitSyncUpdateMtimeProgress(progress.total, progress.completed)
		}
	}
	await syncRecord.setRecords(records)

	logger.debug(`Records saving completed`, {
		recordsSize: records.size,
		elapsedMs: Date.now() - startAt,
	})
}
