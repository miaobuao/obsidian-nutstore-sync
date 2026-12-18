import { dirname } from 'path-browserify'
import { isAbortError } from '~/utils/abort'
import { hasKnownFileSize, type StatModel } from '~/model/stat.model'
import { isDigest } from '~/model/sync-record.model'
import { matchesContentEtag } from '~/utils/content-etag'
import { evaluateRemoteFileChange } from './file-changes'
import type {
	SyncDecisionInput,
	SyncRecordItem,
} from '../decision/sync-decision.interface'
import type { BaseTask } from '../tasks/task.interface'

export interface RemovedRemoteFileCandidate {
	path: string
	remote: Extract<StatModel, { isDir: false }>
	record: SyncRecordItem
}

export interface AddedLocalFileCandidate {
	path: string
	local: Extract<StatModel, { isDir: false }>
}

export interface MatchedLocalFileMove {
	fromPath: string
	toPath: string
	/** Verified local snapshot matching the moved remote bytes at decision time. */
	expectedLocal: Extract<StatModel, { isDir: false }>
	/**
	 * Verbatim remote ETag observed during planning; gates and verifies the MOVE.
	 * Always present: a move source must have been observed unchanged against a
	 * recorded ETag, which is what makes the pre-MOVE check meaningful.
	 */
	expectedRemoteEtag: string
	/** Verified SHA-256 content digest of the moved file. */
	expectedContentHash: string
}

interface MoveGroup {
	etag: string
	hash: string
	sources: AddedLocalFileCandidate[]
	destinations: AddedLocalFileCandidate[]
}

function comparePaths(a: AddedLocalFileCandidate, b: AddedLocalFileCandidate) {
	return a.path < b.path ? -1 : a.path > b.path ? 1 : 0
}

// A shared directory and basename would mean the same path, excluded up front.
const MATCH_TIERS: ((file: AddedLocalFileCandidate) => string)[] = [
	({ local }) => `${local.mtime}\0${local.basename}`,
	({ path, local }) => `${local.mtime}\0${dirname(path)}`,
	({ local }) => String(local.mtime),
	({ local }) => local.basename,
	({ path }) => dirname(path),
	() => '',
]

/** Only use MOVE when the recorded digest proves both the current remote
 * version and the new local bytes. Matching size alone cannot. */
