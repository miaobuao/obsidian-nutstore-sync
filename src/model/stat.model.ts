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
