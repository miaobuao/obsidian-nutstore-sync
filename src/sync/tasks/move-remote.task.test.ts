import { describe, expect, it } from 'vitest'
import i18n from '~/i18n'
import type { SyncRecord } from '~/storage/sync-record'
import { resolveLocalFileMoves } from '~/sync/core/detect-local-moves'
import { sha256Base64 } from '~/utils/sha256'
import { extractHttpStatus } from '~/utils/nutstore-dav-error'
import { computeContentEtag, MemoryWebDAV } from '@test/harness/memory-webdav'
import { createMemoryClock, MemoryVault } from '@test/harness/memory-vault'
import MoveRemoteTask from './move-remote.task'

const REMOTE_BASE_DIR = '/Vault'
const FROM_PATH = 'notes/旧名 🌱.md'
const TO_PATH = 'notes/新名 📘.md'
const CONTENT = '同一份内容 shared bytes 📘\n'

const logger = { info() {}, debug() {}, warn() {}, error() {} }
const encoder = new TextEncoder()
const decoder = new TextDecoder()

function createWorld() {
	const clock = createMemoryClock()
	const vault = new MemoryVault({ clock })
	const remote = new MemoryWebDAV({ clock })
	remote.seedDir(REMOTE_BASE_DIR)
	remote.seedDir(`${REMOTE_BASE_DIR}/notes`)
	return { clock, vault, remote }
}

async function seedRename(
	world: ReturnType<typeof createWorld>,
	expectedRemoteEtag: string,
) {
	world.remote.seedFile(`${REMOTE_BASE_DIR}/${FROM_PATH}`, CONTENT)
	world.vault.seedFile(TO_PATH, CONTENT)
	const task = new MoveRemoteTask({
		vault: world.vault.vault,
		webdav: world.remote.client,
		syncRecord: {} as SyncRecord,
		logger,
		remoteBaseDir: REMOTE_BASE_DIR,
		localPath: TO_PATH,
		remotePath: TO_PATH,
		fromLocalPath: FROM_PATH,
		fromRemotePath: FROM_PATH,
		expectedRemoteEtag,
		expectedContentHash: await sha256Base64(encoder.encode(CONTENT)),
	})
	world.remote.clearOps()
	return task
}

const readRemote = (world: ReturnType<typeof createWorld>, path: string) => {
	const bytes = world.remote.readBytesDirect(path)
	return bytes ? decoder.decode(bytes) : undefined
}

