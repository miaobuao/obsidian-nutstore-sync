import { createMemoryClock, MemoryVault } from '@test/harness/memory-vault'
import { MemoryWebDAV } from '@test/harness/memory-webdav'
import { describe, expect, it, vi } from 'vitest'
import { sha256Hex } from '~/utils/sha256'
import { computeEffectiveFilterRulesFromParts } from '~/utils/config-dir-rules'
import { compileFilterRules, isPathIncluded } from '~/utils/glob-match'
import { statVaultItem } from '~/utils/stat-vault-item'
import { statWebDAVItem } from '~/utils/stat-webdav-item'
import { SyncLocalState } from '~/storage/sync-state'
import { getLocalStateDir, isLocalStatePath } from '~/storage/local-state'
import {
	buildConflictCopyPath,
	isConflictCopyPath,
	parseConflictCopyPath,
	publishSafeConflictCopy,
	resolveConflictCopyPath,
} from './conflict-copy'

const localText = '本地样式 🌱'
const cloudText = '云端样式 📘'
const root = '/同步📁'
const configDir = '.配置⚙️'

async function fixture(localPath = '示例📁/条目🌿.md') {
	const clock = createMemoryClock()
	const vault = new MemoryVault({ clock, configDir })
	vault.seedFolder(getLocalStateDir(configDir))
	const remote = new MemoryWebDAV({ clock })
	const remotePath = `${root}/${localPath}`
	vault.seedFile(localPath, localText)
	remote.seedFile(remotePath, cloudText)
	const localStat = await statVaultItem(vault.vault, localPath)
	const remoteStat = await statWebDAVItem(remote.client, remotePath)
	if (!localStat || localStat.isDir || remoteStat.isDir)
		throw new Error('Expected two files')
	const localContentHash = await sha256Hex(new TextEncoder().encode(localText))
	const copyPath = buildConflictCopyPath(localPath, localContentHash)
	const snapshot = {
		localStat,
		remoteStat,
		localBuffer: new TextEncoder().encode(localText).buffer,
		remoteBuffer: new TextEncoder().encode(cloudText).buffer,
	}
	const publish = (allowsCopyPath?: (path: string) => boolean) =>
		publishSafeConflictCopy(
			{ vault: vault.vault, webdav: remote.client },
			snapshot,
			allowsCopyPath,
			new SyncLocalState(
				vault.vault,
				'账号🌱',
				'https://example.test/dav',
				root,
			),
		)
	return {
		clock,
		vault,
		remote,
		localPath,
		remotePath,
		copyPath,
		remoteCopyPath: `${root}/${copyPath}`,
		publish,
	}
}

