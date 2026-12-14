import { chunk } from 'es-toolkit/compat'
import { Notice, Platform, Vault, moment, normalizePath } from 'obsidian'
import { dirname } from 'path-browserify'
import { Subscription } from 'rxjs'
import { WebDAVClient } from 'webdav'
import DeleteConfirmModal from '~/components/DeleteConfirmModal'
import TaskListConfirmModal from '~/components/TaskListConfirmModal'
import {
	emitEndSync,
	emitPreparingSync,
	emitStartSync,
	emitSyncCancelled,
	emitSyncError,
	emitSyncPreparationProgress,
	emitSyncProgress,
	onCancelSync,
	type SyncPreparationProgress,
} from '~/events'
import IFileSystem from '~/fs/fs.interface'
import { LocalVaultFileSystem } from '~/fs/local-vault'
import { NutstoreFileSystem } from '~/fs/nutstore'
import i18n from '~/i18n'
import { closeModalOnAbort } from '~/modules/modal-lifetime'
import { MAX_MOBILE_HASH_BYTES } from '~/model/sync-record.model'
import { SyncPolicy, type NutstoreSettings } from '~/settings'
import { SyncRecord } from '~/storage/sync-record'
import { SyncLocalState } from '~/storage/sync-state'
import {
	createSyncLogger,
	formatSyncLogPrefix,
	type SyncLogger,
} from '~/sync/log'
import { isAbortError } from '~/utils/abort'
import { computeEffectiveFilterRulesFromParts } from '~/utils/config-dir-rules'
import { describeSyncError } from '~/utils/describe-sync-error'
import getTaskName from '~/utils/get-task-name'
import { is503Error } from '~/utils/is-503-error'
import { isSub } from '~/utils/is-sub'
import {
	getNutstoreDavEndpoint,
	getNutstoreNsdavEndpoint,
} from '~/utils/nutstore-endpoints'
import { extractHttpStatus } from '~/utils/nutstore-dav-error'
import { statVaultItem } from '~/utils/stat-vault-item'
import { stdRemotePath } from '~/utils/std-remote-path'
import NutstorePlugin from '..'
import { getPathCollisionKey } from './core/path-collisions'
import ReceiveOnlySyncDecider, {
	ReceiveOnlyRevertLocalChangesSyncDecider,
} from './decision/receive-only.decider'
import SendOnlySyncDecider, {
	SendOnlyOverrideChangesSyncDecider,
} from './decision/send-only.decider'
import TwoWaySyncDecider from './decision/two-way.decider'
import { SyncScope } from './scope'
import CleanRecordTask from './tasks/clean-record.task'
import ConflictResolveTask, {
	ConflictStrategy,
} from './tasks/conflict-resolve.task'
import MkdirLocalTask from './tasks/mkdir-local.task'
import MkdirRemoteTask from './tasks/mkdir-remote.task'
import MoveRemoteTask from './tasks/move-remote.task'
import NoopTask from './tasks/noop.task'
import PullTask from './tasks/pull.task'
import PushTask from './tasks/push.task'
import RemoveLocalTask from './tasks/remove-local.task'
import RemoveRemoteRecursivelyTask from './tasks/remove-remote-recursively.task'
import RemoveRemoteTask from './tasks/remove-remote.task'
import SkippedTask from './tasks/skipped.task'
import { BaseTask, TaskError, TaskResult } from './tasks/task.interface'
import { optimizeTasksForExecution } from './utils/optimize-tasks'
import {
	countRecordUpdateOperations,
	updateMtimeInRecord as updateMtimeInRecordUtil,
	type UpdateMtimeProgress,
} from './utils/update-records'

export enum SyncStartMode {
	MANUAL_SYNC = 'manual_sync',
	AUTO_SYNC = 'auto_sync',
}

class SyncCancelledError extends Error {
	constructor() {
		super(i18n.t('sync.cancelled'))
		this.name = 'SyncCancelledError'
	}
}

export interface SyncStartResult {
	/** The scan reached a normal outcome, including a run with no tasks. */
	completed: boolean
	/** Tasks that failed to produce a witnessed, verified outcome. */
	failedCount: number
	/** At least one task was dispatched, even if all of them failed. */
	ranTasks: boolean
	shouldReloadSettings: boolean
	/** Remote requests rejected by a rate limit may resume after this time. */
	rateLimitedUntil?: number
}

