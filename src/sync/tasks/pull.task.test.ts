import { Platform } from 'obsidian'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryVault } from '@test/harness/memory-vault'
import { MemoryWebDAV } from '@test/harness/memory-webdav'
import { SyncLocalState } from '~/storage/sync-state'
import { SyncRecord } from '~/storage/sync-record'
import { LocalWriteVerificationError } from '~/utils/local-vault-io'
import PullTask from './pull.task'

const remoteBaseDir = '/同步示例 🌿'
const localPath = '附件/图形样本 🎨.bin'
const remotePath = `${remoteBaseDir}/${localPath}`

function fixture(repetitions = 1) {
	const vault = new MemoryVault()
	const remote = new MemoryWebDAV()
	const bytes = new TextEncoder().encode('图形数据 🧩\n'.repeat(repetitions))
	remote.seedFile(remotePath, bytes)
	const storage = new SyncLocalState(
		vault.vault,
		'示例账号 🌱',
		'https://example.test/dav',
		remoteBaseDir,
	)
	const task = new PullTask({
		vault: vault.vault,
		webdav: remote.client,
		remoteBaseDir,
		localPath,
		remotePath,
		remoteSize: bytes.byteLength,
		mobileAppDownloadFileChunkSize: '64 KiB',
		syncRecord: new SyncRecord(storage),
		logger: { info() {}, debug() {}, warn() {}, error() {} },
	})
	return { vault, remote, bytes, task }
}

describe('ordinary pull write verification', () => {
	const isMobileApp = Platform.isMobileApp
	afterEach(() => {
		Object.assign(Platform, { isMobileApp })
		vi.restoreAllMocks()
	})

	it.each([
		{ repetitions: 1, requests: ['get'] },
		{ repetitions: 8192, requests: ['rangeGet', 'rangeGet', 'rangeGet'] },
	])(
		'verifies the written bytes before returning a synced receipt ($requests)',
		async ({ repetitions, requests }) => {
			Object.assign(Platform, { isMobileApp: true })
			const { vault, remote, bytes, task } = fixture(repetitions)
			const readBinary = vi.spyOn(vault.adapter, 'readBinary')
			const stat = vi.spyOn(vault.adapter, 'stat')

			expect(await task.exec()).toMatchObject({
				success: true,
				receipt: { kind: 'synced', local: { size: bytes.byteLength } },
			})
			expect(stat).toHaveBeenCalledWith(localPath)
			expect(readBinary).toHaveBeenCalledWith(localPath)
			expect(vault.readBytesDirect(localPath)).toEqual(bytes)
			expect(remote.ops.map(({ op }) => op)).toEqual(requests)
		},
	)

	it('returns unverified when a same-size local edit lands before the write is witnessed', async () => {
		const { vault, bytes, task } = fixture()
		const writeBinary = vault.adapter.writeBinary.bind(vault.adapter)
		const edited = new Uint8Array(bytes.byteLength)
		edited.fill(0x45)
		vi.spyOn(vault.adapter, 'writeBinary').mockImplementationOnce(
			async (path, data, options) => {
				await writeBinary(path, data, options)
				await writeBinary(path, edited.buffer, options)
			},
		)

		expect(await task.exec()).toEqual({
			success: true,
			receipt: { kind: 'unverified' },
		})
		expect(vault.readBytesDirect(localPath)).toEqual(edited)
	})

	it.each(['rejected', 'truncated'] as const)(
		'reports a %s local write as a verification failure',
		async (failure) => {
			const { vault, task } = fixture()
			const writeBinary = vault.adapter.writeBinary.bind(vault.adapter)
			const write = vi.spyOn(vault.adapter, 'writeBinary')
			if (failure === 'rejected') {
				write.mockRejectedValueOnce(new Error('写入失败 🧩'))
			} else {
				write.mockImplementationOnce((path, data, options) =>
					writeBinary(path, data.slice(0, -1), options),
				)
			}

			expect(await task.exec()).toMatchObject({
				success: false,
				error: { cause: expect.any(LocalWriteVerificationError) },
			})
		},
	)
})
