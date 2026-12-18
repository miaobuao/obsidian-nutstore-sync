import { parse as bytesParse } from 'bytes-iec'
import {
	exceedsMaxFileSize,
	hasKnownFileSize,
	type StatModel,
} from '~/model/stat.model'
import { hasInvalidChar } from '~/utils/has-invalid-char'
import { isSub } from '~/utils/is-sub'
import remotePathToAbsolute from '~/utils/remote-path-to-absolute'
import { remotePathToLocalPath } from '~/utils/remote-path-to-local-path'
import {
	AddedLocalFileCandidate,
	RemovedRemoteFileCandidate,
	resolveAndAppendMoveTasks,
} from '../core/detect-local-moves'
import { hasFolderContentChanged } from '../core/has-folder-content-changed'
import {
	hasVerifiedFileBaseline,
	isStrongFileEtag,
	compareFileForEquality,
} from '../core/file-equality'
import { evaluateRemoteFileChange, getFileChanges } from '../core/file-changes'
import {
	analyzePathCollisions,
	appendCollisionSkipTasks,
} from '../core/path-collisions'
import {
	collectWalkPaths,
	shouldCreateCleanRecordTask,
} from '../core/record-cleanup'
import MoveRemoteTask from '../tasks/move-remote.task'
import PushTask from '../tasks/push.task'
import { SkipReason } from '../tasks/skipped.task'
import { BaseTask } from '../tasks/task.interface'
import {
	getIgnoredPathsInFolder,
	hasIgnoredInFolder,
	hasOversizedFileInFolder,
} from '../utils/has-ignored-in-folder'
import BaseSyncDecider from './base.decider'
import { SyncDecisionInput } from './sync-decision.interface'

export default class SendOnlySyncDecider extends BaseSyncDecider {
	async decide(): Promise<BaseTask[]> {
		const input = await this.buildDecisionInput()
		return sendOnlyDecider(input, { overrideChanges: false })
	}
}

export class SendOnlyOverrideChangesSyncDecider extends BaseSyncDecider {
	async decide(): Promise<BaseTask[]> {
		const input = await this.buildDecisionInput()
		return sendOnlyDecider(input, { overrideChanges: true })
	}
}

/**
 * Local is the source of truth for paths that exist locally.
 * - local exists, remote missing → Push
 * - both exist, local differs → Push
 * - recorded remote-only paths are removed when remote is unchanged; otherwise preserved
 * - unrecorded remote-only paths are preserved unless overrideChanges is enabled
 * Forbidden: Pull, RemoveLocal, MkdirLocal, ConflictResolve
 */
