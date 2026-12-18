import { groupBy } from 'es-toolkit'
import type { Vault } from 'obsidian'
import { sha256 } from 'ohash'
import { join } from 'path-browserify'
import type NutstorePlugin from '~/index'
import {
	markLegacySyncBaselineSkipped,
	migrateSyncBaseline,
} from '~/migrations/sync-baseline'
import {
	isDigest,
	isSyncRecordModel,
	type SyncRecordModel,
} from '~/model/sync-record.model'
import { getIOIdentity } from '~/modules/guard-io'
import type { AsyncMutex } from '~/utils/async-lock'
import { verifyAdapterBytes } from '~/utils/local-vault-io'
import { mkdirsVault } from '~/utils/mkdirs-vault'
import { normalizeVaultPath } from '~/utils/normalize-vault-path'
import { getNutstoreDavEndpoint } from '~/utils/nutstore-endpoints'
import { sha256Base64 } from '~/utils/sha256'
import { getSyncBindingKey } from '~/utils/sync-binding'
import { isTraversalCacheCompatible } from '~/utils/traversal-cache-compat'
import {
	getAdapterPathMutex,
	getLocalStateDir,
	getLocalStatePathScope,
	LocalState,
	type LocalStateHost,
} from './local-state'
import {
	createEncryptedLocalState,
	getLocalVaultCipher,
	type LocalVaultCipher,
} from './local-crypto'
import type { TraverseWebDAVCache } from './kv'

interface Snapshot {
	records: [string, SyncRecordModel][]
}

export const BASELINE_BUCKET_IDS = [
	'0',
	'1',
	'2',
	'3',
	'4',
	'5',
	'6',
	'7',
	'8',
	'9',
	'a',
	'b',
	'c',
	'd',
	'e',
	'f',
] as const

export type BaselineBucketId = (typeof BASELINE_BUCKET_IDS)[number]

const baselineBucketIdSet = new Set<string>(BASELINE_BUCKET_IDS)

function isBaselineBucketId(value: string): value is BaselineBucketId {
	return baselineBucketIdSet.has(value)
}

export function getBaselineBucketId(path: string): BaselineBucketId {
	const hash = sha256(normalizeVaultPath(path))
	const id = hash[0]
	if (!id || !isBaselineBucketId(id)) {
		throw new Error(`Invalid baseline bucket digest for path: ${path}`)
	}
	return id
}

function isBucketSnapshot(
	bucketId: BaselineBucketId,
	value: unknown,
): value is Snapshot {
	if (!value || typeof value !== 'object') return false
	const snapshot = value as Partial<Snapshot>
	return (
		Array.isArray(snapshot.records) &&
		snapshot.records.every(
			(entry) =>
				Array.isArray(entry) &&
				entry.length === 2 &&
				typeof entry[0] === 'string' &&
				getBaselineBucketId(entry[0]) === bucketId &&
				isSyncRecordModel(entry[1]),
		)
	)
}

const baselineDiskStates = new WeakMap<
	object,
	Map<string, Map<BaselineBucketId, BucketDiskState>>
>()

type BucketDiskState =
	{ kind: 'missing' } | { kind: 'damaged' } | { kind: 'valid'; raw: string }

export interface BaselineSnapshot {
	records: Map<string, SyncRecordModel>
	damaged: boolean
}

/**
 * 16-bucket sharded baseline store (`baseline/[0-f].json`) keyed by `sha256(path)[0]`.
 *
 * Reads all present buckets concurrently; writes and clears only buckets whose
 * serialized snapshot actually changed.
 */
export class BaselineStore {
	private readonly mutex: AsyncMutex
	private readonly vault: Vault
	private readonly buckets = new Map<BaselineBucketId, LocalState<Snapshot>>()

	private get diskState(): Map<BaselineBucketId, BucketDiskState> | undefined {
		return baselineDiskStates
			.get(getIOIdentity(this.vault.adapter))
			?.get(this.directory)
	}

	private set diskState(
		state: Map<BaselineBucketId, BucketDiskState> | undefined,
	) {
		const identity = getIOIdentity(this.vault.adapter)
		let dirs = baselineDiskStates.get(identity)
		if (!state) {
			dirs?.delete(this.directory)
			return
		}
		if (!dirs) {
			dirs = new Map()
			baselineDiskStates.set(identity, dirs)
		}
		dirs.set(this.directory, state)
	}

	constructor(
		private readonly host: LocalStateHost,
		readonly directory: string,
	) {
		this.vault = host.vault
		this.mutex = getAdapterPathMutex(host.vault.adapter, directory)
	}

	bucketPath(id: BaselineBucketId): string {
		return join(this.directory, `${id}.json`)
	}

	bucketPathFor(path: string): string {
		return this.bucketPath(getBaselineBucketId(path))
	}

