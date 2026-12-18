import { describe, expect, it, vi } from 'vitest'
import type { FileManager, Vault } from 'obsidian'
import type { WebDAVClient } from 'webdav'
import type { StatModel } from '~/model/stat.model'
import type { SyncRecord } from '~/storage/sync-record'
import { ConflictStrategy } from '../tasks/conflict-resolve.task'
import PullTask from '../tasks/pull.task'
import RemoveLocalTask from '../tasks/remove-local.task'
import { SkipReason } from '../tasks/skipped.task'
import type { BaseTask } from '../tasks/task.interface'
import { receiveOnlyDecider } from '../decision/receive-only.decider'
import { sendOnlyDecider } from '../decision/send-only.decider'
import { twoWayDecider } from '../decision/two-way.decider'
import type {
	SyncDecisionInput,
	SyncRecordItem,
	TaskFactory,
} from '../decision/sync-decision.interface'
import { optimizeTasksForExecution } from '../utils/optimize-tasks'
import { getPathCollisionKey } from './path-collisions'

vi.mock('~/settings', () => ({}))
vi.mock('../decision/base.decider', () => ({ default: class {} }))

function fileStat(
	path: string,
	options: {
		size?: number
		sizeUnknown?: true
		mtime?: number
		etag?: string | null
	} = {},
): Extract<StatModel, { isDir: false }> {
	return {
		path,
		basename: path.split('/').pop() ?? path,
		isDir: false,
		isDeleted: false,
		mtime: options.mtime ?? 100,
		size: options.size ?? 24,
		...(options.sizeUnknown ? { sizeUnknown: true as const } : {}),
		...(options.etag !== undefined ? { etag: options.etag } : {}),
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

const TEST_DIGEST = `${'A'.repeat(43)}=`

function createDecisionInput(params: {
	local: Array<StatModel | { stat: StatModel; ignored: boolean }>
	remote: Array<StatModel | { stat: StatModel; ignored: boolean }>
	records?: Map<string, SyncRecordItem>
	maxSize?: string
}) {
	const taskFactory = {
		createPullTask: vi.fn<TaskFactory['createPullTask']>(
			(opts) => ({ kind: 'pull', ...opts }) as unknown as BaseTask,
		),
		createPushTask: vi.fn<TaskFactory['createPushTask']>(
			(opts) => ({ kind: 'push', ...opts }) as unknown as BaseTask,
		),
		createMoveRemoteTask: vi.fn<TaskFactory['createMoveRemoteTask']>(
			(opts) => ({ kind: 'move', ...opts }) as unknown as BaseTask,
		),
		createConflictResolveTask: vi.fn<TaskFactory['createConflictResolveTask']>(
			(opts) => ({ kind: 'conflict', ...opts }) as unknown as BaseTask,
		),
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
		createMkdirRemoteTask: vi.fn<TaskFactory['createMkdirRemoteTask']>(
			(opts) => ({ kind: 'mkdirRemote', ...opts }) as unknown as BaseTask,
		),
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

	const input: SyncDecisionInput = {
		logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
		settings: {
			skipLargeFiles: { maxSize: params.maxSize ?? '' },
			mobileAppDownloadFileChunkSize: '',
			conflictStrategy: ConflictStrategy.NoConflictMerge,
			configDir: '.obsidian',
		},
		localStats: params.local.map((entry) =>
			'stat' in entry ? entry : { stat: entry, ignored: false },
		),
		remoteStats: params.remote.map((entry) =>
			'stat' in entry ? entry : { stat: entry, ignored: false },
		),
		syncRecords: params.records ?? new Map(),
		remoteBaseDir: '/sync',
		getLocalContentHash: vi.fn(async () => null),
		taskFactory,
	}

	return { input, taskFactory }
}

describe('path collision isolation across deciders', () => {
	it('isolates file-vs-folder conflicts in two-way sync without throwing or emitting false Noop, while syncing unrelated CJK/Emoji files', async () => {
		const { input, taskFactory } = createDecisionInput({
			local: [
				fileStat('项目/草稿-🌿'),
				dirStat('合集-📦'),
				fileStat('合集-📦/子项.md'),
				fileStat('正常笔记-🌱.md'),
			],
			remote: [
				dirStat('项目/草稿-🌿'),
				fileStat('项目/草稿-🌿/云端项.md', { etag: 'e-child' }),
				fileStat('合集-📦', { etag: 'e-file' }),
			],
		})

		await expect(twoWayDecider(input)).resolves.toBeDefined()

		expect(taskFactory.createNoopTask).not.toHaveBeenCalled()
		expect(taskFactory.createSkippedTask).toHaveBeenCalledWith(
			expect.objectContaining({
				localPath: '项目/草稿-🌿',
				reason: SkipReason.PathTypeConflict,
			}),
		)
		expect(taskFactory.createSkippedTask).toHaveBeenCalledWith(
			expect.objectContaining({
				localPath: '合集-📦',
				reason: SkipReason.PathTypeConflict,
			}),
		)
		// Subtree entries beneath colliding roots must stay untouched
		expect(taskFactory.createPullTask).not.toHaveBeenCalled()
		expect(taskFactory.createPushTask).toHaveBeenCalledTimes(1)
		expect(taskFactory.createPushTask).toHaveBeenCalledWith(
			expect.objectContaining({ localPath: '正常笔记-🌱.md' }),
		)
	})

	it('isolates file-vs-folder conflicts in non-override SendOnly and ReceiveOnly, while still allowing explicit override/revert policies', async () => {
		const sendFixture = createDecisionInput({
			local: [fileStat('文档-📄'), fileStat('其他.md')],
			remote: [dirStat('文档-📄')],
		})
		await expect(
			sendOnlyDecider(sendFixture.input, { overrideChanges: false }),
		).resolves.toBeDefined()
		expect(sendFixture.taskFactory.createSkippedTask).toHaveBeenCalledWith(
			expect.objectContaining({
				localPath: '文档-📄',
				reason: SkipReason.PathTypeConflict,
			}),
		)
		expect(sendFixture.taskFactory.createPushTask).toHaveBeenCalledWith(
			expect.objectContaining({ localPath: '其他.md' }),
		)

		const sendOverride = createDecisionInput({
			local: [fileStat('文档-📄')],
			remote: [dirStat('文档-📄')],
		})
		await sendOnlyDecider(sendOverride.input, { overrideChanges: true })
		expect(
			sendOverride.taskFactory.createRemoveRemoteTask,
		).toHaveBeenCalledWith(expect.objectContaining({ localPath: '文档-📄' }))
		expect(sendOverride.taskFactory.createPushTask).toHaveBeenCalledWith(
			expect.objectContaining({ localPath: '文档-📄' }),
		)

		const receiveFixture = createDecisionInput({
			local: [dirStat('目录-📁')],
			remote: [
				fileStat('目录-📁', { etag: 'e1' }),
				fileStat('云端.md', { etag: 'e2' }),
			],
		})
		await expect(
			receiveOnlyDecider(receiveFixture.input, { revertLocalChanges: false }),
		).resolves.toBeDefined()
		expect(receiveFixture.taskFactory.createSkippedTask).toHaveBeenCalledWith(
			expect.objectContaining({
				localPath: '目录-📁',
				reason: SkipReason.PathTypeConflict,
			}),
		)
		expect(receiveFixture.taskFactory.createPullTask).toHaveBeenCalledWith(
			expect.objectContaining({ localPath: '云端.md' }),
		)
	})

	it('prevents deleting an ancestor directory that contains a colliding path', async () => {
		const ancestorRecord: SyncRecordItem = {
			local: dirStat('归档'),
			remote: dirStat('归档'),
		}
		const { input, taskFactory } = createDecisionInput({
			local: [dirStat('归档'), fileStat('归档/条目-🌿')],
			remote: [dirStat('归档/条目-🌿')],
			records: new Map([['归档', ancestorRecord]]),
		})

		await twoWayDecider(input)

		expect(taskFactory.createRemoveLocalTask).not.toHaveBeenCalled()
		expect(taskFactory.createSkippedTask).toHaveBeenCalledWith(
			expect.objectContaining({
				localPath: '归档/条目-🌿',
				reason: SkipReason.PathTypeConflict,
			}),
		)
	})

	it('blocks local case coexistence, cross-side NFC/NFD collisions, and directory case collisions without aborting unrelated notes', async () => {
		const nfcPath = '资料/caf\u00e9-📘.md'
		const nfdPath = '资料/cafe\u0301-📘.md'
		expect(getPathCollisionKey(nfcPath)).toBe(getPathCollisionKey(nfdPath))

		const { input, taskFactory } = createDecisionInput({
			local: [
				fileStat('笔记/Note-⭐.md'),
				fileStat('笔记/note-⭐.md'),
				fileStat(nfcPath),
				dirStat('Project-🌿'),
				fileStat('Project-🌿/a.md'),
				fileStat('安全笔记-🌱.md'),
			],
			remote: [
				fileStat(nfdPath, { etag: 'e3' }),
				dirStat('project-🌿'),
				fileStat('project-🌿/b.md', { etag: 'e4' }),
			],
		})

		await twoWayDecider(input)

		expect(taskFactory.createSkippedTask).toHaveBeenCalledWith(
			expect.objectContaining({
				localPath: '笔记/Note-⭐.md',
				reason: SkipReason.PathCaseConflict,
			}),
		)
		expect(taskFactory.createSkippedTask).toHaveBeenCalledWith(
			expect.objectContaining({
				localPath: '笔记/note-⭐.md',
				reason: SkipReason.PathCaseConflict,
			}),
		)
		expect(taskFactory.createSkippedTask).toHaveBeenCalledWith(
			expect.objectContaining({
				localPath: nfcPath,
				reason: SkipReason.PathCaseConflict,
			}),
		)
		expect(taskFactory.createSkippedTask).toHaveBeenCalledWith(
			expect.objectContaining({
				localPath: 'Project-🌿',
				reason: SkipReason.PathCaseConflict,
			}),
		)
		expect(taskFactory.createSkippedTask).toHaveBeenCalledWith(
			expect.objectContaining({
				localPath: 'project-🌿',
				reason: SkipReason.PathCaseConflict,
			}),
		)
		// Descendants beneath colliding folders must not be pushed or pulled
		expect(taskFactory.createPullTask).not.toHaveBeenCalled()
		expect(taskFactory.createPushTask).toHaveBeenCalledTimes(1)
		expect(taskFactory.createPushTask).toHaveBeenCalledWith(
			expect.objectContaining({ localPath: '安全笔记-🌱.md' }),
		)
	})

	it('isolates cross-side case-only renames as PathCaseConflict without deleting or clobbering either spelling', async () => {
		const recordedOld = fileStat('笔记/draft-🌿.md', {
			mtime: 100,
			size: 20,
			etag: 'etag-v1',
		})
		const recordMap = new Map<string, SyncRecordItem>([
			[
				'笔记/draft-🌿.md',
				{
					local: recordedOld,
					remote: recordedOld,
					contentHash: TEST_DIGEST,
				},
			],
		])

		const remoteRename = createDecisionInput({
			local: [recordedOld],
			remote: [
				fileStat('笔记/Draft-🌿.md', { mtime: 200, size: 20, etag: 'etag-v1' }),
			],
			records: recordMap,
		})
		await twoWayDecider(remoteRename.input)
		expect(
			remoteRename.taskFactory.createRemoveLocalTask,
		).not.toHaveBeenCalled()
		expect(remoteRename.taskFactory.createPullTask).not.toHaveBeenCalled()
		expect(remoteRename.taskFactory.createPushTask).not.toHaveBeenCalled()
		expect(remoteRename.taskFactory.createSkippedTask).toHaveBeenCalledWith(
			expect.objectContaining({
				localPath: '笔记/draft-🌿.md',
				reason: SkipReason.PathCaseConflict,
			}),
		)
		expect(remoteRename.taskFactory.createSkippedTask).toHaveBeenCalledWith(
			expect.objectContaining({
				localPath: '笔记/Draft-🌿.md',
				reason: SkipReason.PathCaseConflict,
			}),
		)
	})

	it('orders case-colliding RemoveLocalTask strictly before PullTask in optimizeTasksForExecution', () => {
		const common = {
			vault: {} as Vault,
			webdav: {} as WebDAVClient,
			syncRecord: {} as SyncRecord,
			logger: { debug() {}, info() {}, warn() {}, error() {} },
			remoteBaseDir: '/sync',
		}
		const pull = new PullTask({
			...common,
			localPath: '笔记/Draft-🌿.md',
			remotePath: '笔记/Draft-🌿.md',
			remoteSize: 20,
		})
		const removeLocal = new RemoveLocalTask({
			...common,
			localPath: '笔记/draft-🌿.md',
			remotePath: '笔记/draft-🌿.md',
			fileManager: { trashFile: vi.fn() } as unknown as FileManager,
		})

		const ordered = optimizeTasksForExecution([pull, removeLocal])
		expect(ordered.indexOf(removeLocal)).toBeLessThan(ordered.indexOf(pull))
	})

	it('drops case-colliding PullTask when its RemoveLocalTask was cancelled while keeping unrelated PullTasks', () => {
		const common = {
			vault: {} as Vault,
			webdav: {} as WebDAVClient,
			syncRecord: {} as SyncRecord,
			logger: { debug() {}, info() {}, warn() {}, error() {} },
			remoteBaseDir: '/sync',
		}
		const collidingPull = new PullTask({
			...common,
			localPath: '笔记/Draft-🌿.md',
			remotePath: '笔记/Draft-🌿.md',
			remoteSize: 20,
		})
		const unrelatedPull = new PullTask({
			...common,
			localPath: '笔记/独立-🌱.md',
			remotePath: '笔记/独立-🌱.md',
			remoteSize: 20,
		})

		const optimized = optimizeTasksForExecution(
			[collidingPull, unrelatedPull],
			{ cancelledLocalDeletes: new Set(['笔记/draft-🌿.md']) },
		)
		expect(optimized).not.toContain(collidingPull)
		expect(optimized).toContain(unrelatedPull)
	})

	it('converges Unicode sequences that only normalize after lowercasing (J\\u030c vs ǰ)', async () => {
		const upperDecomposed = '笔记/J\u030c-📘.md'
		const lowerPrecomposed = '笔记/\u01f0-📘.md'
		expect(getPathCollisionKey(upperDecomposed)).toBe(
			getPathCollisionKey(lowerPrecomposed),
		)

		const { input, taskFactory } = createDecisionInput({
			local: [fileStat(upperDecomposed)],
			remote: [fileStat(lowerPrecomposed, { etag: 'e-nfc' })],
		})
		await twoWayDecider(input)

		expect(taskFactory.createPullTask).not.toHaveBeenCalled()
		expect(taskFactory.createPushTask).not.toHaveBeenCalled()
		expect(taskFactory.createSkippedTask).toHaveBeenCalledWith(
			expect.objectContaining({
				localPath: upperDecomposed,
				reason: SkipReason.PathCaseConflict,
			}),
		)
	})

	it('treats unknown remote size and oversized descendants as protected under finite maxFileSize across all deciders', async () => {
		const unknownRemote = fileStat('归档/未知大小-📦.bin', {
			size: 0,
			sizeUnknown: true,
			etag: 'e-unknown',
		})

		const twoWay = createDecisionInput({
			local: [],
			remote: [unknownRemote],
			maxSize: '1KB',
		})
		await twoWayDecider(twoWay.input)
		expect(twoWay.taskFactory.createPullTask).not.toHaveBeenCalled()
		expect(twoWay.taskFactory.createSkippedTask).toHaveBeenCalledWith(
			expect.objectContaining({
				localPath: '归档/未知大小-📦.bin',
				reason: SkipReason.FileTooLarge,
			}),
		)

		const sendOnly = createDecisionInput({
			local: [fileStat('归档/未知大小-📦.bin', { size: 12 })],
			remote: [unknownRemote],
			maxSize: '1KB',
		})
		await sendOnlyDecider(sendOnly.input, { overrideChanges: true })
		expect(sendOnly.taskFactory.createPushTask).not.toHaveBeenCalled()
		expect(sendOnly.taskFactory.createSkippedTask).toHaveBeenCalledWith(
			expect.objectContaining({
				localPath: '归档/未知大小-📦.bin',
				reason: SkipReason.FileTooLarge,
			}),
		)

		const receiveOnly = createDecisionInput({
			local: [],
			remote: [unknownRemote],
			maxSize: '1KB',
		})
		await receiveOnlyDecider(receiveOnly.input, { revertLocalChanges: false })
		expect(receiveOnly.taskFactory.createPullTask).not.toHaveBeenCalled()
		expect(receiveOnly.taskFactory.createSkippedTask).toHaveBeenCalledWith(
			expect.objectContaining({
				localPath: '归档/未知大小-📦.bin',
				reason: SkipReason.FileTooLarge,
			}),
		)

		// Override replacing an unknown-size remote file with a local folder must
		// NOT delete the remote file when finite maxFileSize is set.
		const sendReplaceUnknown = createDecisionInput({
			local: [dirStat('容器-📦')],
			remote: [
				fileStat('容器-📦', { size: 0, sizeUnknown: true, etag: 'e-box' }),
			],
			maxSize: '1KB',
		})
		await sendOnlyDecider(sendReplaceUnknown.input, { overrideChanges: true })
		expect(
			sendReplaceUnknown.taskFactory.createRemoveRemoteTask,
		).not.toHaveBeenCalled()
		expect(
			sendReplaceUnknown.taskFactory.createMkdirRemoteTask,
		).not.toHaveBeenCalled()
		expect(
			sendReplaceUnknown.taskFactory.createSkippedTask,
		).toHaveBeenCalledWith(
			expect.objectContaining({
				localPath: '容器-📦',
				reason: SkipReason.FileTooLarge,
			}),
		)

		// Recursive folder deletion must NOT remove a folder containing a FileTooLarge child.
		const folderRec: SyncRecordItem = {
			local: dirStat('大文件目录-📦'),
			remote: dirStat('大文件目录-📦'),
		}
		const bigChild = fileStat('大文件目录-📦/超大-📦.bin', {
			size: 4096,
			etag: 'e-big',
		})
		const childRec: SyncRecordItem = {
			local: bigChild,
			remote: bigChild,
			contentHash: TEST_DIGEST,
		}
		const twoWayDeleteDir = createDecisionInput({
			local: [],
			remote: [dirStat('大文件目录-📦'), bigChild],
			records: new Map<string, SyncRecordItem>([
				['大文件目录-📦', folderRec],
				['大文件目录-📦/超大-📦.bin', childRec],
			]),
			maxSize: '1KB',
		})
		await twoWayDecider(twoWayDeleteDir.input)
		expect(
			twoWayDeleteDir.taskFactory.createRemoveRemoteTask,
		).not.toHaveBeenCalled()
		expect(twoWayDeleteDir.taskFactory.createSkippedTask).toHaveBeenCalledWith(
			expect.objectContaining({
				localPath: '大文件目录-📦/超大-📦.bin',
				reason: SkipReason.FileTooLarge,
			}),
		)

		// Rejected ReceiveOnly revert replacement must not delete small children beneath the kept folder.
		const revertBlocked = createDecisionInput({
			local: [
				dirStat('容器-📦'),
				fileStat('容器-📦/小笔记-🌱.md', { size: 16 }),
			],
			remote: [
				fileStat('容器-📦', { size: 0, sizeUnknown: true, etag: 'e-unk' }),
			],
			maxSize: '1KB',
		})
		await receiveOnlyDecider(revertBlocked.input, { revertLocalChanges: true })
		expect(
			revertBlocked.taskFactory.createRemoveLocalTask,
		).not.toHaveBeenCalled()
		expect(revertBlocked.taskFactory.createPullTask).not.toHaveBeenCalled()

		// Duplicate normalized local entries (e.g. NFC + NFD collapsed by Obsidian) must be isolated.
		const duplicateLocal = createDecisionInput({
			local: [
				fileStat('资料/caf\u00e9-🌿.md', { size: 10 }),
				fileStat('资料/caf\u00e9-🌿.md', { size: 20 }),
			],
			remote: [],
		})
		await twoWayDecider(duplicateLocal.input)
		expect(duplicateLocal.taskFactory.createPushTask).not.toHaveBeenCalled()
		expect(duplicateLocal.taskFactory.createSkippedTask).toHaveBeenCalledWith(
			expect.objectContaining({
				localPath: '资料/caf\u00e9-🌿.md',
				reason: SkipReason.PathCaseConflict,
			}),
		)
	})
})
