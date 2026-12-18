import { FsWalkResult } from '~/fs/fs.interface'
import { StatModel } from '~/model/stat.model'
import type { SyncRecordModel } from '~/model/sync-record.model'
import type { SyncLogger } from '~/sync/log'
import { ConflictStrategy } from '../tasks/conflict-resolve.task'
import { SkippedTaskReasonOptions } from '../tasks/skipped.task'
import { BaseTask } from '../tasks/task.interface'

export interface SyncDecisionSettings {
	skipLargeFiles: { maxSize: string }
	mobileAppDownloadFileChunkSize: string
	conflictStrategy: ConflictStrategy
	configDir: string
}

export type SyncRecordItem = SyncRecordModel

export interface TaskOptions {
	remotePath: string
	localPath: string
	remoteBaseDir: string
	recursive?: boolean
	isDir?: boolean
}

export interface MoveRemoteTaskOptionsInput extends TaskOptions {
	fromLocalPath: string
	fromRemotePath: string
	/** Verified local snapshot matching the moved remote bytes during planning. */
	expectedLocalStat?: Extract<StatModel, { isDir: false }>
	/** Verbatim remote source ETag observed during planning; gates the MOVE. */
	expectedRemoteEtag: string
	/** Verified SHA-256 content digest of the moved file. */
	expectedContentHash: string
}

export interface ConflictTaskOptions extends TaskOptions {
	record?: SyncRecordItem
	strategy: ConflictStrategy
	localStat: StatModel
	remoteStat: StatModel
	mobileAppDownloadFileChunkSize?: string
	allowsCopyPath?: (path: string) => boolean
}

export interface PullTaskOptions extends TaskOptions {
	remoteSize?: number
	expectedRemoteStat?: Extract<StatModel, { isDir: false }>
	mobileAppDownloadFileChunkSize?: string
}

export interface PushTaskOptions extends TaskOptions {
	/** Present only when overwriting a known existing remote file (`If-Match`). */
	expectedRemoteEtag?: string | null
}

export interface NoopTaskOptions extends TaskOptions {
	localStat?: StatModel
	remoteStat?: StatModel
	/** SHA-256 of a stable file snapshot that matches the listed remote content ETag. */
	contentHash?: string
}

export type SkippedTaskOptions = TaskOptions & SkippedTaskReasonOptions

export interface TaskFactory {
	createPullTask(options: PullTaskOptions): BaseTask
	createPushTask(options: PushTaskOptions): BaseTask
	createMoveRemoteTask(options: MoveRemoteTaskOptionsInput): BaseTask
	createConflictResolveTask(options: ConflictTaskOptions): BaseTask
	createNoopTask(options: NoopTaskOptions): BaseTask
	createRemoveLocalTask(options: TaskOptions): BaseTask
	createRemoveRemoteTask(options: TaskOptions): BaseTask
	createMkdirLocalTask(options: TaskOptions): BaseTask
	createMkdirRemoteTask(options: TaskOptions): BaseTask
	createCleanRecordTask(options: TaskOptions): BaseTask
	createFilenameErrorTask(options: TaskOptions): BaseTask
	createSkippedTask(options: SkippedTaskOptions): BaseTask
}

export interface SyncDecisionInput {
	logger: SyncLogger
	settings: SyncDecisionSettings
	localStats: FsWalkResult[]
	remoteStats: FsWalkResult[]
	syncRecords: Map<string, SyncRecordItem>
	remoteBaseDir: string
	getLocalContentHash: (
		filePath: string,
		size: number,
		expectedMtime?: number,
	) => Promise<string | null>
	taskFactory: TaskFactory
}