	private bucket(id: BaselineBucketId): LocalState<Snapshot> {
		let state = this.buckets.get(id)
		if (!state) {
			state = createEncryptedLocalState(
				this.host,
				this.bucketPath(id),
				(value): value is Snapshot => isBucketSnapshot(id, value),
			)
			this.buckets.set(id, state)
		}
		return state
	}

	async read(): Promise<BaselineSnapshot> {
		return this.mutex.runExclusive(async () => {
			if (!(await this.vault.adapter.exists(this.directory))) {
				this.diskState = new Map(
					BASELINE_BUCKET_IDS.map((id) => [id, { kind: 'missing' }]),
				)
				return { records: new Map(), damaged: false }
			}
			const results = await Promise.all(
				BASELINE_BUCKET_IDS.map(async (id) => ({
					id,
					snapshot: await this.bucket(id).read(),
				})),
			)
			const nextDiskState = new Map<BaselineBucketId, BucketDiskState>()
			const records = new Map<string, SyncRecordModel>()
			let damaged = false
			for (const { id, snapshot } of results) {
				if (snapshot.damaged) {
					damaged = true
					nextDiskState.set(id, { kind: 'damaged' })
					continue
				}
				if (!snapshot.value) {
					nextDiskState.set(id, { kind: 'missing' })
					continue
				}
				nextDiskState.set(id, {
					kind: 'valid',
					raw: JSON.stringify(snapshot.value),
				})
				for (const [path, record] of snapshot.value.records) {
					records.set(path, record)
				}
			}
			this.diskState = nextDiskState
			return { records, damaged }
		})
	}

	async readRecord(path: string): Promise<SyncRecordModel | undefined> {
		return this.mutex.runExclusive(async () => {
			const { value, damaged } = await this.bucket(
				getBaselineBucketId(path),
			).read()
			if (damaged || !value) return undefined
			let found: SyncRecordModel | undefined
			for (const [entryPath, record] of value.records) {
				if (entryPath === path) found = record
			}
			return found
		})
	}

	async write(records: ReadonlyMap<string, SyncRecordModel>): Promise<void> {
		await this.mutex.runExclusive(async () => {
			const grouped: Partial<
				Record<BaselineBucketId, Array<[string, SyncRecordModel]>>
			> = groupBy([...records], ([path]) => getBaselineBucketId(path))
			if (!this.diskState) {
				const dirExists = await this.vault.adapter.exists(this.directory)
				const entries = dirExists
					? await Promise.all(
							BASELINE_BUCKET_IDS.map(
								async (id) =>
									[
										id,
										(await this.vault.adapter.exists(this.bucketPath(id)))
											? ({ kind: 'damaged' } as const)
											: ({ kind: 'missing' } as const),
									] as const,
							),
						)
					: BASELINE_BUCKET_IDS.map(
							(id) => [id, { kind: 'missing' } as const] as const,
						)
				this.diskState = new Map(entries)
			}
			const writes: Array<{
				id: BaselineBucketId
				snapshot: Snapshot
				raw: string
			}> = []
			const clears: BaselineBucketId[] = []
			for (const id of BASELINE_BUCKET_IDS) {
				const entries = grouped[id] ?? []
				const prev = this.diskState.get(id) ?? { kind: 'missing' }
				if (entries.length === 0) {
					if (prev.kind !== 'missing') clears.push(id)
					continue
				}
				entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
				const snapshot: Snapshot = { records: entries }
				const raw = JSON.stringify(snapshot)
				if (prev.kind !== 'valid' || prev.raw !== raw) {
					writes.push({ id, snapshot, raw })
				}
			}
			if (writes.length > 0) {
				await mkdirsVault(this.vault, this.directory)
			}
			const results = await Promise.allSettled([
				...writes.map(async ({ id, snapshot, raw }) => {
					try {
						await this.bucket(id).write(snapshot)
						this.diskState?.set(id, { kind: 'valid', raw })
					} catch (error) {
						this.diskState?.set(id, { kind: 'damaged' })
						throw error
					}
				}),
				...clears.map(async (id) => {
					try {
						await this.bucket(id).clear()
						this.diskState?.set(id, { kind: 'missing' })
					} catch (error) {
						this.diskState?.set(id, { kind: 'damaged' })
						throw error
					}
				}),
			])
			for (const result of results) {
				if (result.status === 'rejected') throw result.reason
			}
		})
	}

	async clear(): Promise<void> {
		await this.mutex.runExclusive(async () => {
			const adapter = this.vault.adapter
			if (await adapter.exists(this.directory)) {
				await adapter.rmdir(this.directory, true)
			}
			if (await adapter.exists(this.directory)) {
				throw new Error(`Local state removal did not verify: ${this.directory}`)
			}
			this.diskState = new Map(
				BASELINE_BUCKET_IDS.map((id) => [id, { kind: 'missing' }]),
			)
		})
	}
}