const REMOTE_RATE_LIMIT_COOLDOWN_MS = 60_000
const MAX_503_RETRIES = 3

export class NutstoreSync {
	remoteFs: IFileSystem
	localFS: IFileSystem
	scope = new SyncScope()
	readonly localState: SyncLocalState
	private readonly syncRecord: SyncRecord
	private readonly endpoint: string
	readonly settings: NutstoreSettings
	remoteRootExists?: boolean
	private cancelled = false
	get isCancelled() {
		return this.cancelled || this.options.signal?.aborted === true
	}
	set isCancelled(value: boolean) {
		this.cancelled = value
	}
	private preparationProgressEnabled = false

	private emitPreparationProgress(progress: SyncPreparationProgress): void {
		if (this.preparationProgressEnabled && !this.isCancelled) {
			emitSyncPreparationProgress(progress)
		}
	}

	private throwIfCancelled(): void {
		if (this.isCancelled) {
			throw new SyncCancelledError()
		}
	}

	private subscriptions: Subscription[] = []
	private currentLogPrefix = '[[Sync]]'
	private currentLogger: SyncLogger = createSyncLogger(this.currentLogPrefix)

	constructor(
		private plugin: NutstorePlugin,
		private options: {
			vault: Vault
			/** Local checkpoints can finish after cancellation of an individual run. */
			stateVault: Vault
			token: string
			remoteAccountId: string
			remoteBaseDir: string
			webdav: WebDAVClient
			settings?: NutstoreSettings
			signal?: AbortSignal
			/** Per-run selection, never written to plugin settings. */
			conflictStrategy?: ConflictStrategy
		},
	) {
		this.options = Object.freeze(this.options)
		this.scope = new SyncScope([], options.vault.configDir)
		this.settings = options.settings ?? plugin.settings
		this.endpoint = getNutstoreDavEndpoint(this.settings)
		this.localState = new SyncLocalState(
			options.stateVault,
			options.remoteAccountId,
			this.endpoint,
			options.remoteBaseDir,
		)
		this.syncRecord = new SyncRecord(this.localState)
		const filterRules = computeEffectiveFilterRulesFromParts(
			options.vault.configDir,
			this.settings.configDirSyncMode,
			this.settings.filterRules,
		)
		this.remoteFs = new NutstoreFileSystem({
			...this.options,
			settings: this.settings,
			localState: this.localState,
			filterRules,
			onTraversalProgress: (traversal) => {
				this.emitPreparationProgress({
					phase:
						traversal.phase === 'complete' ? 'analyzing' : 'traversingRemote',
					traversal,
				})
			},
			throwIfCancelled: () => this.throwIfCancelled(),
		})
		this.localFS = new LocalVaultFileSystem({
			vault: this.options.vault,
			filterRules,
		})
		this.subscriptions.push(
			onCancelSync().subscribe(() => {
				this.isCancelled = true
			}),
		)
	}

	async start({
		mode,
		syncPolicy = this.plugin.localSettings.syncPolicy,
	}: {
		mode: SyncStartMode
		syncPolicy?: SyncPolicy
	}): Promise<SyncStartResult> {
		this.currentLogPrefix = formatSyncLogPrefix({
			mode,
			policy: syncPolicy,
		})
		this.currentLogger = createSyncLogger(this.currentLogPrefix)
		const showNotice = mode === SyncStartMode.MANUAL_SYNC
		// Every run starts here, so each later outcome event closes a started run.
		emitPreparingSync({ showNotice })
		try {
			for (;;) {
				const result = await this.runPlan(mode, syncPolicy)
				if (result) return result
				this.throwIfCancelled()
				if (showNotice) this.plugin.sync.progress.showProgressModal()
			}
		} catch (error) {
			const rateLimitedUntil = is503Error(error)
				? Date.now() + REMOTE_RATE_LIMIT_COOLDOWN_MS
				: undefined
			if (
				this.isCancelled ||
				error instanceof SyncCancelledError ||
				isAbortError(error)
			) {
				emitSyncCancelled()
				this.logger.info('Sync cancelled')
			} else {
				emitSyncError(error as Error)
				this.logger.error('Sync error:', error)
			}
			return {
				completed: false,
				failedCount: 0,
				ranTasks: false,
				shouldReloadSettings: false,
				rateLimitedUntil,
			}
		} finally {
			this.preparationProgressEnabled = false
			this.currentLogPrefix = '[[Sync]]'
			this.currentLogger = createSyncLogger(this.currentLogPrefix)
			this.subscriptions.forEach((sub) => sub.unsubscribe())
		}
	}

