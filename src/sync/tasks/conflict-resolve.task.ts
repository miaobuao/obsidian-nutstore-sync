import { computeTaskDigest } from '~/sync/utils/file-digest'
import { hasKnownFileSize, StatModel } from '~/model/stat.model'
import { SyncRecordModel } from '~/model/sync-record.model'
import { pushLocalFile, readLocalFileSnapshot, verifyUpload } from './push.task'
import { matchMergeEngine } from '../core/merge-engines/router'
import { arrayBufferEquals } from '~/utils/array-buffer-equals'
import {
	downloadRemoteFile,
	fetchRemoteFileBytes,
	uploadRemoteFile,
} from '~/utils/chunked-download'
import { writeLocalBinary } from '~/utils/local-vault-io'
import { statMatchingLocalFile, statVaultItem } from '~/utils/stat-vault-item'
import { statWebDAVItem } from '~/utils/stat-webdav-item'
import { resolveAutoMerge } from '../core/merge-utils'
import {
	parseConflictCopyPath,
	publishSafeConflictCopy,
} from '../core/conflict-copy'
import { allowsConflictCopy } from '../core/path-classifier'
import {
	BaseTask,
	BaseTaskOptions,
	toTaskError,
	type TaskResult,
} from './task.interface'

const strictUtf8Decoder = new TextDecoder('utf-8', { fatal: true })

function decodeStrictUtf8(buffer: ArrayBuffer): string | null {
	try {
		return strictUtf8Decoder.decode(buffer)
	} catch {
		return null
	}
}

function withKnownRemoteSize(
	remote: Extract<StatModel, { isDir: false }>,
	overrides: {
		path: string
		size: number
		mtime: number
		etag: string | null
	},
): Extract<StatModel, { isDir: false }> {
	const { sizeUnknown: _, ...rest } = remote
	return {
		...rest,
		...overrides,
	}
}

export enum ConflictStrategy {
	NoConflictMerge = 'no-conflict-merge',
	LocalPriority = 'local-priority',
	ServerPriority = 'server-priority',
}

export default class ConflictResolveTask extends BaseTask {
	constructor(
		public readonly options: BaseTaskOptions & {
			record?: SyncRecordModel
			strategy: ConflictStrategy
			remoteStat?: StatModel
			localStat?: StatModel
			mobileAppDownloadFileChunkSize?: string
			allowsCopyPath?: (path: string) => boolean
		},
	) {
		super(options)
	}

	async exec() {
		try {
			this.logger.info(
				`[ConflictResolve] ${this.localPath} strategy=${this.options.strategy}`,
			)

			const local =
				this.options.localStat ??
				(await statVaultItem(this.vault, this.localPath))

			if (!local) {
				throw new Error('Local file not found: ' + this.localPath)
			}

			const remote =
				this.options.remoteStat ??
				(await statWebDAVItem(this.webdav, this.remotePath))

			if (remote.isDir) {
				throw new Error('Remote path is a directory: ' + this.remotePath)
			}

			if (local.isDir) {
				throw new Error('Local path is a directory: ' + this.localPath)
			}

			if (
				hasKnownFileSize(local) &&
				hasKnownFileSize(remote) &&
				local.size === 0 &&
				remote.size === 0
			) {
				if (!remote.etag) {
					return {
						success: true,
						receipt: { kind: 'unverified' },
					} as const
				}
				const digest = await computeTaskDigest(this, new ArrayBuffer(0))
				return {
					success: true,
					receipt: {
						kind: 'synced',
						local,
						remote: { ...remote, path: this.localPath },
						...digest,
					},
				} as const
			}

			switch (this.options.strategy) {
				case ConflictStrategy.NoConflictMerge:
					return await this.execMerge(remote)
				case ConflictStrategy.LocalPriority:
					return await pushLocalFile(this, remote.etag)
				case ConflictStrategy.ServerPriority:
					return await this.execServerPriority(remote)
				default: {
					const exhaustiveCheck: never = this.options.strategy
					throw new Error(
						`Unsupported conflict strategy: ${String(exhaustiveCheck)}`,
					)
				}
			}
		} catch (e) {
			this.logger.error(`[ConflictResolve] failed: ${this.localPath}`, e)
			return {
				success: false,
				error: toTaskError(e, this),
			}
		}
	}

