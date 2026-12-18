import { isStatModel, type StatModel } from './stat.model'

export type DirStatModel = Extract<StatModel, { isDir: true }>
export type FileStatModel = Extract<StatModel, { isDir: false }>

export interface DirSyncRecordModel {
	local: DirStatModel
	remote: DirStatModel
	contentHash?: never
}

export interface FileSyncRecordModel {
	local: FileStatModel
	remote: FileStatModel
	/** SHA-256 base64 digest of file bytes. For mergeable files this is also the base blob key. */
	contentHash: string
}

export type SyncRecordModel = DirSyncRecordModel | FileSyncRecordModel

const DIGEST_PATTERN = /^[A-Za-z0-9+/]{43}=$/

export function isDigest(value: unknown): value is string {
	return typeof value === 'string' && DIGEST_PATTERN.test(value)
}

export function isFileSyncRecordModel(
	record: SyncRecordModel,
): record is FileSyncRecordModel {
	return !record.local.isDir
}

export function isSyncRecordModel(value: unknown): value is SyncRecordModel {
	if (!value || typeof value !== 'object') return false
	const record = value as {
		local?: unknown
		remote?: unknown
		contentHash?: unknown
	}
	if (!isStatModel(record.local) || !isStatModel(record.remote)) return false
	if (record.local.isDir) {
		return record.remote.isDir && record.contentHash === undefined
	}
	return !record.remote.isDir && isDigest(record.contentHash)
}