	/** An undefined result means the root appeared and the plan must be rebuilt. */
	private async runPlan(
		mode: SyncStartMode,
		syncPolicy: SyncPolicy,
	): Promise<SyncStartResult | undefined> {
		const showNotice = mode === SyncStartMode.MANUAL_SYNC
		this.throwIfCancelled()
		this.preparationProgressEnabled = showNotice

		const settings = this.settings
		const webdav = this.webdav
		const remoteBaseDir = stdRemotePath(this.options.remoteBaseDir)
		this.logger.info('[Sync] Endpoint:', {
			loginMode: settings.loginMode,
			dav: getNutstoreDavEndpoint(settings),
			nsdav: getNutstoreNsdavEndpoint(settings),
			remoteBaseDir,
		})
		const syncRecord = this.syncRecord
		// The probe is read-only, so an unavailable remote can fail before
		// spending time on the local snapshot.
		this.throwIfCancelled()
		this.emitPreparationProgress({ phase: 'checkingRemote' })
		this.remoteRootExists = await webdav.exists(remoteBaseDir)
		if (!this.remoteRootExists) await this.localState.traversal.clear()

		// Validate the entire local snapshot before creating directories or resetting records.
		const localStats = await this.localFS.walk()
		this.scope =
			this.localFS instanceof LocalVaultFileSystem
				? this.localFS.scope
				: new SyncScope([], this.vault.configDir)
		this.scope.observe(localStats)
		for (const issue of this.scope.issues) {
			this.logger.warn(
				'Subtree unavailable:',
				issue.path,
				issue.operation,
				issue.cause,
			)
		}
		this.throwIfCancelled()

		this.emitPreparationProgress({ phase: 'loadingState' })
		const decider = (() => {
			switch (syncPolicy) {
				case SyncPolicy.SendOnly:
					return new SendOnlySyncDecider(this, syncRecord, localStats)
				case SyncPolicy.SendOnlyOverrideChanges:
					return new SendOnlyOverrideChangesSyncDecider(
						this,
						syncRecord,
						localStats,
					)
				case SyncPolicy.ReceiveOnly:
					return new ReceiveOnlySyncDecider(this, syncRecord, localStats)
				case SyncPolicy.ReceiveOnlyRevertLocalChanges:
					return new ReceiveOnlyRevertLocalChangesSyncDecider(
						this,
						syncRecord,
						localStats,
					)
				case SyncPolicy.TwoWay:
				default:
					return new TwoWaySyncDecider(this, syncRecord, localStats)
			}
		})()
		this.emitPreparationProgress({ phase: 'analyzing' })
		const tasks = (await decider.decide()).filter((task) =>
			this.scope.allowsTask(task),
		)
		this.throwIfCancelled()

		this.logger.info('[Sync] Decision:', {
			push: tasks.filter((t) => t instanceof PushTask).length,
			pull: tasks.filter((t) => t instanceof PullTask).length,
			moveRemote: tasks.filter((t) => t instanceof MoveRemoteTask).length,
			conflict: tasks.filter((t) => t instanceof ConflictResolveTask).length,
			mkdirRemote: tasks.filter((t) => t instanceof MkdirRemoteTask).length,
			mkdirLocal: tasks.filter((t) => t instanceof MkdirLocalTask).length,
			removeLocal: tasks.filter((t) => t instanceof RemoveLocalTask).length,
			removeRemote: tasks.filter((t) => t instanceof RemoveRemoteTask).length,
			noop: tasks.filter((t) => t instanceof NoopTask).length,
			skipped: tasks.filter((t) => t instanceof SkippedTask).length,
			total: tasks.length,
		})

		if (tasks.length === 0) {
			if (!(await this.validateRemoteRoot(false))) return undefined
			emitEndSync({
				showNotice,
				failedCount: 0,
				scanIssues: this.scope.issues,
			})
			return {
				completed: true,
				failedCount: 0,
				ranTasks: false,
				shouldReloadSettings: false,
			}
		}

		const noopTasks = tasks.filter((t) => t instanceof NoopTask)
		const skippedTasks = tasks.filter((t) => t instanceof SkippedTask)
		let confirmedTasks = tasks.filter(
			(t) => !(t instanceof NoopTask || t instanceof SkippedTask),
		)

		const firstTaskIdxNeedingConfirmation = confirmedTasks.findIndex(
			(t) => !(t instanceof CleanRecordTask),
		)

		if (this.isCancelled) {
			emitSyncCancelled()
			return {
				completed: false,
				failedCount: 0,
				ranTasks: false,
				shouldReloadSettings: false,
			}
		}

		let cancelledMoveSources = new Set<string>()
		const cancelledLocalDeletes = new Set<string>()
		if (
			showNotice &&
			this.settings.confirmBeforeSync &&
			firstTaskIdxNeedingConfirmation > -1
		) {
			const initialMoveTasks = confirmedTasks.filter(
				(t): t is MoveRemoteTask => t instanceof MoveRemoteTask,
			)
			const initialRemoveLocalTasks = confirmedTasks.filter(
				(t): t is RemoveLocalTask => t instanceof RemoveLocalTask,
			)
			this.plugin.sync.progress.closeProgressModal()
			const confirmExec = await closeModalOnAbort(
				new TaskListConfirmModal(this.app, confirmedTasks),
				this.options.signal,
			).openAndWait()
			if (confirmExec.confirm) {
				confirmedTasks = confirmExec.tasks
				const retainedTasks = new Set(confirmedTasks)
				cancelledMoveSources = new Set(
					initialMoveTasks
						.filter((task) => !retainedTasks.has(task))
						.map((task) => task.fromLocalPath),
				)
				for (const task of initialRemoveLocalTasks) {
					if (!retainedTasks.has(task)) {
						cancelledLocalDeletes.add(task.localPath)
					}
				}
				this.plugin.sync.progress.showProgressModal()
			} else {
				emitSyncCancelled()
				return {
					completed: false,
					failedCount: 0,
					ranTasks: false,
					shouldReloadSettings: false,
				}
			}
		}

		// Check for RemoveLocalTask during auto-sync and ask for confirmation
		if (
			mode === SyncStartMode.AUTO_SYNC &&
			this.settings.confirmBeforeDeleteInAutoSync
		) {
			const removeLocalTasks = confirmedTasks.filter(
				(t) => t instanceof RemoveLocalTask,
			)
			if (removeLocalTasks.length > 0) {
				new Notice(i18n.t('deleteConfirm.warningNotice'), 3000)
				const { tasksToDelete, tasksToReupload } = await closeModalOnAbort(
					new DeleteConfirmModal(this.app, removeLocalTasks),
					this.options.signal,
				).openAndWait()

				// Create corresponding Push/Mkdir tasks for each task to reupload
				const reuploadMap = new Map<
					RemoveLocalTask,
					PushTask | MkdirRemoteTask
				>()
				const mkdirTasksMap = new Map<string, MkdirRemoteTask>()
				const pushTasks: PushTask[] = []
				// Cache paths that we've confirmed exist remotely
				const remoteExistsCache = new Set<string>()

				/**
				 * Helper function to mark a path and all its parents as existing
				 */
				const markPathAndParentsAsExisting = (remotePath: string) => {
					let current = remotePath
					while (
						current &&
						current !== '.' &&
						current !== '' &&
						current !== '/'
					) {
						if (remoteExistsCache.has(current)) {
							break // Already marked, all parents must be marked too
						}
						remoteExistsCache.add(current)
						current = stdRemotePath(dirname(current))
					}
				}

				/**
				 * Helper function to ensure parent directory exists or create mkdir task
				 */
				const ensureParentDir = async (
					localPath: string,
					remotePath: string,
				) => {
					const parentLocalPath = normalizePath(dirname(localPath))
					const parentRemotePath = stdRemotePath(dirname(remotePath))

					// Root path or vault root, no need to check
					if (
						parentLocalPath === '.' ||
						parentLocalPath === '' ||
						parentLocalPath === '/'
					) {
						return
					}

					// Already collected in new tasks, no need to check remote
					if (mkdirTasksMap.has(parentRemotePath)) {
						return
					}

					// Check if already exists in original tasks (from decider)
					const existsInOriginalTasks = tasks.some(
						(t) =>
							t instanceof MkdirRemoteTask &&
							stdRemotePath(t.remotePath) === parentRemotePath,
					)
					if (existsInOriginalTasks) {
						return
					}

					// Already exists in confirmed tasks, no need to check remote
					const existsInConfirmedTasks = confirmedTasks.some(
						(t) =>
							t instanceof MkdirRemoteTask &&
							stdRemotePath(t.remotePath) === parentRemotePath,
					)
					if (existsInConfirmedTasks) {
						return
					}

					// Already confirmed to exist remotely
					if (remoteExistsCache.has(parentRemotePath)) {
						return
					}

					// Check if parent directory exists remotely using webdav.stat
					try {
						await webdav.stat(parentRemotePath)
						// Directory exists, mark it and all parents as existing
						markPathAndParentsAsExisting(parentRemotePath)
					} catch (e) {
						this.logger.error(e)
						// Directory doesn't exist, create mkdir task
						// No need to check parent's parent since createDirectory uses recursive: true
						const mkdirTask = new MkdirRemoteTask({
							vault: this.vault,
							webdav: webdav,
							remoteBaseDir: this.remoteBaseDir,
							remotePath: parentRemotePath,
							localPath: parentLocalPath,
							syncRecord: syncRecord,
							logger: this.logger,
						})
						mkdirTasksMap.set(parentRemotePath, mkdirTask)
					}
				}

				const isReceiveOnly =
					syncPolicy === SyncPolicy.ReceiveOnly ||
					syncPolicy === SyncPolicy.ReceiveOnlyRevertLocalChanges

				if (!isReceiveOnly) {
					for (const task of tasksToReupload) {
						const stat = await statVaultItem(this.vault, task.localPath)
						if (!stat) {
							// File doesn't exist, skip
							continue
						}

						// Ensure parent directory exists
						await ensureParentDir(task.localPath, task.remotePath)

						if (stat.isDir) {
							// Directory → MkdirRemoteTask
							const mkdirTask = new MkdirRemoteTask(task.options)
							reuploadMap.set(task, mkdirTask)
							mkdirTasksMap.set(stdRemotePath(task.remotePath), mkdirTask)
						} else {
							// File → PushTask
							const pushTask = new PushTask(task.options)
							reuploadMap.set(task, pushTask)
							pushTasks.push(pushTask)
						}
					}
				}

				const mkdirTasks = Array.from(mkdirTasksMap.values())

				// Create set of tasks to delete
				const deleteTaskSet = new Set(tasksToDelete)

				// Remove parent directory delete tasks for reupload files
				// If we reupload /a/b/c/file.png, we shouldn't delete /a, /a/b, or /a/b/c
				for (const reuploadTask of tasksToReupload) {
					let currentPath = normalizePath(reuploadTask.localPath)
					// Check all parent paths
					while (
						currentPath &&
						currentPath !== '.' &&
						currentPath !== '' &&
						currentPath !== '/'
					) {
						currentPath = normalizePath(dirname(currentPath))
						if (
							currentPath === '.' ||
							currentPath === '' ||
							currentPath === '/'
						) {
							break
						}
						// Find and remove parent directory delete tasks
						for (const deleteTask of deleteTaskSet) {
							if (deleteTask.localPath === currentPath) {
								deleteTaskSet.delete(deleteTask)
								break
							}
						}
					}
				}

				// Replace task list, putting mkdir tasks first
				for (const removeTask of removeLocalTasks) {
					if (!deleteTaskSet.has(removeTask)) {
						cancelledLocalDeletes.add(removeTask.localPath)
					}
				}

				const otherTasks: BaseTask[] = []
				const deleteTasks: RemoveLocalTask[] = []

				for (const t of confirmedTasks) {
					if (!(t instanceof RemoveLocalTask)) {
						otherTasks.push(t)
						continue
					}
					// If in delete list, keep RemoveLocalTask
					if (deleteTaskSet.has(t)) {
						deleteTasks.push(t)
						continue
					}
					// If in reupload list, already in mkdirTasks/pushTasks
					// If not in any list (user cancelled), skip
				}

				// Reassemble task list: mkdir → other tasks → push → delete
				confirmedTasks = [
					...mkdirTasks,
					...otherTasks,
					...pushTasks,
					...deleteTasks,
				]
			}
		}

		const confirmedTasksUniq = Array.from(
			new Set([...confirmedTasks, ...noopTasks, ...skippedTasks]),
		)

		const optimizedTasks = optimizeTasksForExecution(confirmedTasksUniq, {
			cancelledMoveSources,
			cancelledLocalDeletes,
		}).filter((task) => this.scope.allowsTask(task))

		if (confirmedTasks.length > 500 && Platform.isDesktopApp) {
			new Notice(i18n.t('sync.suggestUseClientForManyTasks'), 5000)
		}

		const totalDisplayableTasks = optimizedTasks.filter(
			(t) => !(t instanceof NoopTask || t instanceof CleanRecordTask),
		)
		this.throwIfCancelled()
		const hasMutations = optimizedTasks.some(
			(task) =>
				!(
					task instanceof NoopTask ||
					task instanceof SkippedTask ||
					task instanceof CleanRecordTask
				),
		)
		if (!(await this.validateRemoteRoot(hasMutations))) return undefined
		this.throwIfCancelled()

		// Use scan metadata without reading file contents into mobile memory.
		const largeLocalPaths = new Set(
			Platform.isMobile
				? localStats
						.filter(
							({ stat }) =>
								!stat.isDir && (stat.size ?? 0) > MAX_MOBILE_HASH_BYTES,
						)
						.map(({ stat }) => stat.path)
				: [],
		)

		// Emit start sync event after all confirmations are done
		emitStartSync({ showNotice })
		const progress = {
			total: totalDisplayableTasks.length,
			completedCount: 0,
		}
		if (progress.total > 0) {
			emitSyncProgress({
				...progress,
				running: null,
				hasLargeUploads: totalDisplayableTasks.some(
					(task) =>
						task instanceof PushTask && largeLocalPaths.has(task.localPath),
				),
			})
		}
		const chunkSize = 200
		const taskChunks = chunk(optimizedTasks, chunkSize)
		const allTasksResult: TaskResult[] = []
		let shouldReloadSettings = false
		const updateMtimeProgress: UpdateMtimeProgress = {
			total: countRecordUpdateOperations(optimizedTasks),
			completed: 0,
		}
		const failedMoveSources = new Set<string>()
		const failedLocalDeleteCollisionKeys = new Set<string>()

		for (const taskChunk of taskChunks) {
			const chunkResult = await this.execTasks(
				taskChunk,
				progress,
				failedMoveSources,
				failedLocalDeleteCollisionKeys,
			)
			allTasksResult.push(...chunkResult)
			shouldReloadSettings ||= taskChunk.some((task, index) =>
				this.didTaskReloadPluginSettings(task, chunkResult[index]),
			)
			await this.updateMtimeInRecord(
				taskChunk,
				chunkResult,
				updateMtimeProgress,
			)

			if (this.isCancelled) {
				break
			}
		}

		const failedCount = allTasksResult.filter((r) => !r.success).length
		const has503Failure = allTasksResult.some(
			(r) => !r.success && is503Error(r.error),
		)
		const rateLimitedUntil = has503Failure
			? Date.now() + REMOTE_RATE_LIMIT_COOLDOWN_MS
			: undefined

		if (this.isCancelled) {
			emitSyncCancelled()
			return {
				completed: false,
				failedCount,
				ranTasks: allTasksResult.length > 0,
				shouldReloadSettings,
				rateLimitedUntil,
			}
		}

		const conflictCopyCount = allTasksResult.filter(
			(r) => r.success && r.receipt?.kind === 'conflict-copy',
		).length
		this.logger.info(
			`[Sync] Completed: ${allTasksResult.length - failedCount} success, ${failedCount} failed`,
		)
		if (failedCount > 0) {
			this.logger.debug(
				'[Sync] Failed tasks',
				allTasksResult.flatMap((result, index) =>
					result.success
						? []
						: [
								{
									path: optimizedTasks[index].localPath,
									error: describeSyncError(result.error),
								},
							],
				),
			)
		}

		emitEndSync({
			failedCount,
			showNotice,
			scanIssues: this.scope.issues,
			conflictCopyCount,
		})
		return {
			completed: true,
			failedCount,
			ranTasks: true,
			shouldReloadSettings,
			rateLimitedUntil,
		}
	}

