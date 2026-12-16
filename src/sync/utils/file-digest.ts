import { Platform } from 'obsidian'
import { getMaxHashBytes } from '~/model/sync-record.model'
import { shouldStoreBase } from '~/sync/core/path-classifier'
import type { BaseTask } from '~/sync/tasks/task.interface'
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
		storeBase: (bytes: ArrayBuffer) => Promise<string>
	},
): Promise<{ base?: { key: string }; contentHash?: string }> {
	if (shouldStoreBase(localPath, options.configDir)) {
		const key = await options.storeBase(buffer)
		return { base: { key }, contentHash: key }
	}
	if (buffer.byteLength > getMaxHashBytes(Platform.isMobile)) return {}
	return { contentHash: await sha256Base64(buffer) }
}

export function computeTaskDigest(task: BaseTask, bytes: ArrayBuffer) {
	return computeBufferDigest(bytes, task.localPath, {
		configDir: task.vault.configDir,
		storeBase: (data) => task.syncRecord.storage.storeBase(data),
	})
}
