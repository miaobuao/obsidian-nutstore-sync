import { describe, expect, it } from 'vitest'
import { parsePropfindXml } from '~/api/webdav'
import { hasKnownFileSize } from '~/model/stat.model'
import { SyncMode } from '~/settings'
import { SyncLocalState } from '~/storage/sync-state'
import { SyncRecord } from '~/storage/sync-record'
import { buildConflictCopyPath } from '~/sync/core/conflict-copy'
import { areLooseEqualFiles } from '~/sync/core/loose-equality'
import ConflictResolveTask, {
	ConflictStrategy,
} from '~/sync/tasks/conflict-resolve.task'
import {
	computeEffectiveFilterRulesFromParts,
	getConfigDirSystemTraversalRules,
} from '~/utils/config-dir-rules'
import { fileStatToStatModel } from '~/utils/file-stat-to-stat-model'
import { compileFilterRules, isPathIncluded } from '~/utils/glob-match'
import { sha256Hex } from '~/utils/sha256'
import { statWebDAVItem } from '~/utils/stat-webdav-item'
import { createMemoryClock, MemoryVault } from '@test/harness/memory-vault'
import { MemoryWebDAV } from '@test/harness/memory-webdav'

const REMOTE_BASE_DIR = '/Vault'
const logger = { info() {}, debug() {}, warn() {}, error() {} }
const records = (vault: MemoryVault) =>
	new SyncRecord(
		new SyncLocalState(
			vault.vault,
			'账号🌱',
			'https://example.test/dav',
			REMOTE_BASE_DIR,
		),
	)