	private async validateRemoteRoot(hasMutations: boolean): Promise<boolean> {
		if (this.remoteRootExists) return true
		this.throwIfCancelled()
		const webdav = this.webdav
		const root = stdRemotePath(this.remoteBaseDir)
		if (await webdav.exists(root)) return false
		if (hasMutations) {
			const parent = dirname(root)
			if (parent !== '/')
				await webdav.createDirectory(stdRemotePath(parent), { recursive: true })
			try {
				// A non-recursive MKCOL must fail if the root already exists.
				await webdav.createDirectory(root)
			} catch (error) {
				if (extractHttpStatus(error) === 405 && (await webdav.exists(root)))
					return false
				throw error
			}
		}
		this.throwIfCancelled()
		// This plan was made against an empty remote. Retire only the records
		// it had authority over, once its missing-root assumption is verified.
		const records = await this.syncRecord.getRecords()
		const retained = new Map(
			[...records].filter(
				([path, record]) => !this.scope.allowsRecord(path, record),
			),
		)
		if (retained.size !== records.size)
			await this.syncRecord.setRecords(retained)
		return true
	}

	private didTaskReloadPluginSettings(task: BaseTask, result?: TaskResult) {
		if (!result?.success || !this.isPluginSettingsPath(task.localPath)) {
			return false
		}

		if (task instanceof PullTask || task instanceof RemoveLocalTask) {
			return true
		}

		if (task instanceof ConflictResolveTask) {
			return task.options.strategy !== ConflictStrategy.LocalPriority
		}

		return false
	}

