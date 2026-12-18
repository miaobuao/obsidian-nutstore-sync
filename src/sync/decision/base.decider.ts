import { NutstoreFileSystem } from '~/fs/nutstore'
import { SyncRecord } from '~/storage/sync-record'
import { isAbortError } from '~/utils/abort'
import { hashStableLocalFile } from '~/utils/hash-local-file'
import { MaybePromise } from '~/utils/types'
import { NutstoreSync } from '..'
import CleanRecordTask from '../tasks/clean-record.task'
import ConflictResolveTask from '../tasks/conflict-resolve.task'
import FilenameErrorTask from '../tasks/filename-error.task'
import MkdirLocalTask from '../tasks/mkdir-local.task'
import MkdirRemoteTask from '../tasks/mkdir-remote.task'
import MoveRemoteTask from '../tasks/move-remote.task'
import NoopTask from '../tasks/noop.task'
import PullTask from '../tasks/pull.task'
import PushTask from '../tasks/push.task'
import RemoveLocalTask from '../tasks/remove-local.task'
import RemoveRemoteTask from '../tasks/remove-remote.task'
import SkippedTask from '../tasks/skipped.task'
import { BaseTask } from '../tasks/task.interface'
import {
	ConflictTaskOptions,
	MoveRemoteTaskOptionsInput,
	NoopTaskOptions,
	PullTaskOptions,
	PushTaskOptions,
	SkippedTaskOptions,
	SyncDecisionInput,
	TaskFactory,
	TaskOptions,
} from './sync-decision.interface'

export default abstract class BaseSyncDecider {
	constructor(
		protected sync: NutstoreSync,
		protected syncRecordStorage: SyncRecord,
		private readonly localStats: SyncDecisionInput['localStats'],
	) {}

	abstract decide(): MaybePromise<BaseTask[]>

	protected getSyncRecordStorage() {
		return this.syncRecordStorage
	}

	protected async buildDecisionInput(): Promise<SyncDecisionInput> {
		const syncRecordStorage = this.getSyncRecordStorage()
		const [syncRecords, remoteStats] = await Promise.all([
			syncRecordStorage.getRecords(),
			this.sync.remoteRootExists === false ? [] : this.sync.remoteFs.walk(),
		])

		const scope = this.sync.scope
		if (this.sync.remoteFs instanceof NutstoreFileSystem) {
			for (const issue of this.sync.remoteFs.issues) {
				if (scope.matchesRules(issue.path, issue.operation === 'list')) {
					scope.report(issue)
					this.sync.logger.warn(
						'Remote subtree unavailable:',
						issue.path,
						issue.operation,
						issue.cause,
					)
				} else {
					scope.protect(issue.path)
				}
			}
		}
		scope.observe(this.localStats)
		scope.observe(remoteStats)

		const commonTaskOptions = {
			webdav: this.webdav,
			vault: this.vault,
			remoteBaseDir: this.remoteBaseDir,
			syncRecord: syncRecordStorage,
			logger: this.sync.logger,
		}

		const taskFactory: TaskFactory = {
			createPullTask: (options: PullTaskOptions) =>
				new PullTask({ ...commonTaskOptions, ...options }),
			createPushTask: (options: PushTaskOptions) =>
				new PushTask({ ...commonTaskOptions, ...options }),
			createMoveRemoteTask: (options: MoveRemoteTaskOptionsInput) =>
				new MoveRemoteTask({ ...commonTaskOptions, ...options }),
			createConflictResolveTask: (options: ConflictTaskOptions) =>
				new ConflictResolveTask({
					...commonTaskOptions,
					...options,
					allowsCopyPath: (path) =>
						scope.allows(path, { subtree: true }) &&
						(options.allowsCopyPath?.(path) ?? true),
				}),
			createNoopTask: (options: NoopTaskOptions) =>
				new NoopTask({ ...commonTaskOptions, ...options }),
			createRemoveLocalTask: (options: TaskOptions) =>
				new RemoveLocalTask({
					...commonTaskOptions,
					...options,
					fileManager: this.sync.app.fileManager,
				}),
			createRemoveRemoteTask: (options: TaskOptions) =>
				new RemoveRemoteTask({ ...commonTaskOptions, ...options }),
			createMkdirLocalTask: (options: TaskOptions) =>
				new MkdirLocalTask({ ...commonTaskOptions, ...options }),
			createMkdirRemoteTask: (options: TaskOptions) =>
				new MkdirRemoteTask({ ...commonTaskOptions, ...options }),
			createCleanRecordTask: (options: TaskOptions) =>
				new CleanRecordTask({ ...commonTaskOptions, ...options }),
			createFilenameErrorTask: (options: TaskOptions) =>
				new FilenameErrorTask({ ...commonTaskOptions, ...options }),
			createSkippedTask: (options: SkippedTaskOptions) =>
				new SkippedTask({ ...commonTaskOptions, ...options }),
		}

		const getLocalContentHash = async (
			filePath: string,
			size: number,
			expectedMtime?: number,
		): Promise<string | null> => {
			try {
				const digest = await hashStableLocalFile(
					this.vault,
					{ path: filePath, size, mtime: expectedMtime },
					{ signal: this.sync.signal, probeVault: this.sync.stateVault },
				)
				return digest?.contentHash ?? null
			} catch (error) {
				if (isAbortError(error)) throw error
				this.sync.logger.debug({
					reason: 'unable to witness local file content',
					localPath: filePath,
					error: error instanceof Error ? error.message : String(error),
				})
				return null
			}
		}

		return {
			logger: this.sync.logger,
			settings: {
				skipLargeFiles: this.sync.settings.skipLargeFiles,
				mobileAppDownloadFileChunkSize:
					this.sync.settings.mobileAppDownloadFileChunkSize,
				conflictStrategy: this.sync.conflictStrategy,
				configDir: this.vault.configDir,
			},
			localStats: scope.apply(this.localStats),
			remoteStats: scope.apply(remoteStats),
			syncRecords: new Map(
				[...syncRecords].filter(
					([path, record]) =>
						this.sync.remoteRootExists !== false &&
						scope.allowsRecord(path, record),
				),
			),
			remoteBaseDir: this.remoteBaseDir,
			getLocalContentHash,
			taskFactory,
		}
	}

	get webdav() {
		return this.sync.webdav
	}

	get vault() {
		return this.sync.vault
	}

	get remoteBaseDir() {
		return this.sync.remoteBaseDir
	}
}