export class SyncLocalState {
	readonly directory: string
	readonly baseline: BaselineStore
	readonly traversal: LocalState<TraverseWebDAVCache>
	private baselinePreparation?: Promise<void>
	private legacyBaselineResolved = false
	private readonly binding: string
	private readonly vault: Vault
	private readonly cipher: LocalVaultCipher

	static async forPlugin(
		plugin: NutstorePlugin,
		vault: Vault = plugin.app.vault,
	) {
		const settings = { ...plugin.settings }
		const endpoint = getNutstoreDavEndpoint(settings)
		const remoteBaseDir = plugin.remoteBaseDir
		const connection = plugin.getConnectionSnapshot(settings)
		return new SyncLocalState(
			{ vault, secretStorage: plugin.app.secretStorage },
			await plugin.getRemoteAccountId(connection),
			endpoint,
			remoteBaseDir,
		)
	}

	constructor(
		host: LocalStateHost,
		account: string,
		endpoint: string,
		private readonly remoteBaseDir: string,
	) {
		this.vault = host.vault
		this.cipher = getLocalVaultCipher(host)
		this.binding = getSyncBindingKey(account, endpoint, remoteBaseDir)
		this.directory = join(
			getLocalStateDir(host.vault.configDir),
			'bindings',
			this.binding,
		)
		this.baseline = new BaselineStore(host, join(this.directory, 'baseline'))
		this.traversal = createEncryptedLocalState(
			host,
			join(this.directory, 'traversal.json'),
			(value): value is TraverseWebDAVCache =>
				isTraversalCacheCompatible(value, remoteBaseDir),
		)
	}

	async prepareBaseline() {
		this.baselinePreparation ??= migrateSyncBaseline(
			this.vault,
			this.remoteBaseDir,
			this.binding,
			this,
		)
			.then((resolved) => {
				this.legacyBaselineResolved = resolved
			})
			.catch((error) => {
				this.baselinePreparation = undefined
				throw error
			})
		await this.baselinePreparation
	}

	async resolveLegacyBaseline() {
		if (this.legacyBaselineResolved) return
		await markLegacySyncBaselineSkipped(
			this.vault,
			this.remoteBaseDir,
			this.binding,
		)
		this.legacyBaselineResolved = true
	}

	private get baseDirectory() {
		return join(this.directory, 'bases')
	}

	private basePath(key: string) {
		return join(this.baseDirectory, encodeURIComponent(key))
	}

	private async readVerifiedBaseLocked(path: string, key: string) {
		if (!(await this.vault.adapter.exists(path))) return null
		try {
			const stored = await this.vault.adapter.readBinary(path)
			const bytes = await this.cipher.decryptBinary(
				getLocalStatePathScope(this.vault.configDir, path),
				stored,
			)
			return (await sha256Base64(bytes)) === key ? new Blob([bytes]) : null
		} catch {
			return null
		}
	}

	async hasBase(key: string) {
		if (!isDigest(key)) return false
		return await this.vault.adapter.exists(this.basePath(key))
	}

	async getBase(key: string) {
		if (!isDigest(key)) return null
		const path = this.basePath(key)
		return getAdapterPathMutex(this.vault.adapter, path).runExclusive(() =>
			this.readVerifiedBaseLocked(path, key),
		)
	}

	async storeBase(bytes: ArrayBuffer) {
		const key = await sha256Base64(bytes)
		const path = this.basePath(key)
		await getAdapterPathMutex(this.vault.adapter, path).runExclusive(
			async () => {
				if (await this.readVerifiedBaseLocked(path, key)) return
				await mkdirsVault(this.vault, this.baseDirectory)
				const encrypted = await this.cipher.encryptBinary(
					getLocalStatePathScope(this.vault.configDir, path),
					bytes,
				)
				await this.vault.adapter.writeBinary(path, encrypted)
				await verifyAdapterBytes(this.vault, path, encrypted)
			},
		)
		return key
	}

	async clearBases() {
		const adapter = this.vault.adapter
		if (await adapter.exists(this.baseDirectory))
			await adapter.rmdir(this.baseDirectory, true)
	}

	async collectBases(
		onProgress?: (current: number, total: number) => void,
		shouldStop?: () => boolean,
	) {
		const adapter = this.vault.adapter
		if (
			shouldStop?.() ||
			!(await adapter.exists(this.baseDirectory)) ||
			!(await adapter.exists(this.baseline.directory))
		) {
			return 0
		}
		const { records, damaged } = await this.baseline.read()
		if (damaged || shouldStop?.()) return 0
		const retained = new Set<string>()
		for (const [, record] of records) {
			if (record.contentHash) retained.add(this.basePath(record.contentHash))
		}
		const { files } = await adapter.list(this.baseDirectory)
		let deleted = 0
		for (const [index, path] of files.entries()) {
			if (shouldStop?.()) break
			if (!retained.has(path)) {
				await adapter.remove(path)
				deleted++
			}
			onProgress?.(index + 1, files.length)
		}
		return deleted
	}
}
