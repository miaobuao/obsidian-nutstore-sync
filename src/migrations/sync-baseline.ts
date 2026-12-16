import type { Vault } from 'obsidian'
import { objectHash, sha256 } from 'ohash'
import { join } from 'path-browserify'
import type { StatModel } from '~/model/stat.model'
import { isDigest, type SyncRecordModel } from '~/model/sync-record.model'
import { createIndexedDbStorage } from '~/storage/indexed-db-storage'
import { PLUGIN_CACHE_DB_NAME } from '~/storage/kv'
import {
	getAdapterPathMutex,
	getLocalStateDir,
	LocalState,
} from '~/storage/local-state'
import type { SyncLocalState } from '~/storage/sync-state'
import logger from '~/utils/logger'
import { sha256Base64 } from '~/utils/sha256'
import { stdRemotePath } from '~/utils/std-remote-path'
import { runMigration } from './linear'

export const legacySyncRecordKV = createIndexedDbStorage<
	Map<string, SyncRecordModel>
>(PLUGIN_CACHE_DB_NAME, 'sync_record')
export const legacyBaseBlobKV = createIndexedDbStorage<Blob>(
	PLUGIN_CACHE_DB_NAME,
	'base_blob_store',
)

type MigrationState = { version: 0; binding?: string } | { version: 1 }

function withoutUnavailableBases(
	record: SyncRecordModel,
	availableBases: ReadonlySet<string>,
): SyncRecordModel {
	const isFile = !record.local.isDir && !record.remote.isDir
	const keepBase = isFile && record.base && availableBases.has(record.base.key)
	const keepConflictBase =
		isFile && record.conflictBase && availableBases.has(record.conflictBase.key)
	if (
		Boolean(keepBase) === Boolean(record.base) &&
		Boolean(keepConflictBase) === Boolean(record.conflictBase)
	) {
		return record
	}
	const contentHash = isFile
		? (record.contentHash ?? record.base?.key)
		: undefined
	return {
		local: record.local,
		remote: record.remote,
		...(keepBase ? { base: record.base } : {}),
		...(keepConflictBase ? { conflictBase: record.conflictBase } : {}),
		...(contentHash ? { contentHash } : {}),
	}
}

function sanitizeLegacyStat(raw: unknown): StatModel | undefined {
	if (!raw || typeof raw !== 'object') return undefined
	const stat = raw as Partial<StatModel>
	if (
		typeof stat.path !== 'string' ||
		typeof stat.basename !== 'string' ||
		typeof stat.isDeleted !== 'boolean'
	) {
		return undefined
	}
	if (stat.isDir === true) {
		return {
			path: stat.path,
			basename: stat.basename,
			isDir: true,
			isDeleted: stat.isDeleted,
			...(typeof stat.mtime === 'number' && Number.isFinite(stat.mtime)
				? { mtime: stat.mtime }
				: {}),
		}
	}
	if (stat.isDir !== false) return undefined
	const hasKnownSize =
		!stat.sizeUnknown &&
		typeof stat.size === 'number' &&
		Number.isSafeInteger(stat.size) &&
		stat.size >= 0
	return {
		path: stat.path,
		basename: stat.basename,
		isDir: false,
		isDeleted: stat.isDeleted,
		mtime:
			typeof stat.mtime === 'number' && Number.isFinite(stat.mtime)
				? stat.mtime
				: 0,
		size: hasKnownSize ? stat.size! : 0,
		...(hasKnownSize ? {} : { sizeUnknown: true as const }),
		...(stat.etag === null ||
		(typeof stat.etag === 'string' && stat.etag.length > 0)
			? { etag: stat.etag }
			: {}),
		...(typeof stat.revision === 'number' && Number.isFinite(stat.revision)
			? { revision: stat.revision }
			: {}),
	}
}

function sanitizeLegacyRecord(raw: unknown): SyncRecordModel | undefined {
	if (!raw || typeof raw !== 'object') return undefined
	const record = raw as {
		local?: unknown
		remote?: unknown
		base?: unknown
		conflictBase?: unknown
		contentHash?: unknown
	}
	const local = sanitizeLegacyStat(record.local)
	const remote = sanitizeLegacyStat(record.remote)
	if (!local || !remote) return undefined
	const rawBase =
		record.base && typeof record.base === 'object'
			? (record.base as { key?: unknown })
			: undefined
	const base =
		rawBase && isDigest(rawBase.key) ? { key: rawBase.key } : undefined
	const rawConflictBase =
		record.conflictBase && typeof record.conflictBase === 'object'
			? (record.conflictBase as {
					key?: unknown
					originalContentHash?: unknown
				})
			: undefined
	const conflictBase =
		rawConflictBase &&
		isDigest(rawConflictBase.key) &&
		isDigest(rawConflictBase.originalContentHash)
			? {
					key: rawConflictBase.key,
					originalContentHash: rawConflictBase.originalContentHash,
				}
			: undefined
	const contentHash = isDigest(record.contentHash)
		? record.contentHash
		: undefined
	return {
		local,
		remote,
		...(base ? { base } : {}),
		...(conflictBase ? { conflictBase } : {}),
		...(contentHash ? { contentHash } : {}),
	}
}

