import type { StatModel } from '~/model/stat.model'
import { isDigest } from '~/model/sync-record.model'
import { matchesContentEtag } from '~/utils/content-etag'
import { BaseTask, BaseTaskOptions, type ScopeTarget } from './task.interface'

export interface NoopTaskOptions extends BaseTaskOptions {
	localStat?: StatModel
	remoteStat?: StatModel
	contentHash?: string
}

export default class NoopTask extends BaseTask {
	constructor(readonly options: NoopTaskOptions) {
		super(options)
	}

	/** Touches only the record or nothing at all, never the subtree. */
	override get scopeTargets(): ScopeTarget[] {
		return [
			{
				path: this.localPath,
				subtree: false,
				isDir: Boolean(
					this.options.localStat?.isDir ??
					this.options.remoteStat?.isDir ??
					this.options.isDir,
				),
			},
		]
	}

	exec() {
		const { localStat, remoteStat, contentHash } = this.options
		if (localStat?.isDir && remoteStat?.isDir) {
			return {
				success: true,
				receipt: {
					kind: 'synced',
					local: localStat,
					remote: { ...remoteStat, path: this.localPath },
				},
			} as const
		}
		if (localStat && !localStat.isDir && remoteStat && !remoteStat.isDir) {
			if (
				!isDigest(contentHash) ||
				!remoteStat.etag ||
				!matchesContentEtag(remoteStat.etag, contentHash)
			) {
				return { success: true, receipt: { kind: 'unverified' } } as const
			}
			const { sizeUnknown: _, ...knownRemote } = remoteStat
			return {
				success: true,
				receipt: {
					kind: 'synced',
					local: localStat,
					remote: {
						...knownRemote,
						path: this.localPath,
						size: localStat.size,
					},
					contentHash,
				},
			} as const
		}

		return {
			success: true,
		} as const
	}
}
