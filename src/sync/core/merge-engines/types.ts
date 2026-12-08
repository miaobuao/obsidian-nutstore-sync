import type { Merge3Segment } from './line-diff3'

export type MergeConflictReason =
	| 'overlapping-edits'
	| 'missing-base'
	| 'invalid-syntax'
	| 'unsupported-schema'
	| 'not-mergeable'

export interface IntelligentMergeParams {
	localContentText: string
	remoteContentText: string
	baseContentText: string
	filePath?: string
	configDir?: string
	hasBase?: boolean
}

export interface IntelligentMergeResult {
	success: boolean
	mergedText?: string
	error?: string
	isIdentical?: boolean
	/** Structured reason explaining why automatic merge declined to write. */
	conflictReason?: MergeConflictReason
	/** Structured 3-way line segments when text diff3 ran. */
	segments?: readonly Merge3Segment[]
}

export interface MergeEngine {
	/** Descriptive engine identifier for diagnostics and testing. */
	readonly id: string
	/** Pure predicate: returns true when this engine should handle the given path. */
	readonly match: (filePath: string, configDir?: string) => boolean
	/** Performs a structured merge for a matched file. */
	readonly merge: (params: IntelligentMergeParams) => IntelligentMergeResult
}
