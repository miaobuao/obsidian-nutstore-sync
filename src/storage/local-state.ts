import type { SecretStorage, Vault } from 'obsidian'
import { dirname, join } from 'path-browserify'
import { getIOIdentity } from '~/modules/guard-io'
import { AsyncMutex } from '~/utils/async-lock'
import { LocalWriteVerificationError } from '~/utils/local-vault-io'
import { mkdirsVault } from '~/utils/mkdirs-vault'
import { normalizeVaultPath } from '~/utils/normalize-vault-path'

export const PLUGIN_LOCAL_STATE_SUFFIX = 'plugins/nutstore-sync/.local'
const locks = new WeakMap<object, Map<string, AsyncMutex>>()

export function getLocalStateDir(configDir: string) {
	return normalizeVaultPath(
		join(normalizeVaultPath(configDir), PLUGIN_LOCAL_STATE_SUFFIX),
	)
}

export function getAdapterPathMutex(
	adapter: Vault['adapter'],
	path: string,
): AsyncMutex {
	const identity = getIOIdentity(adapter)
	let paths = locks.get(identity)
	if (!paths) {
		paths = new Map()
		locks.set(identity, paths)
	}
	let mutex = paths.get(path)
	if (!mutex) {
		mutex = new AsyncMutex()
		paths.set(path, mutex)
	}
	return mutex
}

export function isLocalStatePath(path: string, configDir: string) {
	const normalized = normalizeVaultPath(path).toLowerCase()
	const localDir = getLocalStateDir(configDir).toLowerCase()
	return normalized === localDir || normalized.startsWith(`${localDir}/`)
}

export function getLocalStatePathScope(configDir: string, path: string) {
	const prefix = `${getLocalStateDir(configDir)}/`
	const normalized = normalizeVaultPath(path)
	if (!normalized.startsWith(prefix)) {
		throw new Error(`Not a local state path: ${path}`)
	}
	return normalized.slice(prefix.length)
}

export interface LocalStateCodec {
	encode(plaintext: string): Promise<string>
	decode(stored: string): Promise<string>
}

export interface LocalStateHost {
	readonly vault: Vault
	readonly secretStorage: SecretStorage
}

export interface LocalStateSnapshot<T> {
	value?: T
	/** The file exists but is unreadable or no longer matches the expected shape. */
	damaged: boolean
}

/**
 * Device-local state in a single standard JSON file, read back after writing.
 *
 * There is deliberately no second copy: a torn write loses this state, and the
 * owner decides what that means. A sync baseline falls back to an empty record,
 * caches are rebuilt, and device settings fall back to the available settings.
 */
export class LocalState<T> {
	private readonly mutex: AsyncMutex

	constructor(
		private readonly vault: Vault,
		readonly path: string,
		private readonly accepts: (value: unknown) => value is T,
		private readonly codec?: LocalStateCodec,
	) {
		this.mutex = getAdapterPathMutex(vault.adapter, path)
	}

	async read(): Promise<LocalStateSnapshot<T>> {
		return this.mutex.runExclusive(async () => {
			const adapter = this.vault.adapter
			if (!(await adapter.exists(this.path))) return { damaged: false }
			let raw: string
			try {
				raw = await adapter.read(this.path)
			} catch {
				return { damaged: true }
			}
			try {
				const decoded = this.codec ? await this.codec.decode(raw) : raw
				const value = JSON.parse(decoded) as unknown
				return this.accepts(value)
					? { value, damaged: false }
					: { damaged: true }
			} catch {
				return { damaged: true }
			}
		})
	}

	async write(value: T) {
		await this.mutex.runExclusive(async () => {
			if (!this.accepts(value))
				throw new Error(`Invalid local state: ${this.path}`)
			await mkdirsVault(this.vault, dirname(this.path))
			const serialized = JSON.stringify(value)
			const raw = this.codec ? await this.codec.encode(serialized) : serialized
			await this.vault.adapter.write(this.path, raw)
			const actual = await this.vault.adapter
				.read(this.path)
				.catch((error: unknown) => {
					throw new LocalWriteVerificationError(this.path, error)
				})
			if (actual !== raw) throw new LocalWriteVerificationError(this.path)
		})
	}

	async clear() {
		await this.mutex.runExclusive(async () => {
			const adapter = this.vault.adapter
			if (await adapter.exists(this.path)) await adapter.remove(this.path)
			if (await adapter.exists(this.path))
				throw new Error(`Local state removal did not verify: ${this.path}`)
		})
	}
}
