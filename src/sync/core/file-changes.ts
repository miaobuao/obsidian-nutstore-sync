import { hasKnownFileSize, type StatModel } from '~/model/stat.model'
import { isDigest } from '~/model/sync-record.model'
import { isSameTime } from '~/utils/is-same-time'
import { isStrongFileEtag } from './file-equality'
import type {
	SyncDecisionInput,
	SyncRecordItem,
} from '../decision/sync-decision.interface'

export type RemoteChangeStatus = 'unchanged' | 'changed' | 'unverified'

/**
 * Whether a file's stat metadata diverged from its recorded baseline.
 * Checks both mtime and byte size so same-second edits or mtime-preserving
 * moves onto an existing path are never mistaken for unchanged files.
 */
export function hasFileMetadataChanged(
	current: Extract<StatModel, { isDir: false }>,
	recorded: StatModel,
): boolean {
	if (recorded.isDir) {
		return true
	}
	return (
		!isSameTime(current.mtime, recorded.mtime) ||
		!hasKnownFileSize(current) ||
		!hasKnownFileSize(recorded) ||
		current.size !== recorded.size
	)
}

/**
 * Single authoritative evaluation of remote file state against a recorded baseline.
 * - Both sides carry `etag` → compares `etag` verbatim (ignores `mtime`).
 * - Missing or weak ETag → unverified: metadata cannot authorize an overwrite or deletion.
 */
export function evaluateRemoteFileChange(
	current: Extract<StatModel, { isDir: false }>,
	recorded: StatModel,
): RemoteChangeStatus {
	if (recorded.isDir) {
		return 'changed'
	}
	if (isStrongFileEtag(current.etag) && isStrongFileEtag(recorded.etag)) {
		return current.etag === recorded.etag ? 'unchanged' : 'changed'
	}
	return 'unverified'
}

/**
 * All policies use the same evidence: local snapshots can disprove mtime changes;
 * remote changes rely on verbatim ETags (with three-state legacy fallback).
 */
export async function getFileChanges(
	input: SyncDecisionInput,
	local: Extract<StatModel, { isDir: false }>,
	remote: Extract<StatModel, { isDir: false }>,
	record: SyncRecordItem,
	localHash?: string | null,
): Promise<{
	localChanged: boolean
	remoteStatus: RemoteChangeStatus
	remoteChanged: boolean
}> {
	const localMtimeChanged = !isSameTime(local.mtime, record.local.mtime)
	const localSizeChanged =
		!record.local.isDir && local.size !== record.local.size
	const remoteStatus = evaluateRemoteFileChange(remote, record.remote)
	const remoteChanged = remoteStatus === 'changed'
	let localChanged = localMtimeChanged || localSizeChanged
	let contentCheck = localSizeChanged ? 'size-differs' : 'mtime-unchanged'
	if (localMtimeChanged && !localSizeChanged) {
		contentCheck = 'no-base'
		const recordedHash = record.contentHash
		if (isDigest(recordedHash)) {
			const observedHash =
				localHash === undefined
					? await input.getLocalContentHash(local.path, local.size, local.mtime)
					: localHash
			contentCheck = 'content-unavailable'
			if (isDigest(observedHash)) {
				localChanged = observedHash !== recordedHash
				contentCheck = localChanged ? 'content-differs' : 'content-equal'
			}
		}
	}
	if (localMtimeChanged || localSizeChanged || remoteStatus !== 'unchanged') {
		input.logger.debug({
			reason: 'recorded file change evaluation',
			localPath: local.path,
			local: { mtime: local.mtime, size: local.size },
			remote: { mtime: remote.mtime, size: remote.size, etag: remote.etag },
			recordedLocal: {
				mtime: record.local.mtime,
				size: record.local.isDir ? undefined : record.local.size,
			},
			recordedRemote: {
				mtime: record.remote.mtime,
				size: record.remote.isDir ? undefined : record.remote.size,
				etag: record.remote.isDir ? undefined : record.remote.etag,
			},
			localMtimeChanged,
			contentCheck,
			localChanged,
			remoteStatus,
			remoteChanged,
		})
	}
	return { localChanged, remoteStatus, remoteChanged }
}