export async function resolveLocalFileMoves(
	input: Pick<SyncDecisionInput, 'getLocalContentHash' | 'logger'>,
	removedCandidates: readonly RemovedRemoteFileCandidate[],
	addedCandidates: readonly AddedLocalFileCandidate[],
): Promise<{
	moves: MatchedLocalFileMove[]
	remainingRemoved: RemovedRemoteFileCandidate[]
	remainingAdded: AddedLocalFileCandidate[]
}> {
	if (removedCandidates.length === 0 || addedCandidates.length === 0) {
		return {
			moves: [],
			remainingRemoved: [...removedCandidates],
			remainingAdded: [...addedCandidates],
		}
	}

	// Unmatched paths are also the fallback tasks. A path on both sides of a
	// skewed snapshot must never participate in a MOVE chain.
	const removed = new Map(removedCandidates.map((file) => [file.path, file]))
	const added = new Map(addedCandidates.map((file) => [file.path, file]))
	const groups = new Map<number, Map<string, MoveGroup>>()
	for (const { path, record, remote } of removed.values()) {
		const { local } = record
		if (
			added.has(path) ||
			local.isDir ||
			!hasKnownFileSize(remote) ||
			remote.size <= 0 ||
			local.size !== remote.size ||
			!remote.etag ||
			evaluateRemoteFileChange(remote, record.remote) !== 'unchanged'
		)
			continue
		const hash = record.contentHash
		if (!isDigest(hash) || !matchesContentEtag(remote.etag, hash)) continue
		const byHash = groups.get(remote.size) ?? new Map<string, MoveGroup>()
		groups.set(remote.size, byHash)
		const group = byHash.get(hash) ?? {
			etag: remote.etag,
			hash,
			sources: [],
			destinations: [],
		}
		group.sources.push({ path, local })
		byHash.set(hash, group)
	}

	for (const candidate of added.values()) {
		const byHash = groups.get(candidate.local.size)
		if (!byHash || removed.has(candidate.path)) continue
		try {
			const hash = await input.getLocalContentHash(
				candidate.path,
				candidate.local.size,
				candidate.local.mtime,
			)
			if (hash) byHash.get(hash)?.destinations.push(candidate)
		} catch (error) {
			if (isAbortError(error)) throw error
			input.logger.debug({
				reason: 'failed reading local file for move detection',
				localPath: candidate.path,
				error: error instanceof Error ? error.message : String(error),
			})
		}
	}

	const moves: MatchedLocalFileMove[] = []
	for (const byHash of groups.values()) {
		for (const { sources, destinations, etag, hash } of byHash.values()) {
			if (!destinations.length) continue
			// Sort once. Popping the smallest source avoids a Cartesian product
			// even when a whole directory contains identical templates.
			sources.sort(comparePaths).reverse()
			destinations.sort(comparePaths)
			for (const keyOf of MATCH_TIERS) {
				const buckets = new Map<string, string[]>()
				for (const source of sources) {
					if (!removed.has(source.path)) continue
					const key = keyOf(source)
					const bucket = buckets.get(key)
					if (bucket) bucket.push(source.path)
					else buckets.set(key, [source.path])
				}
				if (!buckets.size) break
				for (const destination of destinations) {
					const { path: toPath, local } = destination
					if (!added.has(toPath)) continue
					const fromPath = buckets.get(keyOf(destination))?.pop()
					if (!fromPath) continue
					removed.delete(fromPath)
					added.delete(toPath)
					moves.push({
						fromPath,
						toPath,
						expectedLocal: local,
						expectedRemoteEtag: etag,
						expectedContentHash: hash,
					})
					input.logger.debug({
						reason: 'detected local file move',
						fromPath,
						toPath,
						size: local.size,
					})
				}
			}
		}
	}
	return {
		moves,
		remainingRemoved: [...removed.values()],
		remainingAdded: [...added.values()],
	}
}

/**
 * Resolves move pairs from file delete/add candidates and appends MoveRemote,
 * fallback RemoveRemote, and fallback Push tasks into `tasks`.
 */
export async function resolveAndAppendMoveTasks(
	input: Pick<
		SyncDecisionInput,
		'getLocalContentHash' | 'logger' | 'taskFactory' | 'remoteBaseDir'
	>,
	removedCandidates: readonly RemovedRemoteFileCandidate[],
	addedCandidates: readonly AddedLocalFileCandidate[],
	tasks: BaseTask[],
): Promise<void> {
	const { moves, remainingRemoved, remainingAdded } =
		await resolveLocalFileMoves(input, removedCandidates, addedCandidates)
	const { taskFactory, remoteBaseDir } = input
	for (const move of moves) {
		tasks.push(
			taskFactory.createMoveRemoteTask({
				fromLocalPath: move.fromPath,
				fromRemotePath: move.fromPath,
				localPath: move.toPath,
				remotePath: move.toPath,
				remoteBaseDir,
				expectedLocalStat: move.expectedLocal,
				expectedRemoteEtag: move.expectedRemoteEtag,
				expectedContentHash: move.expectedContentHash,
			}),
		)
	}
	for (const candidate of remainingRemoved) {
		tasks.push(
			taskFactory.createRemoveRemoteTask({
				remotePath: candidate.path,
				localPath: candidate.path,
				remoteBaseDir,
			}),
		)
	}
	for (const candidate of remainingAdded) {
		tasks.push(
			taskFactory.createPushTask({
				remotePath: candidate.path,
				localPath: candidate.path,
				remoteBaseDir,
			}),
		)
	}
}
