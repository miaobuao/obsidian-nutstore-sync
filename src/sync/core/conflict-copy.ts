import type { Vault } from 'obsidian'
import { toUint8Array } from 'js-base64'
import { basename, dirname, extname, join, normalize } from 'path-browserify'
import { v4 as uuid } from 'uuid'
import type { WebDAVClient } from 'webdav'
import { hasKnownFileSize, type StatModel } from '~/model/stat.model'
import type { SyncRecordModel } from '~/model/sync-record.model'
import type { SyncLocalState } from '~/storage/sync-state'
import { arrayBufferEquals } from '~/utils/array-buffer-equals'
import { contentEtagFromHash } from '~/utils/content-etag'
import {
	fetchRemoteFileBytes,
	uploadRemoteFile,
} from '~/utils/chunked-download'
import {
	emitLocalPathChanged,
	isAdapterPath,
	verifyAdapterBytes,
	writeLocalBinary,
} from '~/utils/local-vault-io'
import { extractHttpStatus } from '~/utils/nutstore-dav-error'
import { mkdirsVault } from '~/utils/mkdirs-vault'
import { sha256Base64 } from '~/utils/sha256'
import { statMatchingLocalFile, statVaultItem } from '~/utils/stat-vault-item'
import { statWebDAVItem } from '~/utils/stat-webdav-item'
import { computeBufferDigest } from '../utils/file-digest'
import { getPathCollisionKey } from './path-collisions'
import { allowsConflictCopy } from './path-classifier'

const COPY_HASH_LENGTH = 8
const NUTSTORE_COPY_SUFFIX =
	/^(.+)-(NSConflict\d*|冲突\d*|conflict\d*)((?:-.*)?)$/i
const NUTSTORE_FINGERPRINT_SUFFIX = /^NSConflict-([0-9a-f]{8})$/i

export interface ParsedConflictCopyPath {
	originalPath: string
	label: string
	/** Present only when the suffix is exactly NSConflict-<hash8>. */
	hash?: string
}

function withPathName(path: string, name: string): string {
	const dir = dirname(path)
	return dir === '.' || dir === '' ? name : join(dir, name)
}

function splitFileName(path: string) {
	const name = basename(path)
	const extension = extname(name)
	return {
		stem: name.slice(0, name.length - extension.length),
		extension,
	}
}

export function buildConflictCopyPath(
	originalPath: string,
	contentHashHex: string,
): string {
	const { stem, extension } = splitFileName(originalPath)
	const hash = contentHashHex.slice(0, COPY_HASH_LENGTH).toLowerCase()
	return withPathName(originalPath, `${stem}-NSConflict-${hash}${extension}`)
}

export function parseConflictCopyPath(
	path: string,
): ParsedConflictCopyPath | null {
	const { stem, extension } = splitFileName(path)
	const match = NUTSTORE_COPY_SUFFIX.exec(stem)
	if (!match) return null
	const [, originalStem, marker, trailing] = match
	if (!originalStem) return null
	const label = `${marker}${trailing ?? ''}`
	const fingerprint = NUTSTORE_FINGERPRINT_SUFFIX.exec(label)
	return {
		originalPath: withPathName(path, `${originalStem}${extension}`),
		label,
		...(fingerprint ? { hash: fingerprint[1].toLowerCase() } : {}),
	}
}

/**
 * Structural parse only. Conflict copies without the exact plugin fingerprint
 * suffix carry variable Nutstore client metadata, so callers with filesystem
 * access must use resolveConflictCopyPath to require the original sibling.
 */
export function isConflictCopyPath(path: string): boolean {
	return parseConflictCopyPath(path) !== null
}

export function resolveConflictCopyPath(
	path: string,
	hasOriginal: (originalPath: string) => boolean,
): ParsedConflictCopyPath | null {
	const parsed = parseConflictCopyPath(path)
	if (!parsed) return null
	if (!hasOriginal(parsed.originalPath) && !parsed.hash) return null
	return parsed
}

export function matchesConflictCopyHash(
	pathHash: string,
	contentHash: string,
): boolean {
	return conflictCopyHash(contentHash) === pathHash
}

function conflictCopyHash(contentHash: string): string {
	const prefix = toUint8Array(contentHash).subarray(0, COPY_HASH_LENGTH / 2)
	return Array.from(prefix, (byte) => byte.toString(16).padStart(2, '0')).join(
		'',
	)
}

type FileStat = Extract<StatModel, { isDir: false }>

function matchesCopy(
	stat: StatModel,
	size: number,
	expectedEtag: string,
): stat is FileStat & { etag: string } {
	return (
		!stat.isDir &&
		!!stat.etag &&
		stat.etag === expectedEtag &&
		hasKnownFileSize(stat) &&
		stat.size === size
	)
}

async function publishRemoteCopy(
	webdav: WebDAVClient,
	path: string,
	staging: string,
	bytes: ArrayBuffer,
	expectedEtag: string,
) {
	let moved = false
	try {
		await uploadRemoteFile({
			webdav,
			remotePath: staging,
			content: bytes,
		})
		const staged = await statWebDAVItem(webdav, staging)
		if (!matchesCopy(staged, bytes.byteLength, expectedEtag))
			throw new Error(`Could not verify staged conflict copy: ${path}`)
		try {
			await webdav.moveFile(staging, path, { overwrite: false })
			moved = true
		} catch (error) {
			if (extractHttpStatus(error) !== 409) throw error
			const existing = await statWebDAVItem(webdav, path)
			if (!matchesCopy(existing, bytes.byteLength, expectedEtag)) throw error
			const fetched = await fetchRemoteFileBytes({
				webdav,
				remotePath: path,
				remoteSize: existing.size,
				expectedEtag: existing.etag,
			})
			if (!arrayBufferEquals(fetched.bytes, bytes)) throw error
		}
	} finally {
		if (!moved)
			await webdav.deleteFile(staging).catch((error: unknown) => {
				if (extractHttpStatus(error) !== 404) throw error
			})
	}
}

