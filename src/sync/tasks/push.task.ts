import { computeTaskDigest } from '~/sync/utils/file-digest'
import { hasKnownFileSize, type StatModel } from '~/model/stat.model'
import { contentEtagFromHash } from '~/utils/content-etag'
import { uploadRemoteFile } from '~/utils/chunked-download'
import { sha256Base64 } from '~/utils/sha256'
import { readStableLocalBytes, statVaultItem } from '~/utils/stat-vault-item'
import { statWebDAVItem } from '~/utils/stat-webdav-item'
import { BaseTask, BaseTaskOptions, toTaskError } from './task.interface'

export interface PushTaskOptions extends BaseTaskOptions {
	expectedRemoteEtag?: string | null
}

export async function readLocalFileSnapshot({ vault, localPath }: BaseTask) {
	const localBefore = await statVaultItem(vault, localPath)
	if (!localBefore || localBefore.isDir) {
		throw new Error('cannot find file in local fs: ' + localPath)
	}
	const localBuffer = await readStableLocalBytes(vault, localBefore)
	if (localBuffer) return { localBefore, localBuffer }
}

/** PUT can omit its ETag. Only the uploaded bytes can identify a later
 * PROPFIND response as ours when a concurrent overwrite is the same size. */
export async function verifyUpload(
	task: BaseTask,
	local: Extract<StatModel, { isDir: false }>,
	content: ArrayBuffer,
	putEtag: string | null,
) {
	const unverified = { success: true, receipt: { kind: 'unverified' } } as const
	try {
		const remote = await statWebDAVItem(task.webdav, task.remotePath)
		if (
			remote.isDir ||
			!remote.etag ||
			!hasKnownFileSize(remote) ||
			remote.size !== content.byteLength ||
			(putEtag && remote.etag !== putEtag)
		)
			return unverified
		const digest = await computeTaskDigest(task, content)
		const hash = digest.contentHash ?? (await sha256Base64(content))
		if (remote.etag !== contentEtagFromHash(hash)) return unverified
		return {
			success: true,
			receipt: {
				kind: 'synced',
				local,
				remote: { ...remote, path: task.localPath },
				...digest,
			},
		} as const
	} catch {
		return unverified
	}
}

export async function pushLocalFile(task: BaseTask, ifMatch?: string | null) {
	const snapshot = await readLocalFileSnapshot(task)
	if (!snapshot) {
		return { success: true, receipt: { kind: 'unverified' } } as const
	}
	const { localBefore, localBuffer } = snapshot
	task.logger.info(
		`[PushTask] ${task.localPath} → ${task.remotePath} (${localBuffer.byteLength} bytes)`,
	)
	const uploaded = await uploadRemoteFile({
		webdav: task.webdav,
		remotePath: task.remotePath,
		content: localBuffer,
		ifMatch,
	})
	return verifyUpload(task, localBefore, localBuffer, uploaded.etag)
}

export default class PushTask extends BaseTask {
	constructor(readonly options: PushTaskOptions) {
		super(options)
	}

	async exec() {
		try {
			return await pushLocalFile(this, this.options.expectedRemoteEtag)
		} catch (e) {
			this.logger.error(`[PushTask] failed: ${this.localPath}`, e)
			return { success: false, error: toTaskError(e, this) }
		}
	}
}