function legacyBaselineStateFiles(vault: Vault, remoteBaseDir: string) {
	const namespace = objectHash({
		vaultName: vault.getName(),
		remoteBaseDir: stdRemotePath(remoteBaseDir),
	})
	const directoryName = sha256(namespace)
	const directory = join(
		getLocalStateDir(vault.configDir),
		'legacy-baseline',
		directoryName,
	)
	const claim = new LocalState(
		vault,
		join(directory, 'binding.json'),
		(value): value is string =>
			typeof value === 'string' && /^[0-9a-f]{64}$/.test(value),
	)
	const checkpoint = new LocalState(
		vault,
		join(directory, 'v1.json'),
		(value): value is 1 => value === 1,
	)
	return { namespace, directory, claim, checkpoint }
}

async function readMigrationState(
	vault: Vault,
	checkpoint: LocalState<1>,
	claim: LocalState<string>,
): Promise<MigrationState> {
	// A resolved marker means the legacy baseline has been migrated or explicitly
	// skipped and must not be read again.
	if (await vault.adapter.exists(checkpoint.path))
		return { version: 1 as const }
	const owner = await claim.read()
	if (owner.damaged) {
		logger.warn(
			`Unreadable legacy baseline binding, clearing it: ${claim.path}`,
		)
		await claim.clear()
		return { version: 0, binding: undefined }
	}
	return { version: 0, binding: owner.value }
}

export async function markLegacySyncBaselineSkipped(
	vault: Vault,
	remoteBaseDir: string,
	binding?: string,
) {
	const { directory, claim, checkpoint } = legacyBaselineStateFiles(
		vault,
		remoteBaseDir,
	)
	await getAdapterPathMutex(vault.adapter, directory).runExclusive(async () => {
		if (binding !== undefined) {
			const state = await readMigrationState(vault, checkpoint, claim)
			if (state.version === 1) return
			if (state.binding && state.binding !== binding) return
		}
		await claim.clear()
		await checkpoint.write(1)
	})
}

export async function migrateSyncBaseline(
	vault: Vault,
	remoteBaseDir: string,
	binding: string,
	target: Pick<SyncLocalState, 'baseline' | 'getBase' | 'storeBase'>,
): Promise<boolean> {
	const { namespace, directory, claim, checkpoint } = legacyBaselineStateFiles(
		vault,
		remoteBaseDir,
	)

	return getAdapterPathMutex(vault.adapter, directory).runExclusive(
		async () => {
			const state = await readMigrationState(vault, checkpoint, claim)
			if (state.version === 1) return true
			if (state.binding && state.binding !== binding) return true

			// Skip a pre-existing disk baseline. A claimed migration can resume
			// against partially written buckets because its source is still intact.
			const unclaimed = state.binding === undefined
			const existing =
				unclaimed && (await vault.adapter.exists(target.baseline.directory))
			let records: Map<string, SyncRecordModel> | null = null
			if (!existing) {
				try {
					records = await legacySyncRecordKV.get(namespace)
				} catch (error) {
					logger.warn(
						'Could not read legacy sync baseline from IndexedDB, continuing without it',
						error,
					)
					return false
				}
				if (!legacySyncRecordKV.isUsingIndexedDb()) {
					logger.warn(
						'IndexedDB is inactive while checking legacy sync baseline, continuing without it',
					)
					return false
				}
			}

			await runMigration<MigrationState, 1>(state, 1, {
				0: async ({ binding: owner }) => {
					if (owner && !records?.size) {
						logger.warn(
							'Legacy sync baseline disappeared during migration, continuing with empty baseline',
						)
					}
					if (records instanceof Map && records.size > 0) {
						const sanitized = new Map<string, SyncRecordModel>()
						for (const [path, rawRecord] of records.entries()) {
							if (typeof path !== 'string') continue
							const clean = sanitizeLegacyRecord(rawRecord)
							if (clean) sanitized.set(path, clean)
						}
						if (sanitized.size > 0) {
							// The old key omitted account and endpoint. Claim it for the current
							// binding before writing any of its records.
							if (unclaimed) await claim.write(binding)
							const keys = new Set<string>()
							for (const record of sanitized.values()) {
								if (record.base) keys.add(record.base.key)
								if (record.conflictBase) keys.add(record.conflictBase.key)
							}
							const availableBases = new Set<string>()
							for (const key of keys) {
								if (await target.getBase(key)) {
									availableBases.add(key)
									continue
								}
								let bytes: ArrayBuffer
								try {
									const blob = await legacyBaseBlobKV.get(key)
									if (!legacyBaseBlobKV.isUsingIndexedDb() || !blob) continue
									bytes = await blob.arrayBuffer()
								} catch (error) {
									logger.warn(
										`Could not read legacy base blob ${key} from IndexedDB`,
										error,
									)
									continue
								}
								if ((await sha256Base64(bytes)) === key) {
									await target.storeBase(bytes)
									availableBases.add(key)
								}
							}
							for (const [path, record] of sanitized) {
								sanitized.set(
									path,
									withoutUnavailableBases(record, availableBases),
								)
							}
							await target.baseline.write(sanitized)
						}
					}
					await checkpoint.write(1)
					return { version: 1 as const }
				},
			})
			return true
		},
	)
}