export async function publishSafeConflictCopy(
	{ vault, webdav }: { vault: Vault; webdav: WebDAVClient },
	{
		localStat,
		remoteStat,
		localBuffer,
		remoteBuffer,
	}: {
		localStat: FileStat
		remoteStat: FileStat
		localBuffer: ArrayBuffer
		remoteBuffer: ArrayBuffer
	},
	allowsCopyPath: ((path: string) => boolean) | undefined,
	storage: SyncLocalState,
): Promise<{ original: SyncRecordModel; copy: SyncRecordModel }> {
	const { path: localPath, mtime } = localStat
	const { path: remotePath, etag } = remoteStat
	if (!allowsConflictCopy(normalize(localPath), vault.configDir))
		throw new Error(`Conflict copies are not available for ${localPath}`)
	if (!etag)
		throw new Error(`Cannot verify remote conflict snapshot: ${remotePath}`)
	const copyHash = await sha256Base64(localBuffer)
	const copyPath = buildConflictCopyPath(localPath, conflictCopyHash(copyHash))
	const copyKey = getPathCollisionKey(copyPath)
	if (
		allowsCopyPath?.(copyPath) === false ||
		copyKey === getPathCollisionKey(localPath)
	)
		throw new Error(`Conflict copy path is unavailable: ${copyPath}`)
	const directory = dirname(copyPath)
	const { files, folders } = await vault.adapter.list(
		directory === '.' ? '' : directory,
	)
	if (
		[...files, ...folders].some(
			(path) => path !== copyPath && getPathCollisionKey(path) === copyKey,
		)
	)
		throw new Error(`Conflict copy path is occupied: ${copyPath}`)
	const suffix = `.nutstore-sync-${uuid()}.download`
	const existingCopy = await statVaultItem(vault, copyPath)
	if (
		localStat.size !== localBuffer.byteLength ||
		!(await statMatchingLocalFile(vault, localPath, localBuffer, mtime))
	)
		throw new Error(`Local conflict snapshot changed: ${localPath}`)
	if (!existingCopy) {
		if (isAdapterPath(vault, copyPath)) {
			const staging = `${storage.directory}/staging/${suffix}`
			try {
				await mkdirsVault(vault, dirname(staging))
				await vault.adapter.writeBinary(staging, localBuffer)
				await verifyAdapterBytes(vault, staging, localBuffer)
				await vault.adapter.rename(staging, copyPath)
			} finally {
				if (await vault.adapter.exists(staging))
					await vault.adapter.remove(staging)
			}
		} else await vault.createBinary(copyPath, localBuffer)
		emitLocalPathChanged(copyPath)
	}
	if (!(await statMatchingLocalFile(vault, copyPath, localBuffer)))
		throw new Error(`Conflict copy path is occupied: ${copyPath}`)
	const remoteCopyPath = join(dirname(remotePath), basename(copyPath))
	const copyContentEtag = contentEtagFromHash(copyHash)
	await publishRemoteCopy(
		webdav,
		remoteCopyPath,
		`${remoteCopyPath}${suffix}`,
		localBuffer,
		copyContentEtag,
	)
	const currentCopy = await statWebDAVItem(webdav, remoteCopyPath)
	const currentOriginal = await statWebDAVItem(webdav, remotePath)
	const localCopy = await statMatchingLocalFile(vault, copyPath, localBuffer)
	if (
		!matchesCopy(currentCopy, localBuffer.byteLength, copyContentEtag) ||
		!localCopy
	)
		throw new Error(`Conflict copy changed: ${copyPath}`)
	if (
		currentOriginal.isDir ||
		currentOriginal.etag !== etag ||
		(hasKnownFileSize(currentOriginal) &&
			currentOriginal.size !== remoteBuffer.byteLength) ||
		!(await statMatchingLocalFile(vault, localPath, localBuffer, mtime))
	)
		throw new Error(`Conflict snapshot changed: ${localPath}`)
	await writeLocalBinary(vault, localPath, remoteBuffer, { verify: 'bytes' })
	const local = await statMatchingLocalFile(vault, localPath, remoteBuffer)
	if (!local)
		throw new Error(`Could not verify conflict resolution: ${localPath}`)
	const record = async (
		local: FileStat,
		remote: FileStat,
		bytes: ArrayBuffer,
	): Promise<SyncRecordModel> => {
		const { sizeUnknown: _, ...verified } = remote
		return {
			local,
			remote: {
				...verified,
				path: local.path,
				basename: local.basename,
				size: bytes.byteLength,
			},
			...(await computeBufferDigest(bytes, local.path, {
				configDir: vault.configDir,
				storeBase: (data) => storage.storeBase(data),
			})),
		}
	}
	return {
		original: await record(local, currentOriginal, remoteBuffer),
		copy: await record(localCopy, currentCopy, localBuffer),
	}
}