	private isPluginSettingsPath(localPath: string) {
		const pluginDir = normalizePath(
			`${this.vault.configDir}/plugins/${this.plugin.manifest.id}`,
		)
		return localPath === `${pluginDir}/data.json`
	}

	/** `progress` counts displayable tasks across chunks; advanced in place. */
	private async execTasks(
		tasks: BaseTask[],
		progress: { total: number; completedCount: number },
		failedMoveSources: Set<string>,
		failedLocalDeleteCollisionKeys: Set<string>,
	) {
		const res: TaskResult[] = []
		// Filter out NoopTask and CleanRecordTask from total count for progress display
		const tasksToDisplay = tasks.filter(
			(t) => !(t instanceof NoopTask || t instanceof CleanRecordTask),
		)

		this.logger.debug(`Starting to execute sync tasks`, {
			totalTasks: tasks.length,
			displayedTasks: tasksToDisplay.length,
			totalDisplayableTasks: progress.total,
			alreadyCompleted: progress.completedCount,
		})

		for (let i = 0; i < tasks.length; ++i) {
			const task = tasks[i]
			if (this.isCancelled) {
				break
			}

			const isDisplayable = !(
				task instanceof NoopTask || task instanceof CleanRecordTask
			)

			this.logger.debug(
				`Executing task [${i + 1}/${tasks.length}] ${task.localPath}`,
				{
					taskName: getTaskName(task),
					taskPath: task.localPath,
				},
			)

			if (isDisplayable) emitSyncProgress({ ...progress, running: task })

			let taskResult: TaskResult
			if (
				(task instanceof RemoveRemoteTask ||
					task instanceof RemoveRemoteRecursivelyTask) &&
				[...failedMoveSources].some(
					(src) => src === task.localPath || isSub(task.localPath, src),
				)
			) {
				this.logger.warn(
					`[Sync] Skipping remote removal of ${task.localPath} because a preceding move from this path failed`,
				)
				taskResult = {
					success: false,
					skipRecord: true,
					error: new TaskError(
						i18n.t('sync.error.skippedRemoteRemovalAfterFailedMove'),
						task,
					),
				}
			} else if (
				task instanceof PullTask &&
				failedLocalDeleteCollisionKeys.has(getPathCollisionKey(task.localPath))
			) {
				this.logger.warn(
					`[Sync] Skipping pull of ${task.localPath} because a preceding case-colliding local removal failed`,
				)
				taskResult = {
					success: false,
					skipRecord: true,
					error: new TaskError(
						i18n.t('sync.skipReason.path-case-conflict'),
						task,
					),
				}
			} else {
				taskResult = await this.executeWithRetry(task)
				if (task instanceof MoveRemoteTask && !taskResult.success) {
					failedMoveSources.add(task.fromLocalPath)
				}
				if (task instanceof RemoveLocalTask && !taskResult.success) {
					failedLocalDeleteCollisionKeys.add(
						getPathCollisionKey(task.localPath),
					)
				}
			}

			this.logger.debug(
				`Task completed [${i + 1}/${tasks.length}] ${task.localPath}`,
				{
					taskName: getTaskName(task),
					taskPath: task.localPath,
					result: taskResult,
				},
			)

			res[i] = taskResult
			if (isDisplayable) {
				progress.completedCount++
				emitSyncProgress({
					...progress,
					running: null,
					finished: {
						task,
						success: taskResult.success,
						error: taskResult.success
							? undefined
							: describeSyncError(taskResult.error),
					},
				})
			}
		}

		const successCount = res.filter((r) => r.success).length
		this.logger.debug(`All tasks execution completed`, {
			totalTasks: tasks.length,
			successCount: successCount,
			failedCount: tasks.length - successCount,
		})

		return res
	}

