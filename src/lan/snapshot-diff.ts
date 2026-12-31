export interface LanSnapshotEntry {
	path: string
	isDir: boolean
	size: number
	mtimeMs: number
	ctimeMs: number
	ino: number
}

export interface LanSnapshotChange {
	path: string
	isDeleted: boolean
	isDir: boolean
	size: number
	mtimeMs: number
	ctimeMs: number
}

function sameLanEntry(a: LanSnapshotEntry, b: LanSnapshotEntry): boolean {
	return (
		a.isDir === b.isDir &&
		a.size === b.size &&
		a.mtimeMs === b.mtimeMs &&
		a.ctimeMs === b.ctimeMs &&
		a.ino === b.ino
	)
}

export function diffLanSnapshots(
	previous: ReadonlyMap<string, LanSnapshotEntry>,
	next: ReadonlyMap<string, LanSnapshotEntry>,
): LanSnapshotChange[] {
	const changes: LanSnapshotChange[] = []
	for (const [path, entry] of next) {
		const prev = previous.get(path)
		if (!prev || !sameLanEntry(prev, entry)) {
			changes.push({
				path,
				isDeleted: false,
				isDir: entry.isDir,
				size: entry.isDir ? 0 : entry.size,
				mtimeMs: entry.mtimeMs,
				ctimeMs: entry.ctimeMs,
			})
		}
	}
	for (const [path, prev] of previous) {
		if (next.has(path)) continue
		changes.push({
			path,
			isDeleted: true,
			isDir: prev.isDir,
			size: 0,
			mtimeMs: prev.mtimeMs,
			ctimeMs: prev.ctimeMs,
		})
	}
	return changes
}
