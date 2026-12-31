import { diffLanSnapshots, type LanSnapshotEntry } from './snapshot-diff'
import { statLanTree } from './fs-tree'
import { getNodeCrypto } from './node-runtime'

export interface LanDeltaEntry {
	path: string
	size: number
	isDeleted: boolean
	isDir: boolean
	modified: string
	revision?: number
}

interface LanJournalEntry {
	path: string
	isDeleted: boolean
	isDir: boolean
	size: number
	mtimeMs: number
	ctimeMs: number
	seq: number
	modified: string
}

export interface LanDeltaResult {
	reset: boolean
	cursor: string
	entries: LanDeltaEntry[]
}

export class LanDeltaIndex {
	private readonly instanceId = getNodeCrypto().randomUUID()
	private seq = 0
	private snapshot = new Map<string, LanSnapshotEntry>()
	private journal = new Map<string, LanJournalEntry>()

	constructor(private readonly root: string) {}

	private makeCursor(seq: number) {
		return `${this.instanceId}:${seq}`
	}

	private parseCursor(cursor: string): number | null {
		const separator = cursor.lastIndexOf(':')
		if (separator <= 0) return null
		const instanceId = cursor.slice(0, separator)
		const rawSeq = cursor.slice(separator + 1)
		if (instanceId !== this.instanceId) return null
		if (!/^\d+$/.test(rawSeq)) return null
		const seq = Number(rawSeq)
		if (!Number.isSafeInteger(seq) || seq < 0 || seq > this.seq) return null
		return seq
	}

	async refresh(): Promise<void> {
		const next = await statLanTree(this.root)
		const changes = diffLanSnapshots(this.snapshot, next)
		this.snapshot = next
		if (changes.length === 0) return
		const seq = ++this.seq
		const modified = new Date().toISOString()
		for (const change of changes) {
			this.journal.set(change.path, {
				...change,
				seq,
				modified,
			})
		}
	}

	async getLatestCursor(): Promise<string> {
		await this.refresh()
		return this.makeCursor(this.seq)
	}

	async getDelta(cursor: string | undefined): Promise<LanDeltaResult> {
		const parsed = cursor ? this.parseCursor(cursor) : null
		if (!cursor || parsed === null) {
			await this.refresh()
			return {
				reset: true,
				cursor: this.makeCursor(this.seq),
				entries: [],
			}
		}
		await this.refresh()
		const entries: LanDeltaEntry[] = []
		for (const entry of this.journal.values()) {
			if (entry.seq <= parsed) continue
			entries.push({
				path: entry.path,
				size: entry.size,
				isDeleted: entry.isDeleted,
				isDir: entry.isDir,
				modified: entry.modified,
				revision: entry.seq,
			})
		}
		entries.sort((a, b) => (a.revision ?? 0) - (b.revision ?? 0))
		return {
			reset: false,
			cursor: this.makeCursor(this.seq),
			entries,
		}
	}
}
