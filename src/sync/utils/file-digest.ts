import { Platform } from 'obsidian'
import {
	getMaxHashBytes,
	LARGE_HASH_SERIALIZE_BYTES,
} from '~/model/sync-record.model'
import { shouldStoreBase } from '~/sync/core/path-classifier'
import { AsyncMutex } from '~/utils/async-lock'
import { sha256Base64 } from '~/utils/sha256'

/**
 * Computes the persisted `contentHash` (and conflict-merge `base` blob for
 * mergeable paths identified by `classifyPath`) directly from already-transferred file bytes.
 */
export async function computeBufferDigest(
	buffer: ArrayBuffer,
	localPath: string,
	options: {
		configDir?: string
		largeFileHashMutex?: AsyncMutex
		storeBase: (bytes: ArrayBuffer) => Promise<string>
	},
): Promise<{ base?: { key: string }; contentHash?: string }> {
	const storeBase = shouldStoreBase(localPath, options.configDir)
	const shouldHash =
		storeBase || buffer.byteLength <= getMaxHashBytes(Platform.isMobile)
	if (!shouldHash) {
		return {}
	}
	const run = async () => {
		if (storeBase) {
			const key = await options.storeBase(buffer)
			return { base: { key }, contentHash: key }
		}
		return { contentHash: await sha256Base64(buffer) }
	}
	return options.largeFileHashMutex &&
		buffer.byteLength >= LARGE_HASH_SERIALIZE_BYTES
		? await options.largeFileHashMutex.runExclusive(run)
		: await run()
}
