import { describe, expect, it, vi } from 'vitest'
import type { Vault } from 'obsidian'
import type { WebDAVClient } from 'webdav'
import type { StatModel } from '~/model/stat.model'
import type { SyncRecord } from '~/storage/sync-record'
import { SyncMode } from '~/settings'
import type { SyncLogger } from '~/sync/log'
import { ConflictStrategy } from '../tasks/conflict-resolve.task'
import PushTask from '../tasks/push.task'
import MoveRemoteTask from '../tasks/move-remote.task'
import { type BaseTask } from '../tasks/task.interface'
import { sendOnlyDecider } from './send-only.decider'
import type {
	SyncDecisionInput,
	SyncRecordItem,
	TaskFactory,
} from './sync-decision.interface'

vi.mock('~/settings', () => ({
	SyncMode: { LOOSE: 'loose', STRICT: 'strict' },
}))
vi.mock('./base.decider', () => ({ default: class {} }))

const sharedTaskDeps = {
	vault: {} as Vault,
	webdav: {} as WebDAVClient,
	remoteBaseDir: '/sync',
	syncRecord: {} as SyncRecord,
	logger: {
		debug: vi.fn(),
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
	} as SyncLogger,
}

function fileStat(
	path: string,
	mtime = 100,
): Extract<StatModel, { isDir: false }> {
	return {
		path,
		basename: path.split('/').pop() ?? path,
		isDir: false,
		isDeleted: false,
		mtime,
		size: 32,
	}
}

function dirStat(
	path: string,
	mtime = 100,
): Extract<StatModel, { isDir: true }> {
	return {
		path,
		basename: path.split('/').pop() ?? path,
		isDir: true,
		isDeleted: false,
		mtime,
	}
}

describe('sendOnlyDecider folder recreation', () => {
	it('emits MkdirRemoteTask for a tracked parent folder deleted remotely when a child PushTask targets inside it', async () => {
		const folder = '目录 🌱/子目录 📘'
		const child = `${folder}/笔记 🚀.md`
		const createMkdirRemoteTask = vi.fn<TaskFactory['createMkdirRemoteTask']>(
			(opts) => ({ kind: 'mkdirRemote', ...opts }) as unknown as BaseTask,
		)
		const createPushTask = vi.fn<TaskFactory['createPushTask']>(
			(opts) => new PushTask({ ...sharedTaskDeps, ...opts }),
		)
		const createMoveRemoteTask = vi.fn<TaskFactory['createMoveRemoteTask']>(
			(opts) => new MoveRemoteTask({ ...sharedTaskDeps, ...opts }),
		)

		const taskFactory: TaskFactory = {
			createPullTask: vi.fn<TaskFactory['createPullTask']>(
				(opts) => ({ kind: 'pull', ...opts }) as unknown as BaseTask,
			),
			createPushTask,
			createMoveRemoteTask,
			createConflictResolveTask: vi.fn<
				TaskFactory['createConflictResolveTask']
			>((opts) => ({ kind: 'conflict', ...opts }) as unknown as BaseTask),
			createNoopTask: vi.fn<TaskFactory['createNoopTask']>(
				(opts) => ({ kind: 'noop', ...opts }) as unknown as BaseTask,
			),
			createRemoveLocalTask: vi.fn<TaskFactory['createRemoveLocalTask']>(
				(opts) => ({ kind: 'removeLocal', ...opts }) as unknown as BaseTask,
			),
			createRemoveRemoteTask: vi.fn<TaskFactory['createRemoveRemoteTask']>(
				(opts) => ({ kind: 'removeRemote', ...opts }) as unknown as BaseTask,
			),
			createMkdirLocalTask: vi.fn<TaskFactory['createMkdirLocalTask']>(
				(opts) => ({ kind: 'mkdirLocal', ...opts }) as unknown as BaseTask,
			),
			createMkdirRemoteTask,
			createCleanRecordTask: vi.fn<TaskFactory['createCleanRecordTask']>(
				(opts) => ({ kind: 'cleanRecord', ...opts }) as unknown as BaseTask,
			),
			createFilenameErrorTask: vi.fn<TaskFactory['createFilenameErrorTask']>(
				(opts) => ({ kind: 'filenameError', ...opts }) as unknown as BaseTask,
			),
			createSkippedTask: vi.fn<TaskFactory['createSkippedTask']>(
				(opts) => ({ kind: 'skipped', ...opts }) as unknown as BaseTask,
			),
		}

		const records = new Map<string, SyncRecordItem>([
			[
				folder,
				{
					local: dirStat(folder),
					remote: dirStat(folder),
				},
			],
		])

		const input: SyncDecisionInput = {
			logger: sharedTaskDeps.logger,
			settings: {
				skipLargeFiles: { maxSize: '' },
				mobileAppDownloadFileChunkSize: '',
				conflictStrategy: ConflictStrategy.NoConflictMerge,
				syncMode: SyncMode.LOOSE,
				configDir: '.obsidian',
			},
			localStats: [
				{ stat: dirStat('目录 🌱'), ignored: false },
				{ stat: dirStat(folder), ignored: false },
				{ stat: fileStat(child), ignored: false },
			],
			remoteStats: [{ stat: dirStat('目录 🌱'), ignored: false }],
			syncRecords: records,
			remoteBaseDir: '/sync',
			getBaseContent: vi.fn(async () => null),
			compareFileContent: vi.fn(async () => false),
			getLocalContentHash: vi.fn(async () => null),
			taskFactory,
		}

		await sendOnlyDecider(input, { overrideChanges: false })

		expect(createPushTask).toHaveBeenCalledWith(
			expect.objectContaining({ localPath: child }),
		)
		expect(createMkdirRemoteTask).toHaveBeenCalledWith(
			expect.objectContaining({ localPath: folder }),
		)
	})
})