	async execServerPriority(remote: StatModel) {
		try {
			if (remote.isDir) {
				throw new Error('Remote path is a directory: ' + this.remotePath)
			}
			const downloaded = await downloadRemoteFile({
				vault: this.vault,
				webdav: this.webdav,
				remotePath: this.remotePath,
				localPath: this.localPath,
				remoteSize: hasKnownFileSize(remote) ? remote.size : undefined,
				expectedEtag: remote.etag,
				verifyLocalWrite: 'bytes',
				mobileAppDownloadFileChunkSize:
					this.options.mobileAppDownloadFileChunkSize,
			})
			const localAfter = await statMatchingLocalFile(
				this.vault,
				this.localPath,
				downloaded.bytes,
			)
			if (!downloaded.etag || !localAfter) {
				return {
					success: true,
					receipt: { kind: 'unverified' },
				} as const
			}
			const digest = await computeTaskDigest(this, downloaded.bytes)
			return {
				success: true,
				receipt: {
					kind: 'synced',
					local: localAfter,
					remote: withKnownRemoteSize(remote, {
						path: this.localPath,
						size: downloaded.size,
						mtime: downloaded.mtime ?? remote.mtime,
						etag: downloaded.etag,
					}),
					...digest,
				},
			} as const
		} catch (e) {
			this.logger.error(
				`[ConflictResolve/ServerPriority] failed: ${this.localPath}`,
				e,
			)
			return { success: false, error: toTaskError(e, this) }
		}
	}