describe('safe conflict copies', () => {
	it.each([
		['目录📁/条目🌱.md', '目录📁/条目🌱-NSConflict-1234abcd.md'],
		[
			'目录📁/条目🌱-NSConflict-a1a1a1a.md',
			'目录📁/条目🌱-NSConflict-a1a1a1a-NSConflict-1234abcd.md',
		],
		[
			'目录📁/条目🌱-冲突-成员甲.md',
			'目录📁/条目🌱-冲突-成员甲-NSConflict-1234abcd.md',
		],
		['归档📦/草案.v2.tar.gz', '归档📦/草案.v2.tar-NSConflict-1234abcd.gz'],
		['目录📁/条目🌱', '目录📁/条目🌱-NSConflict-1234abcd'],
	])(
		'derives a Nutstore-style fingerprinted copy name from %s',
		(path, expected) => {
			expect(buildConflictCopyPath(path, '1234ABCD5678')).toBe(expected)
			expect(isConflictCopyPath(expected)).toBe(true)
			expect(isConflictCopyPath('目录📁/条目🌱.md')).toBe(false)
		},
	)

	it.each([
		[
			'note-NSConflict-1234abcd.md',
			{
				originalPath: 'note.md',
				label: 'NSConflict-1234abcd',
				hash: '1234abcd',
			},
		],
		[
			'./root-NSConflict-deadbeef.md',
			{
				originalPath: 'root.md',
				label: 'NSConflict-deadbeef',
				hash: 'deadbeef',
			},
		],
		[
			'归档📦/笔记🌱/草案.v2.tar-NSConflict-cafe1234.gz',
			{
				originalPath: '归档📦/笔记🌱/草案.v2.tar.gz',
				label: 'NSConflict-cafe1234',
				hash: 'cafe1234',
			},
		],
		[
			'目录📁/扩展名无-NSConflict-9988aabb',
			{
				originalPath: '目录📁/扩展名无',
				label: 'NSConflict-9988aabb',
				hash: '9988aabb',
			},
		],
		[
			'a-NSConflict-11111111-NSConflict-22222222.md',
			{
				originalPath: 'a-NSConflict-11111111.md',
				label: 'NSConflict-22222222',
				hash: '22222222',
			},
		],
		[
			'归档📦/草案 🌿-NSConflict-ABCD1234.md',
			{
				originalPath: '归档📦/草案 🌿.md',
				label: 'NSConflict-ABCD1234',
				hash: 'abcd1234',
			},
		],
		[
			'归档📦/草案 🌿-NSConflict.md',
			{ originalPath: '归档📦/草案 🌿.md', label: 'NSConflict' },
		],
		[
			'归档📦/草案 🌿-冲突-成员甲.docx',
			{ originalPath: '归档📦/草案 🌿.docx', label: '冲突-成员甲' },
		],
		[
			'归档📦/笔记 🧭-NSConflict2514-成员乙-mac13.3.1.json',
			{
				originalPath: '归档📦/笔记 🧭.json',
				label: 'NSConflict2514-成员乙-mac13.3.1',
			},
		],
		[
			'归档📦/图例 🎨-conflict.txt',
			{ originalPath: '归档📦/图例 🎨.txt', label: 'conflict' },
		],
		[
			'归档📦/条目 🌱-冲突-草稿-NSConflict-成员丙.md',
			{
				originalPath: '归档📦/条目 🌱-冲突-草稿.md',
				label: 'NSConflict-成员丙',
			},
		],
		[
			'归档📦/条目 🌱-NSConflict',
			{ originalPath: '归档📦/条目 🌱', label: 'NSConflict' },
		],
	])(
		'parses conflict copy path %s back to original and label',
		(path, expected) => {
			const parsed = parseConflictCopyPath(path)
			expect(parsed).toEqual(expected)
			expect(parsed?.originalPath.startsWith('./')).toBe(false)
			expect(isConflictCopyPath(path)).toBe(true)
		},
	)

	it.each([
		'note.md',
		'note.conflict-1234abcd.md',
		'目录📁/条目🌱.conflict-旧.md',
		'目录📁/条目🌱.conflict-draft.md',
		'目录📁/条目🌱-冲突记录.md',
		'目录📁/条目🌱-NSConflictX.md',
		'目录📁/-NSConflict.md',
		'.conflict-1234abcd.md',
		'.conflict-1234abcd',
		'folder/plain-file',
	])('returns null for non-conflict path %s', (path) => {
		expect(parseConflictCopyPath(path)).toBeNull()
		expect(isConflictCopyPath(path)).toBe(false)
	})

	it('requires the original sibling unless the copy has an exact fingerprint suffix', () => {
		const genericPath = '目录📁/条目 🌱-NSConflict-成员甲.md'
		expect(resolveConflictCopyPath(genericPath, () => false)).toBeNull()
		expect(
			resolveConflictCopyPath(
				genericPath,
				(originalPath) => originalPath === '目录📁/条目 🌱.md',
			),
		).toEqual({
			originalPath: '目录📁/条目 🌱.md',
			label: 'NSConflict-成员甲',
		})

		const fingerprintPath = '目录📁/条目 🌱-NSConflict-1234abcd.md'
		expect(resolveConflictCopyPath(fingerprintPath, () => false)).toEqual({
			originalPath: '目录📁/条目 🌱.md',
			label: 'NSConflict-1234abcd',
			hash: '1234abcd',
		})
		expect(
			resolveConflictCopyPath(
				fingerprintPath,
				(originalPath) => originalPath === '目录📁/条目 🌱.md',
			),
		).toEqual({
			originalPath: '目录📁/条目 🌱.md',
			label: 'NSConflict-1234abcd',
			hash: '1234abcd',
		})
	})

	it.each([`${configDir}/插件🌿.md`, '.agents/NUTSTORE-SYNC/草稿🌿.md'])(
		'does not create copies inside %s',
		async (path) => {
			const world = await fixture(path)
			await expect(world.publish()).rejects.toThrow('not available')
			expect(world.vault.mutations).toEqual([])
			expect(world.remote.mutatingOps).toEqual([])
		},
	)

	it.each([false, true])(
		'publishes via exclusive MOVE and verifies an already-published copy (retry: %s)',
		async (retry) => {
			const world = await fixture()
			const move = vi.spyOn(world.remote.client, 'moveFile')
			if (retry) {
				world.vault.seedFile(world.copyPath, localText)
				world.remote.seedFile(world.remoteCopyPath, localText)
			}
			const records = await world.publish()
			const staged = world.remote.mutatingOps.find(
				(op) => op.op === 'put',
			)?.path
			expect(staged).toMatch(/\.nutstore-sync-[\w-]+\.download$/)
			const { rules } = computeEffectiveFilterRulesFromParts(configDir, 'all', {
				rules: [
					{ type: 'include', expr: '**/*', options: { caseSensitive: false } },
				],
			})
			expect(
				isPathIncluded(
					staged!.slice(root.length + 1),
					compileFilterRules(rules),
				),
			).toBe(false)
			expect(move).toHaveBeenCalledWith(staged, world.remoteCopyPath, {
				overwrite: false,
			})
			expect(world.remote.readBytesDirect(staged!)).toBeUndefined()
			expect(world.vault.readTextDirect(world.localPath)).toBe(cloudText)
			expect(world.vault.readTextDirect(world.copyPath)).toBe(localText)
			expect(world.vault.mutations.map(({ op }) => op)).not.toContain('rename')
			expect(records.original.local.path).toBe(world.localPath)
			expect(records.copy.local.path).toBe(world.copyPath)
			expect(
				world.remote.ops
					.filter(({ op }) => op === 'get')
					.map(({ path }) => path),
			).toEqual(retry ? [world.remoteCopyPath] : [])
			if (retry)
				expect(
					world.vault.mutations
						.map(({ path }) => path)
						.filter((path) => !isLocalStatePath(path, configDir)),
				).toEqual([world.localPath])
		},
	)

	it.each(['put', 'propfind', 'move', 'collision'] as const)(
		'leaves the original untouched and cleans staging on %s failure',
		async (failure) => {
			const world = await fixture()
			if (failure === 'collision')
				world.remote.seedFile(world.remoteCopyPath, '其他样式 🎨')
			else
				world.remote.addFault({
					op: failure,
					pathPattern: /\.download$/,
					error: { status: 500 },
				})
			await expect(world.publish()).rejects.toThrow()
			expect(world.vault.readTextDirect(world.localPath)).toBe(localText)
			expect(
				world.vault.mutations.some(({ path }) => path === world.localPath),
			).toBe(false)
			const staged = world.remote.mutatingOps.find(
				(op) => op.op === 'put',
			)?.path
			expect(staged).toBeDefined()
			expect(world.remote.readBytesDirect(staged!)).toBeUndefined()
			if (failure === 'collision')
				expect(
					new TextDecoder().decode(
						world.remote.readBytesDirect(world.remoteCopyPath),
					),
				).toBe('其他样式 🎨')
		},
	)

	it('leaves both originals untouched when the destination is out of scope', async () => {
		const world = await fixture()
		const allowsCopyPath = vi.fn(() => false)
		await expect(world.publish(allowsCopyPath)).rejects.toThrow('unavailable')
		expect(allowsCopyPath).toHaveBeenCalledWith(world.copyPath)
		expect(world.vault.mutations).toEqual([])
		expect(world.remote.mutatingOps).toEqual([])
	})

	it.each(['exact', 'case alias'] as const)(
		'refuses to overwrite an occupied %s local destination',
		async (kind) => {
			const world = await fixture()
			const occupied =
				kind === 'exact' ? world.copyPath : world.copyPath.replace('.md', '.MD')
			world.vault.seedFile(occupied, '其他样式 🎨')
			await expect(world.publish()).rejects.toThrow('occupied')
			expect(world.vault.readTextDirect(occupied)).toBe('其他样式 🎨')
			expect(world.vault.mutations).toEqual([])
			expect(world.remote.mutatingOps).toEqual([])
		},
	)

	it.each(['local-stat', 'local-bytes'] as const)(
		'rejects a stale %s snapshot before publication',
		async (side) => {
			const world = await fixture()
			if (side === 'local-stat') world.clock.advance(2_000)
			world.vault.seedFile(world.localPath, '本地样式 🎨')
			await expect(world.publish()).rejects.toThrow('snapshot changed')
			expect(world.vault.mutations).toEqual([])
			expect(world.remote.mutatingOps).toEqual([])
		},
	)

	it.each(['remote', 'local'] as const)(
		'does not clobber an original when the %s snapshot drifts during copy publication',
		async (side) => {
			const world = await fixture()
			const move = world.remote.client.moveFile.bind(world.remote.client)
			vi.spyOn(world.remote.client, 'moveFile').mockImplementation(
				async (...args) => {
					await move(...args)
					if (side === 'remote')
						world.remote.seedFile(world.remotePath, '云端样式 🎨')
					else world.vault.seedFile(world.localPath, '本地样式 🎨')
				},
			)
			await expect(world.publish()).rejects.toThrow('snapshot changed')
			expect(world.vault.readTextDirect(world.localPath)).toBe(
				side === 'local' ? '本地样式 🎨' : localText,
			)
			expect(world.vault.readTextDirect(world.copyPath)).toBe(localText)
			expect(
				new TextDecoder().decode(
					world.remote.readBytesDirect(world.remotePath),
				),
			).toBe(side === 'remote' ? '云端样式 🎨' : cloudText)
		},
	)
})