describe('PR1 safety guards: config exclusions, strict UTF-8, and unknown PROPFIND size', () => {
	it('excludes workspace-mobile.json and workspace.json case-insensitively in custom CJK/Emoji configDir', () => {
		const configDir = '.配置-🌿'
		const effective = computeEffectiveFilterRulesFromParts(configDir, 'all', {
			rules: [],
		})
		const compiled = compileFilterRules(effective.rules)

		expect(isPathIncluded(`${configDir}/workspace.json`, compiled)).toBe(false)
		expect(isPathIncluded(`${configDir}/WORKSPACE.JSON`, compiled)).toBe(false)
		expect(isPathIncluded(`${configDir}/workspace-mobile.json`, compiled)).toBe(
			false,
		)
		expect(isPathIncluded(`${configDir}/Workspace-Mobile.json`, compiled)).toBe(
			false,
		)
		expect(isPathIncluded(`${configDir}/app.json`, compiled)).toBe(true)

		const traversalRules = getConfigDirSystemTraversalRules(configDir)
		expect(
			traversalRules.find(
				(rule) => rule.expr === `${configDir}/workspace-mobile.json`,
			)?.options?.caseSensitive,
		).toBe(false)
	})

	it('preserves invalid UTF-8 bytes in a conflict copy instead of collapsing them to U+FFFD', async () => {
		const clock = createMemoryClock()
		const vault = new MemoryVault({ clock })
		const remote = new MemoryWebDAV({ clock })
		remote.seedDir(REMOTE_BASE_DIR)

		const filePath = '笔记/编码样本-🧪.txt'
		const prefix = new TextEncoder().encode('编码样本 🧪')
		const localBytes = new Uint8Array([...prefix, 0x80])
		const remoteBytes = new Uint8Array([...prefix, 0x81])
		const copyPath = buildConflictCopyPath(
			filePath,
			await sha256Hex(localBytes),
		)

		vault.seedFile(filePath, localBytes)
		remote.seedFile(`${REMOTE_BASE_DIR}/${filePath}`, remoteBytes)

		const task = new ConflictResolveTask({
			vault: vault.vault,
			webdav: remote.client,
			syncRecord: records(vault),
			logger,
			remoteBaseDir: REMOTE_BASE_DIR,
			localPath: filePath,
			remotePath: filePath,
			strategy: ConflictStrategy.NoConflictMerge,
		})

		const result = await task.exec()
		expect(result).toMatchObject({
			success: true,
			receipt: { kind: 'conflict-copy', copy: { local: { path: copyPath } } },
		})
		expect(new Uint8Array(await vault.adapter.readBinary(filePath))).toEqual(
			remoteBytes,
		)
		expect(remote.readBytesDirect(`${REMOTE_BASE_DIR}/${filePath}`)).toEqual(
			remoteBytes,
		)
		expect(new Uint8Array(await vault.adapter.readBinary(copyPath))).toEqual(
			localBytes,
		)
		expect(remote.readBytesDirect(`${REMOTE_BASE_DIR}/${copyPath}`)).toEqual(
			localBytes,
		)
	})

	it('reports a future-schema chat conflict without mutating either side', async () => {
		const clock = createMemoryClock()
		const vault = new MemoryVault({ clock })
		const remote = new MemoryWebDAV({ clock })
		const path = '.agents/nutstore-sync/sessions/图形🎨.json'
		const remotePath = `${REMOTE_BASE_DIR}/${path}`
		vault.seedFile(
			path,
			JSON.stringify({ schemaVersion: 999, title: '本地图例 🌿' }),
		)
		remote.seedFile(
			remotePath,
			JSON.stringify({ schemaVersion: 999, title: '云端图例 📘' }),
		)
		const task = new ConflictResolveTask({
			vault: vault.vault,
			webdav: remote.client,
			syncRecord: records(vault),
			logger,
			remoteBaseDir: REMOTE_BASE_DIR,
			localPath: path,
			remotePath,
			strategy: ConflictStrategy.NoConflictMerge,
		})

		expect(await task.exec()).toMatchObject({
			success: false,
			skipRecord: true,
			error: { message: 'Unsupported local chat session schemaVersion: 999' },
		})
		expect(vault.mutations).toEqual([])
		expect(remote.mutatingOps).toEqual([])
	})

	it('degrades corrupt non-UTF-8 base blob cleanly without injecting U+FFFD into valid UTF-8 merge', async () => {
		const clock = createMemoryClock()
		const vault = new MemoryVault({ clock })
		const remote = new MemoryWebDAV({ clock })
		remote.seedDir(REMOTE_BASE_DIR)

		const filePath = '配置/样本-🌿.json'
		const localText = JSON.stringify({ title: '本地 🌿' }, null, 2)
		const remoteText = JSON.stringify(
			{ title: '远端 📘', extra: true },
			null,
			2,
		)
		const syncRecord = records(vault)
		const corruptBase = await syncRecord.storage.storeBase(
			new Uint8Array([0xff, 0xfe, 0x80]).buffer,
		)

		vault.seedFile(filePath, localText)
		remote.seedFile(`${REMOTE_BASE_DIR}/${filePath}`, remoteText)

		const task = new ConflictResolveTask({
			vault: vault.vault,
			webdav: remote.client,
			syncRecord,
			logger,
			remoteBaseDir: REMOTE_BASE_DIR,
			localPath: filePath,
			remotePath: filePath,
			strategy: ConflictStrategy.NoConflictMerge,
			record: {
				local: {
					path: filePath,
					basename: '样本-🌿.json',
					isDir: false,
					isDeleted: false,
					size: 3,
					mtime: clock.now() - 5000,
				},
				remote: {
					path: filePath,
					basename: '样本-🌿.json',
					isDir: false,
					isDeleted: false,
					size: 3,
					mtime: clock.now() - 5000,
					etag: 'old-etag',
				},
				base: { key: corruptBase },
			},
		})

		const result = await task.exec()
		expect(result.success).toBe(true)
		const merged = JSON.parse(await vault.adapter.read(filePath))
		expect(merged).toEqual({ title: '本地 🌿', extra: true })
	})

	it('distinguishes missing PROPFIND getcontentlength from true 0-byte files and avoids false 0-byte short-circuit', async () => {
		const xml = `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
  <d:response>
    <d:href>/dav/Vault/%E6%97%A0%E9%95%BF%E5%BA%A6-%F0%9F%8C%B1.md</d:href>
    <d:propstat>
      <d:prop>
        <d:resourcetype/>
        <d:getlastmodified>Mon, 07 Dec 2026 06:00:00 GMT</d:getlastmodified>
        <d:getetag>etag-missing-len</d:getetag>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
  <d:response>
    <d:href>/dav/Vault/empty.md</d:href>
    <d:propstat>
      <d:prop>
        <d:resourcetype/>
        <d:getcontentlength>0</d:getcontentlength>
        <d:getlastmodified>Mon, 07 Dec 2026 06:00:00 GMT</d:getlastmodified>
        <d:getetag>etag-zero</d:getetag>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
</d:multistatus>`

		const parsed = parsePropfindXml(xml, '/dav').map(fileStatToStatModel)
		const unknownLen = parsed.find((s) => s.path.includes('无长度-🌱.md'))
		const trueZero = parsed.find((s) => s.path.endsWith('empty.md'))

		expect(unknownLen && !unknownLen.isDir).toBe(true)
		expect(trueZero && !trueZero.isDir).toBe(true)
		if (!unknownLen || unknownLen.isDir || !trueZero || trueZero.isDir) {
			throw new Error('expected file stats')
		}

		expect(unknownLen.sizeUnknown).toBe(true)
		expect(hasKnownFileSize(unknownLen)).toBe(false)
		expect(trueZero.sizeUnknown).toBeUndefined()
		expect(hasKnownFileSize(trueZero)).toBe(true)
		expect(trueZero.size).toBe(0)

		const emptyLocal = {
			path: unknownLen.path,
			basename: unknownLen.basename,
			isDir: false as const,
			isDeleted: false,
			mtime: 100,
			size: 0,
		}
		expect(areLooseEqualFiles(SyncMode.LOOSE, emptyLocal, unknownLen)).toBe(
			false,
		)
		expect(areLooseEqualFiles(SyncMode.LOOSE, emptyLocal, trueZero)).toBe(true)

		// ConflictResolveTask must NOT short-circuit when local is 0 bytes and remote size is unknown
		const clock = createMemoryClock()
		const vault = new MemoryVault({ clock })
		const remote = new MemoryWebDAV({ clock })
		remote.seedDir(REMOTE_BASE_DIR)
		const filePath = '无长度-🌱.md'
		const remoteText = '远端非空内容 📘\n'
		vault.seedFile(filePath, '')
		remote.seedFile(`${REMOTE_BASE_DIR}/${filePath}`, remoteText)
		const realRemote = await statWebDAVItem(
			remote.client,
			`${REMOTE_BASE_DIR}/${filePath}`,
		)
		expect(realRemote.isDir).toBe(false)
		if (realRemote.isDir) throw new Error('expected file')

		const task = new ConflictResolveTask({
			vault: vault.vault,
			webdav: remote.client,
			syncRecord: records(vault),
			logger,
			remoteBaseDir: REMOTE_BASE_DIR,
			localPath: filePath,
			remotePath: filePath,
			strategy: ConflictStrategy.ServerPriority,
			remoteStat: {
				...realRemote,
				path: filePath,
				size: 0,
				sizeUnknown: true,
			},
		})

		const result = await task.exec()
		expect(result.success).toBe(true)
		expect(await vault.adapter.read(filePath)).toBe(remoteText)
		if (result.success && result.receipt?.kind === 'synced') {
			expect(result.receipt.remote.isDir).toBe(false)
			if (!result.receipt.remote.isDir) {
				expect(result.receipt.remote.size).toBe(
					new TextEncoder().encode(remoteText).byteLength,
				)
				expect(result.receipt.remote.sizeUnknown).toBeUndefined()
			}
		}
	})

	it('does not record local-priority upload as synced when a concurrent same-size overwrite lands after PUT', async () => {
		const clock = createMemoryClock()
		const vault = new MemoryVault({ clock })
		const remote = new MemoryWebDAV({ clock })
		remote.seedDir(REMOTE_BASE_DIR)
		const filePath = '冲突样本 🌱.md'
		const localText = 'alpha 中文 🌱\n'
		const remoteText = 'bravo 中文 📘\n'
		expect(new TextEncoder().encode(localText).byteLength).toBe(
			new TextEncoder().encode(remoteText).byteLength,
		)
		vault.seedFile(filePath, localText)
		remote.seedFile(`${REMOTE_BASE_DIR}/${filePath}`, remoteText)
		let overwritten = false
		remote.onAfterOp = (op) => {
			if (
				!overwritten &&
				op.op === 'put' &&
				op.path === `${REMOTE_BASE_DIR}/${filePath}`
			) {
				overwritten = true
				remote.seedFile(`${REMOTE_BASE_DIR}/${filePath}`, remoteText)
			}
		}
		const task = new ConflictResolveTask({
			vault: vault.vault,
			webdav: remote.client,
			syncRecord: records(vault),
			logger,
			remoteBaseDir: REMOTE_BASE_DIR,
			localPath: filePath,
			remotePath: filePath,
			strategy: ConflictStrategy.LocalPriority,
		})

		expect(await task.exec()).toEqual({
			success: true,
			receipt: { kind: 'unverified' },
		})
		expect(overwritten).toBe(true)
	})
})