	/**
	 * Automatically handle 503 errors and retry task execution
	 */
	private async executeWithRetry(task: BaseTask): Promise<TaskResult> {
		let retryCount = 0
		while (true) {
			if (this.isCancelled) {
				return {
					success: false,
					error: new TaskError(i18n.t('sync.cancelled'), task),
				}
			}
			const taskResult = await task.exec()
			if (!taskResult.success && is503Error(taskResult.error)) {
				if (retryCount >= MAX_503_RETRIES) {
					this.logger.warn(
						`[Sync] 503 retry limit (${MAX_503_RETRIES}) reached on ${task.localPath}`,
					)
					return taskResult
				}
				retryCount++
				this.logger.warn(
					`[Sync] 503 on ${task.localPath}, retry #${retryCount} in 60s`,
				)
				await this.handle503Error(60000)
				if (this.isCancelled) {
					return {
						success: false,
						error: new TaskError(i18n.t('sync.cancelled'), task),
					}
				}
				continue
			}
			return taskResult
		}
	}

	async updateMtimeInRecord(
		tasks: BaseTask[],
		results: TaskResult[],
		progress: UpdateMtimeProgress,
	) {
		return updateMtimeInRecordUtil(
			this.options.stateVault,
			this.syncRecord,
			tasks,
			results,
			10,
			this.logger,
			progress,
			this.scope,
			() => this.isCancelled,
		)
	}

	private async handle503Error(waitMs: number) {
		if (this.isCancelled) return
		const now = Date.now()
		const startAt = now + waitMs
		new Notice(
			i18n.t('sync.requestsTooFrequent', {
				time: moment(startAt).format('HH:mm:ss'),
			}),
		)
		await new Promise<void>((resolve) => {
			let settled = false
			const cleanup = () => {
				if (settled) return
				settled = true
				window.clearTimeout(timer)
				sub.unsubscribe()
				this.options.signal?.removeEventListener('abort', cleanup)
				resolve()
			}
			const sub = onCancelSync().subscribe(() => cleanup())
			this.options.signal?.addEventListener('abort', cleanup, { once: true })
			const timer = window.setTimeout(cleanup, Math.max(0, startAt - now))
			if (this.isCancelled) cleanup()
		})
	}

	get app() {
		return this.plugin.app
	}

	get webdav() {
		return this.options.webdav
	}

	get vault() {
		return this.options.vault
	}

	get remoteBaseDir() {
		return this.options.remoteBaseDir
	}

	get conflictStrategy() {
		return this.options.conflictStrategy ?? this.settings.conflictStrategy
	}

	get logger() {
		return this.currentLogger
	}
}
