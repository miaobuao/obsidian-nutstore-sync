import { sha256 } from '@noble/hashes/sha2.js'
import { fromUint8Array } from 'js-base64'
import { normalizePath, Platform, type DataAdapter, type Vault } from 'obsidian'
import { v4 as uuid } from 'uuid'
import { getIOIdentity } from '~/modules/guard-io'
import { getLocalStateDir } from '~/storage/local-state'
import { throwIfAborted } from './abort'
import { mkdirsVault } from './mkdirs-vault'

const RANGE_BYTES = 1024 * 1024
const iosRangeSupport = new WeakMap<object, Promise<boolean>>()

/** Only request vault-local resources obtained from Obsidian's own adapter. */
function getResourceUrl(adapter: DataAdapter, path: string): string {
	const url = new URL(adapter.getResourcePath(path))
	const localApp = url.protocol === 'app:' || url.protocol === 'capacitor:'
	const capacitorHttp =
		(url.protocol === 'http:' || url.protocol === 'https:') &&
		url.origin === window.location.origin &&
		url.pathname.startsWith('/_capacitor_file_/')
	if (url.username || url.password || (!localApp && !capacitorHttp)) {
		throw new Error('Vault adapter did not return a local resource URL')
	}
	return url.href
}

async function consumeLocalResource(
	url: string,
	bytes: number,
	onChunk: (chunk: Uint8Array) => void,
	signal?: AbortSignal,
	range?: { start: number; end: number; total: number },
) {
	throwIfAborted(signal)
	// Vault-local resource; requestUrl would buffer the whole response.
	const response = await window.fetch(url, {
		cache: 'no-store',
		credentials: 'omit',
		redirect: 'error',
		signal,
		...(range
			? { headers: { Range: `bytes=${range.start}-${range.end}` } }
			: {}),
	})
	const { body } = response
	if (
		!body ||
		(range
			? response.status !== 206 ||
				response.headers.get('content-range')?.trim() !==
					`bytes ${range.start}-${range.end}/${range.total}`
			: response.status !== 200)
	) {
		await body?.cancel().catch(() => {})
		throwIfAborted(signal)
		return false
	}
	const reader = body.getReader()
	let read = 0
	let finished = false
	try {
		for (;;) {
			throwIfAborted(signal)
			const next = await reader.read()
			throwIfAborted(signal)
			if (next.done) {
				finished = true
				return read === bytes
			}
			read += next.value.byteLength
			if (read > bytes) return false
			onChunk(next.value)
		}
	} finally {
		if (!finished) await reader.cancel().catch(() => {})
		reader.releaseLock()
	}
}

/**
 * iOS's native resource handler may buffer whole GETs. Verify bounded Range
 * on a tiny excluded scratch file first, so an older host ignoring Range
 * never gets a request that could allocate an entire large user file.
 */
function supportsIosRanges(vault: Vault, signal?: AbortSignal) {
	const { adapter } = vault
	const identity = getIOIdentity(adapter)
	const cached = iosRangeSupport.get(identity)
	if (cached) return cached
	const check = (async () => {
		const directory = `${getLocalStateDir(vault.configDir)}/staging`
		const path = `${directory}/hash-range-${uuid()}.bin`
		await mkdirsVault(vault, directory)
		try {
			await adapter.writeBinary(path, new Uint8Array([17, 37, 71, 19]).buffer)
			const value: number[] = []
			const range = { start: 1, end: 2, total: 4 }
			return (
				(await consumeLocalResource(
					getResourceUrl(adapter, path),
					2,
					(chunk) => value.push(...chunk),
					signal,
					range,
				)) &&
				value[0] === 37 &&
				value[1] === 71
			)
		} finally {
			// No user data in the scratch file; the staging directory is excluded.
			try {
				await adapter.remove(path)
			} catch {
				// Cancellation may also revoke adapter access as the vault unloads.
			}
		}
	})()
	iosRangeSupport.set(identity, check)
	void check.catch(() => {
		if (iosRangeSupport.get(identity) === check)
			iosRangeSupport.delete(identity)
	})
	return check
}

interface LocalHashSnapshot {
	path: string
	size: number
	mtime?: number
}

/**
 * Hash the actual local resource incrementally. Never fall back to readBinary:
 * some supported devices cannot safely buffer an attachment of arbitrary size.
 *
 * A caller can optionally collect bytes for a merge base. Larger files
 * still stream through hashing; only the optional capture buffers bytes.
 */
export async function hashStableLocalFile(
	vault: Vault,
	expected: LocalHashSnapshot,
	options: {
		signal?: AbortSignal
		capture?: boolean
		probeVault?: Vault
	} = {},
): Promise<{ contentHash: string; bytes?: ArrayBuffer } | null> {
	const { signal, capture: shouldCapture } = options
	throwIfAborted(signal)
	const { adapter } = vault
	const path = normalizePath(expected.path)
	const before = await adapter.stat(path)
	if (
		before?.type !== 'file' ||
		before.size !== expected.size ||
		(expected.mtime !== undefined && before.mtime !== expected.mtime)
	)
		return null

	const hash = sha256.create()
	const capture = shouldCapture ? new Uint8Array(before.size) : undefined
	let captured = 0
	const onChunk = (chunk: Uint8Array) => {
		hash.update(chunk)
		if (capture) {
			capture.set(chunk, captured)
			captured += chunk.byteLength
		}
	}
	try {
		if (before.size > 0) {
			const url = getResourceUrl(adapter, path)
			if (Platform.isIosApp) {
				if (!(await supportsIosRanges(options.probeVault ?? vault, signal)))
					return null
				for (let start = 0; start < before.size; start += RANGE_BYTES) {
					const end = Math.min(start + RANGE_BYTES, before.size) - 1
					if (
						!(await consumeLocalResource(
							url,
							end - start + 1,
							onChunk,
							signal,
							{ start, end, total: before.size },
						))
					)
						return null
				}
			} else if (
				!(await consumeLocalResource(url, before.size, onChunk, signal))
			) {
				return null
			}
		}
		const after = await adapter.stat(path)
		throwIfAborted(signal)
		if (
			after?.type !== 'file' ||
			after.size !== before.size ||
			after.mtime !== before.mtime ||
			after.ctime !== before.ctime
		)
			return null
		return {
			contentHash: fromUint8Array(hash.digest(), false),
			...(capture ? { bytes: capture.buffer } : {}),
		}
	} finally {
		hash.destroy()
	}
}