describe('MoveRemoteTask source drift gate', () => {
	it('refuses to move a source whose ETag drifted since planning and touches neither side', async () => {
		const world = createWorld()
		const task = await seedRename(world, 'etag-observed-during-planning')

		const result = await task.exec()

		expect(result.success).toBe(false)
		if (result.success) throw new Error('expected the move to be refused')
		expect(result.error.message).toBe(i18n.t('sync.error.moveSourceChanged'))
		expect(world.remote.ops.some((op) => op.op === 'move')).toBe(false)
		expect(
			world.remote.ops.some(
				(op) =>
					op.op === 'propfind' && op.path === `${REMOTE_BASE_DIR}/${FROM_PATH}`,
			),
		).toBe(true)
		expect(readRemote(world, `${REMOTE_BASE_DIR}/${FROM_PATH}`)).toBe(CONTENT)
		expect(
			world.remote.readBytesDirect(`${REMOTE_BASE_DIR}/${TO_PATH}`),
		).toBeUndefined()
	})

	it('treats a missing source (404) or directory replacement as drift without issuing MOVE', async () => {
		const expectedEtag = computeContentEtag(encoder.encode(CONTENT))

		const missingWorld = createWorld()
		const missingTask = await seedRename(missingWorld, expectedEtag)
		missingWorld.remote.deleteDirect(`${REMOTE_BASE_DIR}/${FROM_PATH}`)
		const missingResult = await missingTask.exec()

		expect(missingResult.success).toBe(false)
		if (missingResult.success)
			throw new Error('expected missing source to fail')
		expect(missingResult.error.message).toBe(
			i18n.t('sync.error.moveSourceChanged'),
		)
		expect(missingWorld.remote.ops.some((op) => op.op === 'move')).toBe(false)

		const dirWorld = createWorld()
		const dirTask = await seedRename(dirWorld, expectedEtag)
		dirWorld.remote.deleteDirect(`${REMOTE_BASE_DIR}/${FROM_PATH}`)
		dirWorld.remote.seedDir(`${REMOTE_BASE_DIR}/${FROM_PATH}`)
		const dirResult = await dirTask.exec()

		expect(dirResult.success).toBe(false)
		if (dirResult.success) {
			throw new Error('expected directory replacement to fail')
		}
		expect(dirResult.error.message).toBe(i18n.t('sync.error.moveSourceChanged'))
		expect(dirWorld.remote.ops.some((op) => op.op === 'move')).toBe(false)
	})

	it('propagates transient 503 errors from pre-MOVE stat instead of masking them as drift', async () => {
		const world = createWorld()
		const task = await seedRename(
			world,
			computeContentEtag(encoder.encode(CONTENT)),
		)
		world.remote.addFault({
			op: 'propfind',
			error: { status: 503, message: 'Service Unavailable' },
		})

		const result = await task.exec()

		expect(result.success).toBe(false)
		if (result.success) throw new Error('expected 503 to fail the task')
		expect(extractHttpStatus(result.error)).toBe(503)
		expect(result.error.message).not.toBe(
			i18n.t('sync.error.moveSourceChanged'),
		)
		expect(world.remote.ops.some((op) => op.op === 'move')).toBe(false)
	})

	it('moves the planned version and records the witnessed destination ETag', async () => {
		const world = createWorld()
		const expectedEtag = computeContentEtag(encoder.encode(CONTENT))
		const task = await seedRename(world, expectedEtag)

		const result = await task.exec()

		expect(result.success).toBe(true)
		if (!result.success) throw new Error('expected the move to succeed')
		expect(result.receipt?.kind).toBe('synced')
		if (result.receipt?.kind === 'synced' && !result.receipt.remote.isDir) {
			expect(result.receipt.remote.etag).toBe(expectedEtag)
		}
		expect(world.remote.ops.some((op) => op.op === 'move')).toBe(true)
		expect(
			world.remote.readBytesDirect(`${REMOTE_BASE_DIR}/${FROM_PATH}`),
		).toBeUndefined()
		expect(readRemote(world, `${REMOTE_BASE_DIR}/${TO_PATH}`)).toBe(CONTENT)
	})

	it('fails with 409 without overwriting when the destination appeared on the remote', async () => {
		const world = createWorld()
		const task = await seedRename(
			world,
			computeContentEtag(encoder.encode(CONTENT)),
		)
		const concurrent = '其他设备 concurrent bytes ✨'
		world.remote.seedFile(`${REMOTE_BASE_DIR}/${TO_PATH}`, concurrent)

		const result = await task.exec()

		expect(result.success).toBe(false)
		if (result.success) throw new Error('expected 409 conflict on destination')
		expect(extractHttpStatus(result.error)).toBe(409)
		expect(world.remote.ops.some((op) => op.op === 'move')).toBe(true)
		expect(
			world.remote.ops.some((op) => op.op === 'put' || op.op === 'delete'),
		).toBe(false)
		expect(readRemote(world, `${REMOTE_BASE_DIR}/${TO_PATH}`)).toBe(concurrent)
		expect(readRemote(world, `${REMOTE_BASE_DIR}/${FROM_PATH}`)).toBe(CONTENT)
	})

	it('requires the recorded and current ETag to agree with the digest, including legacy text records', async () => {
		const bytes = encoder.encode(CONTENT)
		const digest = await sha256Base64(bytes)
		const etag = computeContentEtag(bytes)
		const local = {
			path: FROM_PATH,
			basename: '旧名 🌱.md',
			isDir: false as const,
			isDeleted: false,
			mtime: 1_700_000_000_000,
			size: bytes.byteLength,
		}
		const added = [
			{
				path: TO_PATH,
				local: { ...local, path: TO_PATH, basename: '新名 📘.md' },
			},
		]
		const resolve = (current: string | null, recorded: string | null) =>
			resolveLocalFileMoves(
				{ logger, getLocalContentHash: async () => digest },
				[
					{
						path: FROM_PATH,
						remote: { ...local, etag: current },
						record: {
							local,
							remote: { ...local, etag: recorded },
							contentHash: digest,
						},
					},
				],
				added,
			)
		for (const result of [
			await resolve(null, etag),
			await resolve(etag, null),
			await resolve(etag, 'other-version'),
			await resolve('other-version', 'other-version'),
		]) {
			expect(result.moves).toEqual([])
			expect(result.remainingRemoved).toHaveLength(1)
			expect(result.remainingAdded).toEqual(added)
		}
		expect((await resolve(etag, etag)).moves).toMatchObject([
			{ fromPath: FROM_PATH, toPath: TO_PATH, expectedRemoteEtag: etag },
		])
	})

	it('pairs large duplicate-content directory moves by filename index without all-pairs fan-out', async () => {
		const count = 400
		const bytes = encoder.encode(CONTENT)
		const digest = await sha256Base64(bytes)
		const etag = computeContentEtag(bytes)
		const makeStat = (path: string) => ({
			path,
			basename: path.split('/').at(-1)!,
			isDir: false as const,
			isDeleted: false,
			mtime: 1_700_000_000_000,
			size: bytes.byteLength,
		})
		const removed = Array.from({ length: count }, (_, index) => {
			const path = `旧目录 📁/模板 ${index}-🌱.md`
			const local = makeStat(path)
			return {
				path,
				remote: { ...local, etag },
				record: {
					local,
					remote: { ...local, etag },
					contentHash: digest,
				},
			}
		})
		const added = Array.from({ length: count }, (_, index) => {
			const path = `新目录 📘/模板 ${count - index - 1}-🌱.md`
			return { path, local: makeStat(path) }
		})
		const result = await resolveLocalFileMoves(
			{
				logger,
				getLocalContentHash: async () => digest,
			},
			removed,
			added,
		)
		expect(result.moves).toHaveLength(count)
		expect(new Set(result.moves.map((move) => move.toPath)).size).toBe(count)
		expect(
			result.moves.find((move) => move.fromPath === '旧目录 📁/模板 17-🌱.md')
				?.toPath,
		).toBe('新目录 📘/模板 17-🌱.md')
	})
})
