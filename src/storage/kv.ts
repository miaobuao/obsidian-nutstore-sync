import { StatModel } from '~/model/stat.model'

export const PLUGIN_CACHE_DB_NAME = 'Nutstore_Plugin_Cache'

export interface RemoteUnreadableEntry {
	path: string
	operation: 'list' | 'stat'
	status?: string
}

export interface TraverseWebDAVCache {
	rootCursor: string
	queue: string[]
	/** Unresolved directory or file reads; an empty queue alone does not imply completeness. */
	pendingVerification: string[]
	/** Remote entries whose PROPFIND returned non-200 status; protected by SyncScope across runs. */
	unreadablePaths?: RemoteUnreadableEntry[]
	nodes: Record<string, StatModel[]>
	/** Timestamp (ms) of the last completed root-to-leaf full scan + delta catch-up. */
	lastFullScanAt?: number
}
