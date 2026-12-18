import { sha256 } from '@noble/hashes/sha2.js'
import { fromUint8Array } from 'js-base64'
import { shouldStoreBase } from '~/sync/core/path-classifier'
import type { BaseTask } from '~/sync/tasks/task.interface'

/**
 * Computes the persisted `contentHash` directly from already-transferred file
 * bytes and stores the merge-base blob for mergeable paths identified by `classifyPath`.
 */
export async function computeBufferDigest(
	buffer: ArrayBuffer,
	localPath: string,
	options: {
		configDir?: string
		storeBase: (bytes: ArrayBuffer) => Promise<string>
	},
): Promise<{ contentHash: string }> {
	if (shouldStoreBase(localPath, options.configDir)) {
		return { contentHash: await options.storeBase(buffer) }
	}
	const hasher = sha256.create()
	const bytes = new Uint8Array(buffer)
	const step = 1024 * 1024
	try {
		for (let offset = 0; offset < bytes.length; offset += step) {
			hasher.update(bytes.subarray(offset, offset + step))
		}
		return { contentHash: fromUint8Array(hasher.digest(), false) }
	} finally {
		hasher.destroy()
	}
}

export function computeTaskDigest(task: BaseTask, bytes: ArrayBuffer) {
	return computeBufferDigest(bytes, task.localPath, {
		configDir: task.vault.configDir,
		storeBase: (data) => task.syncRecord.storage.storeBase(data),
	})
}
