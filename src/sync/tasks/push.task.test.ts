import { describe, expect, it, vi } from 'vitest'
import { MemoryVault } from '@test/harness/memory-vault'
import { computeContentEtag, MemoryWebDAV } from '@test/harness/memory-webdav'
import { sha256Base64 } from '~/utils/sha256'
import { SyncLocalState } from '~/storage/sync-state'
import { SyncRecord } from '~/storage/sync-record'
import PushTask from './push.task'

const remoteBaseDir = '/同步示例 🌿'
const localPath = '示例 文档 🌱.md'
const remotePath = `${remoteBaseDir}/${localPath}`

async function fixture(content: string) {
	const vault = new MemoryVault()
	const remote = new MemoryWebDAV()
	remote.seedDir(remoteBaseDir)
	vault.seedFile(localPath, content)
	const storage = new SyncLocalState(
		vault.vault,
		'示例账号 🌱',
		'https://example.test/dav',
		remoteBaseDir,
	)
	const task = new PushTask({
		vault: vault.vault,
		webdav: remote.client,
		remoteBaseDir,
		localPath,
		remotePath,
		syncRecord: new SyncRecord(storage),
		logger: { info() {}, debug() {}, warn() {}, error() {} },
	})
	return { vault, remote, task }
}

describe('PushTask content verification', () => {
	it('records the content-addressed ETag after a verified upload', async () => {
		const content = 'alpha 中文 🌱\n'
		const { vault, remote, task } = await fixture(content)
		const bytes = new TextEncoder().encode(content)
		const expectedEtag = computeContentEtag(bytes)

		const result = await task.exec()

		expect(result).toMatchObject({
			success: true,
			receipt: {
				kind: 'synced',
				remote: { etag: expectedEtag },
				contentHash: await sha256Base64(bytes),
			},
		})
		expect(remote.readBytesDirect(remotePath)).toEqual(bytes)
		expect(vault.readTextDirect(localPath)).toBe(content)
	})

	it('skips the upload if the local file changes while its bytes are being read', async () => {
		const { vault, remote, task } = await fixture('初稿 📘')
		const read = vault.vault.readBinary.bind(vault.vault)
		vi.spyOn(vault.vault, 'readBinary').mockImplementationOnce(async (file) => {
			const bytes = await read(file)
			vault.seedFile(localPath, '后来编辑的内容 🌱')
			return bytes
		})

		expect(await task.exec()).toEqual({
			success: true,
			receipt: { kind: 'unverified' },
		})
		expect(remote.readBytesDirect(remotePath)).toBeUndefined()
		expect(vault.readTextDirect(localPath)).toBe('后来编辑的内容 🌱')
	})

	it('returns unverified when a concurrent same-size overwrite lands after PUT', async () => {
		const content = 'alpha 中文 🌱\n'
		const concurrent = 'bravo 中文 📘\n'
		expect(new TextEncoder().encode(content).byteLength).toBe(
			new TextEncoder().encode(concurrent).byteLength,
		)
		const { task, remote } = await fixture(content)
		let overwritten = false
		remote.onAfterOp = (op) => {
			if (!overwritten && op.op === 'put' && op.path === remotePath) {
				overwritten = true
				remote.seedFile(remotePath, concurrent)
			}
		}

		expect(await task.exec()).toEqual({
			success: true,
			receipt: { kind: 'unverified' },
		})
		expect(overwritten).toBe(true)
		expect(new TextDecoder().decode(remote.readBytesDirect(remotePath))).toBe(
			concurrent,
		)
	})
})