	async execMerge(
		resolvedRemote: Extract<StatModel, { isDir: false }>,
	): Promise<TaskResult> {
		try {
			let snapshot = await readLocalFileSnapshot(this)

			const fetched = await fetchRemoteFileBytes({
				webdav: this.webdav,
				remotePath: this.remotePath,
				remoteSize: hasKnownFileSize(resolvedRemote)
					? resolvedRemote.size
					: undefined,
				expectedEtag: resolvedRemote.etag,
				mobileAppDownloadFileChunkSize:
					this.options.mobileAppDownloadFileChunkSize,
			})
			const remoteBuffer = fetched.bytes
			const pinnedRemote = withKnownRemoteSize(resolvedRemote, {
				path: this.localPath,
				size: fetched.size,
				mtime: fetched.mtime ?? resolvedRemote.mtime,
				etag: fetched.etag,
			})

			const { record } = this.options
			let baseBlob: Blob | null = null
			const baseKey = record?.base?.key
			if (baseKey) {
				baseBlob = await this.syncRecord.storage.getBase(baseKey)
			}

			const maxLocalRemergeAttempts = 2
			for (let attempt = 0; attempt < maxLocalRemergeAttempts; attempt++) {
				if (attempt > 0) {
					try {
						snapshot = await readLocalFileSnapshot(this)
					} catch {
						return {
							success: true,
							receipt: { kind: 'unverified' },
						} as const
					}
				}
				if (!snapshot) continue
				const { localBefore, localBuffer } = snapshot
				const canRetryRemerge = attempt + 1 < maxLocalRemergeAttempts
				const isLocalSnapshotCurrent = () =>
					statMatchingLocalFile(
						this.vault,
						this.localPath,
						localBuffer,
						localBefore.mtime,
					)

				if (arrayBufferEquals(localBuffer, remoteBuffer)) {
					if (!pinnedRemote.etag) {
						return {
							success: true,
							receipt: { kind: 'unverified' },
						} as const
					}
					if (!(await isLocalSnapshotCurrent())) {
						if (canRetryRemerge) continue
						return {
							success: true,
							receipt: { kind: 'unverified' },
						} as const
					}
					const digest = await computeTaskDigest(this, localBuffer)
					return {
						success: true,
						receipt: {
							kind: 'synced',
							local: localBefore,
							remote: pinnedRemote,
							...digest,
						},
					} as const
				}

				const mergeEngine = matchMergeEngine(
					this.localPath,
					this.vault.configDir,
				)
				const localText = mergeEngine ? decodeStrictUtf8(localBuffer) : null
				const remoteText = mergeEngine ? decodeStrictUtf8(remoteBuffer) : null
				const decodedBaseText =
					baseBlob && localText !== null && remoteText !== null
						? decodeStrictUtf8(await baseBlob.arrayBuffer())
						: null
				const mergeResult =
					localText === null || remoteText === null
						? undefined
						: resolveAutoMerge({
								localContentText: localText,
								remoteContentText: remoteText,
								baseContentText: decodedBaseText ?? '',
								filePath: this.localPath,
								configDir: this.vault.configDir,
								hasBase: decodedBaseText !== null,
							})

				if (!(await isLocalSnapshotCurrent())) {
					if (canRetryRemerge) continue
					return { success: true, receipt: { kind: 'unverified' } }
				}

				if (!mergeResult?.success || remoteText === null) {
					if (!allowsConflictCopy(this.localPath, this.vault.configDir)) {
						const reason = mergeResult?.error ?? 'Cannot safely merge this file'
						return {
							success: false,
							skipRecord: true,
							error: toTaskError(new Error(reason), this),
						}
					}
					const records = await publishSafeConflictCopy(
						this.options,
						{
							localStat: localBefore,
							remoteStat: { ...pinnedRemote, path: this.remotePath },
							localBuffer,
							remoteBuffer,
						},
						this.options.allowsCopyPath,
						this.syncRecord.storage,
					)
					if (
						mergeResult?.segments &&
						baseKey &&
						records.original.contentHash &&
						records.copy.contentHash &&
						parseConflictCopyPath(records.copy.local.path)?.originalPath ===
							this.localPath
					) {
						records.copy.conflictBase = {
							key: baseKey,
							originalContentHash: records.original.contentHash,
						}
					}
					return {
						success: true,
						receipt: { kind: 'conflict-copy', ...records },
					}
				}

				const mergedText = mergeResult.isIdentical
					? remoteText
					: mergeResult.mergedText!

				// Remote-wins (including decoded-equal but byte-different BOM mismatches):
				// write raw remote bytes only if local has not changed during fetch/merge.
				if (mergeResult.isIdentical || mergedText === remoteText) {
					// Write raw remote bytes so UTF-8 BOM or non-canonical byte sequences stay byte-identical.
					await writeLocalBinary(this.vault, this.localPath, remoteBuffer, {
						verify: 'bytes',
					})
					const localAfter = await statMatchingLocalFile(
						this.vault,
						this.localPath,
						remoteBuffer,
					)
					if (!pinnedRemote.etag || !localAfter) {
						return {
							success: true,
							receipt: { kind: 'unverified' },
						} as const
					}
					const digest = await computeTaskDigest(this, remoteBuffer)
					return {
						success: true,
						receipt: {
							kind: 'synced',
							local: localAfter,
							remote: pinnedRemote,
							...digest,
						},
					} as const
				}

				const localWins = mergedText === localText
				// Upload raw local bytes when local wins so UTF-8 BOM and exact byte sequences match both sides.
				const uploadBytes = localWins
					? localBuffer
					: (() => {
							const encoded = new TextEncoder().encode(mergedText)
							return encoded.buffer.slice(
								encoded.byteOffset,
								encoded.byteOffset + encoded.byteLength,
							)
						})()

				const uploaded = await uploadRemoteFile({
					webdav: this.webdav,
					remotePath: this.remotePath,
					content: uploadBytes,
					ifMatch: fetched.etag,
				})

				let recordedLocal: Extract<StatModel, { isDir: false }>
				if (!localWins) {
					// Never overwrite local edits made while the merged result was uploading.
					if (!(await isLocalSnapshotCurrent())) {
						return {
							success: true,
							receipt: { kind: 'unverified' },
						} as const
					}
					await writeLocalBinary(this.vault, this.localPath, uploadBytes, {
						verify: 'bytes',
					})
					const localAfter = await statMatchingLocalFile(
						this.vault,
						this.localPath,
						uploadBytes,
					)
					if (!localAfter) {
						return {
							success: true,
							receipt: { kind: 'unverified' },
						} as const
					}
					recordedLocal = localAfter
				} else {
					// Local file was not rewritten; only stamp the pre-upload snapshot if still unchanged.
					if (!(await isLocalSnapshotCurrent())) {
						return {
							success: true,
							receipt: { kind: 'unverified' },
						} as const
					}
					recordedLocal = localBefore
				}

				return verifyUpload(this, recordedLocal, uploadBytes, uploaded.etag)
			}

			return {
				success: true,
				receipt: { kind: 'unverified' },
			} as const
		} catch (e) {
			this.logger.error(`[ConflictResolve/Merge] failed: ${this.localPath}`, e)
			return { success: false, error: toTaskError(e, this) }
		}
	}
}
