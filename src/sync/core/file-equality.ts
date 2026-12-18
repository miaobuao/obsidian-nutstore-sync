import { hasKnownFileSize, type StatModel } from '~/model/stat.model'
import {
	type FileSyncRecordModel,
	isDigest,
	isFileSyncRecordModel,
	type SyncRecordModel,
} from '~/model/sync-record.model'
import { looksLikeContentEtag, matchesContentEtag } from '~/utils/content-etag'
import type { BaseTask } from '../tasks/task.interface'
import type {
	SyncDecisionInput,
	TaskOptions,
} from '../decision/sync-decision.interface'

type FileStat = Extract<StatModel, { isDir: false }>

export function isStrongFileEtag(
	etag: string | null | undefined,
): etag is string {
	const trimmed = etag?.trim()
	return !!trimmed && trimmed !== '*' && !/^W\//i.test(trimmed)
}

/**
 * Only a content ETag that matches the record's SHA-256 proves that both
 * versions shared a verified baseline.
 */
export function hasVerifiedFileBaseline(
	record: SyncRecordModel,
): record is FileSyncRecordModel {
	if (!isFileSyncRecordModel(record)) return false
	const { local, remote, contentHash } = record
	return (
		!local.isDeleted &&
		!remote.isDeleted &&
		hasKnownFileSize(local) &&
		hasKnownFileSize(remote) &&
		local.size === remote.size &&
		isStrongFileEtag(remote.etag) &&
		isDigest(contentHash) &&
		matchesContentEtag(remote.etag, contentHash)
	)
}

export function matchesLocalFileSnapshot(
	local: FileStat,
	recorded: StatModel,
): boolean {
	return (
		!recorded.isDir &&
		hasKnownFileSize(local) &&
		hasKnownFileSize(recorded) &&
		local.size === recorded.size &&
		local.mtime === recorded.mtime
	)
}

/**
 * Compare content only when proof can come from an already observed file ETag.
 * A trusted, unchanged local snapshot may reuse its digest. Missing/opaque
 * ETags, unverified or unstable reads, and differing bytes never yield a noop.
 */
export async function compareFileForEquality(
	input: SyncDecisionInput,
	options: TaskOptions,
	local: FileStat,
	remote: FileStat,
	verifiedRecord?: SyncRecordModel,
): Promise<{ localHash: string | null; equalTask?: BaseTask } | undefined> {
	if (
		local.isDeleted ||
		remote.isDeleted ||
		!isStrongFileEtag(remote.etag) ||
		!looksLikeContentEtag(remote.etag) ||
		!hasKnownFileSize(local) ||
		(hasKnownFileSize(remote) && local.size !== remote.size)
	)
		return undefined
	const sameLocalSnapshot =
		verifiedRecord && matchesLocalFileSnapshot(local, verifiedRecord.local)
	if (
		sameLocalSnapshot &&
		!verifiedRecord.remote.isDir &&
		remote.etag === verifiedRecord.remote.etag
	) {
		// The ordinary unchanged fast path needs neither a task nor another hash.
		return undefined
	}
	const recordedHash = sameLocalSnapshot
		? verifiedRecord.contentHash
		: undefined
	const hash =
		recordedHash ??
		(await input.getLocalContentHash(local.path, local.size, local.mtime))
	if (!isDigest(hash)) return { localHash: null }
	if (!matchesContentEtag(remote.etag, hash)) return { localHash: hash }
	return {
		localHash: hash,
		equalTask: input.taskFactory.createNoopTask({
			...options,
			localStat: local,
			remoteStat: remote,
			contentHash: hash,
		}),
	}
}