export async function sendOnlyDecider(
	input: SyncDecisionInput,
	mode: { overrideChanges: boolean },
): Promise<BaseTask[]> {
	const {
		logger,
		settings,
		localStats,
		remoteStats,
		syncRecords,
		remoteBaseDir,
		taskFactory,
	} = input

	let maxFileSize = Infinity
	const maxFileSizeStr = settings.skipLargeFiles.maxSize.trim()
	if (maxFileSizeStr !== '') {
		maxFileSize = bytesParse(maxFileSizeStr, { mode: 'jedec' }) ?? Infinity
	}

	const localStatsFiltered = localStats
		.filter((item) => !item.ignored)
		.map((item) => item.stat)
	const remoteStatsFiltered = remoteStats
		.filter((item) => !item.ignored)
		.map((item) => item.stat)

	const localStatsMap = new Map(
		localStatsFiltered.map((item) => [item.path, item]),
	)
	const remoteStatsMap = new Map(
		remoteStatsFiltered.map((item) => [item.path, item]),
	)
	const mixedPath = new Set([...localStatsMap.keys(), ...remoteStatsMap.keys()])
	const collisions = analyzePathCollisions({
		localStats: localStatsFiltered,
		remoteStats: remoteStatsFiltered,
		allowTypeReplacement: mode.overrideChanges,
	})

	const blockedReplacementRoots = new Set<string>()
	if (mode.overrideChanges) {
		for (const [path, local] of localStatsMap) {
			const remote = remoteStatsMap.get(path)
			if (
				!remote ||
				local.isDir === remote.isDir ||
				collisions.isBlocked(path)
			) {
				continue
			}
			const blocked =
				collisions.coversBlocked(path) ||
				hasInvalidChar(path) ||
				(!local.isDir
					? exceedsMaxFileSize(local, maxFileSize) ||
						hasOversizedFileInFolder(
							remote.path,
							remoteStatsFiltered,
							maxFileSize,
						) ||
						hasIgnoredInFolder(remote.path, remoteStats)
					: !remote.isDir && exceedsMaxFileSize(remote, maxFileSize))
			if (blocked) {
				blockedReplacementRoots.add(path)
			}
		}
	}
	const isBlockedReplacementDescendant = (p: string) => {
		for (const root of blockedReplacementRoots) {
			if (isSub(root, p)) return true
		}
		return false
	}

	const tasks: BaseTask[] = []
	appendCollisionSkipTasks(collisions, input, tasks)
	const removeRemoteFolderTasks: BaseTask[] = []
	const mkdirRemoteTasks: BaseTask[] = []
	const removedMoveCandidates: RemovedRemoteFileCandidate[] = []
	const addedMoveCandidates: AddedLocalFileCandidate[] = []

	const pushLocalFile = (
		p: string,
		local: Extract<StatModel, { isDir: false }>,
		remote?: Extract<StatModel, { isDir: false }>,
	): boolean => {
		const taskOptions = {
			remotePath: p,
			localPath: p,
			remoteBaseDir,
		}
		if (remote && !isStrongFileEtag(remote.etag)) {
			tasks.push(
				taskFactory.createSkippedTask({
					...taskOptions,
					reason: SkipReason.ConflictInSendOnlyMode,
				}),
			)
			return false
		}
		if (
			exceedsMaxFileSize(local, maxFileSize) ||
			(remote !== undefined && exceedsMaxFileSize(remote, maxFileSize))
		) {
			tasks.push(
				taskFactory.createSkippedTask({
					...taskOptions,
					reason: SkipReason.FileTooLarge,
					maxSize: maxFileSize,
					localSize: local.size,
					...(remote !== undefined && hasKnownFileSize(remote)
						? { remoteSize: remote.size }
						: {}),
				}),
			)
			return false
		}
		if (hasInvalidChar(p)) {
			tasks.push(taskFactory.createFilenameErrorTask(taskOptions))
			return false
		}
		tasks.push(
			taskFactory.createPushTask({
				...taskOptions,
				...(remote?.etag ? { expectedRemoteEtag: remote.etag } : {}),
			}),
		)
		return true
	}

	const removeRemoteFile = (
		p: string,
		remote: Extract<StatModel, { isDir: false }>,
	): boolean => {
		const taskOptions = {
			remotePath: p,
			localPath: p,
			remoteBaseDir,
		}
		if (exceedsMaxFileSize(remote, maxFileSize)) {
			tasks.push(
				taskFactory.createSkippedTask({
					...taskOptions,
					reason: SkipReason.FileTooLarge,
					maxSize: maxFileSize,
					...(hasKnownFileSize(remote) ? { remoteSize: remote.size } : {}),
				}),
			)
			return false
		}
		tasks.push(taskFactory.createRemoveRemoteTask(taskOptions))
		return true
	}

	// * sync files
	for (const p of mixedPath) {
		if (collisions.isBlocked(p) || isBlockedReplacementDescendant(p)) {
			continue
		}
		const remote = remoteStatsMap.get(p)
		const local = localStatsMap.get(p)
		const previous = syncRecords.get(p)
		const record =
			previous && hasVerifiedFileBaseline(previous) ? previous : undefined
		const taskOptions = {
			remotePath: p,
			localPath: p,
			remoteBaseDir,
		}
		if (local?.isDir || remote?.isDir) {
			continue
		}

		if (local && remote) {
			if (
				exceedsMaxFileSize(remote, maxFileSize) ||
				exceedsMaxFileSize(local, maxFileSize)
			) {
				tasks.push(
					taskFactory.createSkippedTask({
						...taskOptions,
						reason: SkipReason.FileTooLarge,
						maxSize: maxFileSize,
						...(hasKnownFileSize(remote) ? { remoteSize: remote.size } : {}),
						localSize: local.size,
					}),
				)
				continue
			}
			if (hasInvalidChar(local.path)) {
				tasks.push(taskFactory.createFilenameErrorTask(taskOptions))
				continue
			}
		}

		const comparison =
			local && remote
				? await compareFileForEquality(
						input,
						taskOptions,
						local,
						remote,
						record,
					)
				: undefined
		if (comparison?.equalTask) {
			tasks.push(comparison.equalTask)
			continue
		}
		if (local && remote) {
			if (!record) {
				if (mode.overrideChanges) pushLocalFile(p, local, remote)
				else
					tasks.push(
						taskFactory.createSkippedTask({
							...taskOptions,
							reason: SkipReason.ConflictInSendOnlyMode,
						}),
					)
				continue
			}
			const { localChanged, remoteStatus, remoteChanged } =
				await getFileChanges(
					input,
					local,
					remote,
					record,
					comparison?.localHash,
				)
			if (remoteStatus === 'unverified') {
				if (mode.overrideChanges && localChanged) {
					logger.debug({
						reason: 'override unverified remote baseline with local change',
						localPath: p,
						remotePath: remotePathToAbsolute(remoteBaseDir, p),
					})
					pushLocalFile(p, local, remote)
				} else if (!mode.overrideChanges && localChanged) {
					logger.debug({
						reason: 'local changed against unverified legacy remote — skip',
						localPath: p,
						remotePath: remotePathToAbsolute(remoteBaseDir, p),
					})
					tasks.push(
						taskFactory.createSkippedTask({
							...taskOptions,
							reason: SkipReason.ConflictInSendOnlyMode,
						}),
					)
				}
				continue
			}
			const shouldPush = mode.overrideChanges
				? localChanged || remoteChanged
				: localChanged && !remoteChanged
			if (shouldPush) {
				logger.debug({
					reason: 'both exist, source state changed',
					localPath: p,
					remotePath: remotePathToAbsolute(remoteBaseDir, p),
				})
				pushLocalFile(p, local, remote)
			} else if (localChanged && remoteChanged && !mode.overrideChanges) {
				logger.debug({
					reason: 'both local and remote changed — skip',
					localPath: p,
					remotePath: remotePathToAbsolute(remoteBaseDir, p),
				})
				tasks.push(
					taskFactory.createSkippedTask({
						...taskOptions,
						reason: SkipReason.ConflictInSendOnlyMode,
					}),
				)
			} else if (remoteChanged && !mode.overrideChanges) {
				logger.debug({
					reason: 'preserve remote-side change until override',
					localPath: p,
					remotePath: remotePathToAbsolute(remoteBaseDir, p),
				})
			}
			continue
		}

		if (local && !remote) {
			if (previous && !mode.overrideChanges) {
				logger.debug({
					reason: 'preserve remote deletion until override',
					localPath: p,
					remotePath: remotePathToAbsolute(remoteBaseDir, p),
				})
				continue
			}
			// Local exists, remote missing → push to restore/create remote
			logger.debug({
				reason: 'local exists, remote missing — push',
				localPath: p,
				remotePath: remotePathToAbsolute(remoteBaseDir, p),
			})
			if (exceedsMaxFileSize(local, maxFileSize) || hasInvalidChar(p)) {
				pushLocalFile(p, local)
			} else {
				addedMoveCandidates.push({ path: p, local })
			}
			continue
		}

		if (!local && remote) {
			if (mode.overrideChanges) {
				logger.debug({
					reason: 'remote exists, local missing — remove remote',
					localPath: p,
					remotePath: remotePathToAbsolute(remoteBaseDir, p),
				})
				if (
					record &&
					evaluateRemoteFileChange(remote, record.remote) === 'unchanged' &&
					!exceedsMaxFileSize(remote, maxFileSize)
				) {
					removedMoveCandidates.push({ path: p, remote, record })
				} else {
					removeRemoteFile(p, remote)
				}
				continue
			}
			if (!record) {
				logger.debug({
					reason: 'remote-only without record — preserve remote',
					localPath: p,
					remotePath: remotePathToAbsolute(remoteBaseDir, p),
				})
				if (previous) {
					tasks.push(
						taskFactory.createSkippedTask({
							...taskOptions,
							reason: SkipReason.DeletedLocallyButChangedRemotely,
						}),
					)
				}
				continue
			}
			const remoteStatus = evaluateRemoteFileChange(remote, record.remote)
			if (remoteStatus === 'unchanged') {
				logger.debug({
					reason: 'local deleted, remote unchanged — remove remote',
					localPath: p,
					remotePath: remotePathToAbsolute(remoteBaseDir, p),
				})
				if (exceedsMaxFileSize(remote, maxFileSize)) {
					removeRemoteFile(p, remote)
				} else {
					removedMoveCandidates.push({ path: p, remote, record })
				}
			} else {
				logger.debug({
					reason:
						remoteStatus === 'unverified'
							? 'local deleted, legacy remote unverified — skip to protect remote'
							: 'local deleted, remote changed — skip to protect remote change',
					localPath: p,
					remotePath: remotePathToAbsolute(remoteBaseDir, p),
				})
				tasks.push(
					taskFactory.createSkippedTask({
						...taskOptions,
						reason: SkipReason.DeletedLocallyButChangedRemotely,
					}),
				)
			}
			continue
		}
	}

	await resolveAndAppendMoveTasks(
		input,
		removedMoveCandidates,
		addedMoveCandidates,
		tasks,
	)

	// * clean orphaned records (both local and remote deleted)
	const localAllPaths = collectWalkPaths(localStats)
	const remoteAllPaths = collectWalkPaths(remoteStats)
	for (const [recordPath, record] of syncRecords) {
		if (collisions.isBlocked(recordPath)) {
			continue
		}
		if (
			shouldCreateCleanRecordTask(recordPath, localAllPaths, remoteAllPaths)
		) {
			tasks.push(
				taskFactory.createCleanRecordTask({
					remotePath: recordPath,
					localPath: recordPath,
					remoteBaseDir,
					isDir: record.local.isDir || record.remote.isDir,
				}),
			)
		}
	}

	// * sync folders: remote -> local (override only removes remote folders not in local)
	for (const remote of remoteStatsFiltered) {
		if (!remote.isDir) {
			continue
		}
		const localPath = remotePathToLocalPath(remoteBaseDir, remote.path)
		if (
			collisions.isBlocked(localPath) ||
			isBlockedReplacementDescendant(localPath)
		) {
			continue
		}
		const local = localStatsMap.get(localPath)

		if (local) {
			if (!local.isDir) {
				if (mode.overrideChanges) {
					if (
						collisions.coversBlocked(localPath) ||
						hasOversizedFileInFolder(
							remote.path,
							remoteStatsFiltered,
							maxFileSize,
						)
					) {
						continue
					}
					if (hasIgnoredInFolder(remote.path, remoteStats)) {
						const ignoredPaths = getIgnoredPathsInFolder(
							remote.path,
							remoteStats,
						)
						logger.debug({
							reason:
								'skip replacing remote folder with local file (contains ignored items)',
							remotePath: remotePathToAbsolute(remoteBaseDir, remote.path),
							localPath,
							ignoredPaths,
						})
						tasks.push(
							taskFactory.createSkippedTask({
								localPath,
								remotePath: remote.path,
								remoteBaseDir,
								isDir: true,
								reason: SkipReason.FolderContainsIgnoredItems,
								ignoredPaths,
							}),
						)
						continue
					}
					logger.debug({
						reason: 'replace remote folder with local file',
						remotePath: remotePathToAbsolute(remoteBaseDir, remote.path),
						localPath,
					})
					if (pushLocalFile(localPath, local)) {
						removeRemoteFolderTasks.push(
							taskFactory.createRemoveRemoteTask({
								localPath: remote.path,
								remotePath: remote.path,
								remoteBaseDir,
								isDir: true,
							}),
						)
					}
					continue
				}
				continue
			}
		} else {
			if (
				collisions.coversBlocked(localPath) ||
				hasOversizedFileInFolder(remote.path, remoteStatsFiltered, maxFileSize)
			) {
				continue
			}
			if (mode.overrideChanges) {
				if (hasIgnoredInFolder(remote.path, remoteStats)) {
					const ignoredPaths = getIgnoredPathsInFolder(remote.path, remoteStats)
					logger.debug({
						reason: 'skip removing remote folder (contains ignored items)',
						remotePath: remotePathToAbsolute(remoteBaseDir, remote.path),
						localPath,
						ignoredPaths,
					})
					tasks.push(
						taskFactory.createSkippedTask({
							localPath,
							remotePath: remote.path,
							remoteBaseDir,
							isDir: true,
							reason: SkipReason.FolderContainsIgnoredItems,
							ignoredPaths,
						}),
					)
					continue
				}
				logger.debug({
					reason: 'remote folder missing locally — remove remote',
					remotePath: remotePathToAbsolute(remoteBaseDir, remote.path),
					localPath,
				})
				removeRemoteFolderTasks.push(
					taskFactory.createRemoveRemoteTask({
						localPath: remote.path,
						remotePath: remote.path,
						remoteBaseDir,
						isDir: true,
					}),
				)
				continue
			}
			const folderRecord = syncRecords.get(localPath)
			if (!folderRecord) {
				logger.debug({
					reason:
						'remote folder missing locally without record — preserve remote',
					remotePath: remotePathToAbsolute(remoteBaseDir, remote.path),
					localPath,
				})
				continue
			}
			const remoteFolderChanged = hasFolderContentChanged(
				remote.path,
				remoteStatsFiltered,
				syncRecords,
				'remote',
			)
			if (!remoteFolderChanged) {
				if (hasIgnoredInFolder(remote.path, remoteStats)) {
					const ignoredPaths = getIgnoredPathsInFolder(remote.path, remoteStats)
					logger.debug({
						reason: 'skip removing remote folder (contains ignored items)',
						remotePath: remotePathToAbsolute(remoteBaseDir, remote.path),
						localPath,
						ignoredPaths,
					})
					tasks.push(
						taskFactory.createSkippedTask({
							localPath,
							remotePath: remote.path,
							remoteBaseDir,
							isDir: true,
							reason: SkipReason.FolderContainsIgnoredItems,
							ignoredPaths,
						}),
					)
					continue
				}
				logger.debug({
					reason:
						'local folder deleted, remote folder unchanged — remove remote',
					remotePath: remotePathToAbsolute(remoteBaseDir, remote.path),
					localPath,
				})
				removeRemoteFolderTasks.push(
					taskFactory.createRemoveRemoteTask({
						localPath: remote.path,
						remotePath: remote.path,
						remoteBaseDir,
						isDir: true,
					}),
				)
			} else {
				logger.debug({
					reason:
						'local folder deleted, remote folder changed — skip to protect remote change',
					remotePath: remotePathToAbsolute(remoteBaseDir, remote.path),
					localPath,
				})
				tasks.push(
					taskFactory.createSkippedTask({
						localPath,
						remotePath: remote.path,
						remoteBaseDir,
						isDir: true,
						reason: SkipReason.DeletedLocallyButChangedRemotely,
					}),
				)
			}
		}
	}

	// * sync folders: local -> remote (create remote folders for local ones)
	for (const local of localStatsFiltered) {
		if (!local.isDir) {
			continue
		}
		if (
			collisions.isBlocked(local.path) ||
			isBlockedReplacementDescendant(local.path)
		) {
			continue
		}
		const remote = remoteStatsMap.get(local.path)

		if (!remote) {
			const folderRecord = syncRecords.get(local.path)
			const hasPendingDescendantWrite = tasks.some(
				(task) =>
					(task instanceof PushTask || task instanceof MoveRemoteTask) &&
					isSub(local.path, task.localPath),
			)
			if (folderRecord && !mode.overrideChanges && !hasPendingDescendantWrite) {
				logger.debug({
					reason: 'preserve remote folder deletion until override',
					localPath: local.path,
					remotePath: remotePathToAbsolute(remoteBaseDir, local.path),
				})
				continue
			}
			logger.debug({
				reason: 'local folder missing remotely — mkdir remote',
				localPath: local.path,
				remotePath: remotePathToAbsolute(remoteBaseDir, local.path),
			})
			if (hasInvalidChar(local.path)) {
				tasks.push(
					taskFactory.createFilenameErrorTask({
						localPath: local.path,
						remotePath: local.path,
						remoteBaseDir,
					}),
				)
			} else {
				mkdirRemoteTasks.push(
					taskFactory.createMkdirRemoteTask({
						localPath: local.path,
						remotePath: local.path,
						remoteBaseDir,
					}),
				)
			}
		} else {
			if (!remote.isDir) {
				if (mode.overrideChanges) {
					if (collisions.coversBlocked(local.path)) {
						continue
					}
					logger.debug({
						reason: 'replace remote file with local folder',
						localPath: local.path,
						remotePath: remotePathToAbsolute(remoteBaseDir, local.path),
					})
					if (exceedsMaxFileSize(remote, maxFileSize)) {
						tasks.push(
							taskFactory.createSkippedTask({
								localPath: local.path,
								remotePath: local.path,
								remoteBaseDir,
								reason: SkipReason.FileTooLarge,
								maxSize: maxFileSize,
								...(hasKnownFileSize(remote)
									? { remoteSize: remote.size }
									: {}),
							}),
						)
						continue
					}
					if (hasInvalidChar(local.path)) {
						tasks.push(
							taskFactory.createFilenameErrorTask({
								localPath: local.path,
								remotePath: local.path,
								remoteBaseDir,
							}),
						)
					} else {
						removeRemoteFolderTasks.push(
							taskFactory.createRemoveRemoteTask({
								localPath: local.path,
								remotePath: local.path,
								remoteBaseDir,
							}),
						)
						mkdirRemoteTasks.push(
							taskFactory.createMkdirRemoteTask({
								localPath: local.path,
								remotePath: local.path,
								remoteBaseDir,
							}),
						)
					}
					continue
				}
				continue
			}
		}
	}

	removeRemoteFolderTasks.sort(
		(a, b) => b.remotePath.length - a.remotePath.length,
	)
	const allFolderTasks = [...removeRemoteFolderTasks, ...mkdirRemoteTasks]

	tasks.splice(0, 0, ...allFolderTasks)

	return tasks
}
