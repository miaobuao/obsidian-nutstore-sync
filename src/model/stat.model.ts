export type StatModel =
	| {
			path: string
			basename: string
			isDir: true
			isDeleted: boolean
			mtime?: number
	  }
	| {
			path: string
			basename: string
			isDir: false
			isDeleted: boolean
			mtime: number
			size: number
			/** True when the remote PROPFIND entry omitted a valid `getcontentlength`. */
			sizeUnknown?: true
			/** Exact verbatim server ETag (`null` when unknown); directories never carry an ETag. */
			etag?: string | null
			/** Delta object version used only for fast-path short-circuiting. */
			revision?: number
	  }

/**
 * Runtime shape check for persisted stats. Directory mtime is optional; file
 * mtime and size are required, and unknown fields are tolerated.
 */
export function isStatModel(value: unknown): value is StatModel {
	if (!value || typeof value !== 'object') return false
	const stat = value as Partial<StatModel>
	return (
		typeof stat.path === 'string' &&
		typeof stat.basename === 'string' &&
		typeof stat.isDeleted === 'boolean' &&
		(stat.isDir === true
			? stat.mtime === undefined || Number.isFinite(stat.mtime)
			: stat.isDir === false &&
				Number.isFinite(stat.mtime) &&
				Number.isSafeInteger(stat.size) &&
				(stat.size ?? -1) >= 0 &&
				(stat.sizeUnknown === undefined || stat.sizeUnknown === true) &&
				(stat.etag == null || typeof stat.etag === 'string') &&
				(stat.revision === undefined || Number.isFinite(stat.revision)))
	)
}

export function hasKnownFileSize(
	stat: Extract<StatModel, { isDir: false }>,
): boolean {
	return !stat.sizeUnknown && Number.isSafeInteger(stat.size) && stat.size >= 0
}

export function exceedsMaxFileSize(
	stat: Extract<StatModel, { isDir: false }>,
	maxFileSize: number,
): boolean {
	if (!Number.isFinite(maxFileSize)) {
		return false
	}
	return !hasKnownFileSize(stat) || stat.size > maxFileSize
}
