type Stats = import('node:fs').Stats
type Readable = import('node:stream').Readable
import { isLanWithinRoot, resolveLanWithinRoot } from './dav-path'
import { contentTypeForLanPath } from './mime'
import {
	getNodeCrypto,
	getNodeFs,
	getNodeFsPromises,
	getNodePath,
	getNodeStreamPromises,
} from './node-runtime'
import type { LanSnapshotEntry } from './snapshot-diff'

export interface LanDavEntry {
	davPath: string
	absPath: string
	isDir: boolean
	size: number
	mtimeMs: number
	ctimeMs: number
	ino: number
	etag: string | null
	lastModified: string
	contentType: string
}

function isMissingError(error: unknown): boolean {
	return (
		typeof error === 'object' &&
		error !== null &&
		'code' in error &&
		(error as { code?: unknown }).code === 'ENOENT'
	)
}

function createLanEtag(stat: {
	size: number
	mtimeMs: number
	ctimeMs: number
	ino: number
}): string {
	return getNodeCrypto()
		.createHash('sha256')
		.update(
			JSON.stringify([
				stat.size,
				Math.trunc(stat.mtimeMs),
				Math.trunc(stat.ctimeMs),
				stat.ino,
			]),
		)
		.digest('hex')
}

async function resolveSafeTarget(
	root: string,
	davPath: string,
): Promise<{ absPath: string; isSymlink: boolean } | null> {
	const fsPromises = getNodeFsPromises()
	const target = resolveLanWithinRoot(root, davPath)
	if (!target) return null
	try {
		const stat = await fsPromises.lstat(target)
		const isSymlink = stat.isSymbolicLink()
		if (isSymlink) {
			const realRoot = await fsPromises.realpath(root)
			const realTarget = await fsPromises.realpath(target)
			if (!isLanWithinRoot(realRoot, realTarget)) return null
		}
		return { absPath: target, isSymlink }
	} catch (error) {
		if (isMissingError(error)) return { absPath: target, isSymlink: false }
		throw error
	}
}

function toLanDavEntry(
	davPath: string,
	absPath: string,
	stat: Stats,
): LanDavEntry {
	const isDir = stat.isDirectory()
	return {
		davPath,
		absPath,
		isDir,
		size: isDir ? 0 : stat.size,
		mtimeMs: stat.mtimeMs,
		ctimeMs: stat.ctimeMs,
		ino: stat.ino,
		etag: isDir
			? null
			: createLanEtag({
					size: stat.size,
					mtimeMs: stat.mtimeMs,
					ctimeMs: stat.ctimeMs,
					ino: stat.ino,
				}),
		lastModified: stat.mtime.toUTCString(),
		contentType: isDir
			? 'httpd/unix-directory'
			: contentTypeForLanPath(absPath),
	}
}

export async function getLanDavEntry(
	root: string,
	davPath: string,
): Promise<LanDavEntry | null> {
	const resolved = await resolveSafeTarget(root, davPath)
	if (!resolved) return null
	try {
		const stat = await getNodeFsPromises().stat(resolved.absPath)
		return toLanDavEntry(davPath, resolved.absPath, stat)
	} catch (error) {
		if (isMissingError(error)) return null
		throw error
	}
}

export async function listLanDavChildren(
	root: string,
	parent: LanDavEntry,
): Promise<LanDavEntry[]> {
	const fsPromises = getNodeFsPromises()
	const children = await fsPromises.readdir(parent.absPath, {
		withFileTypes: true,
	})
	children.sort((a, b) => a.name.localeCompare(b.name))
	const result: LanDavEntry[] = []
	for (const child of children) {
		if (child.isSymbolicLink()) continue
		const davPath =
			parent.davPath === '/'
				? `/${child.name}`
				: `${parent.davPath}/${child.name}`
		const entry = await getLanDavEntry(root, davPath)
		if (entry) result.push(entry)
	}
	return result
}

export function parentLanDavPath(davPath: string): string {
	if (davPath === '/') return '/'
	const index = davPath.lastIndexOf('/')
	return index <= 0 ? '/' : davPath.slice(0, index)
}

export function baseNameLanDavPath(davPath: string): string {
	if (davPath === '/') return ''
	const index = davPath.lastIndexOf('/')
	return davPath.slice(index + 1)
}

export async function statLanTree(
	root: string,
): Promise<Map<string, LanSnapshotEntry>> {
	const fsPromises = getNodeFsPromises()
	const nodePath = getNodePath()
	const result = new Map<string, LanSnapshotEntry>()
	const queue: Array<{ absPath: string; davPath: string }> = [
		{ absPath: root, davPath: '/' },
	]
	while (queue.length > 0) {
		const current = queue.shift()!
		let children
		try {
			children = await fsPromises.readdir(current.absPath, {
				withFileTypes: true,
			})
		} catch (error) {
			if (current.davPath === '/') throw error
			continue
		}
		for (const child of children) {
			if (child.isSymbolicLink()) continue
			const absPath = nodePath.join(current.absPath, child.name)
			const davPath =
				current.davPath === '/'
					? `/${child.name}`
					: `${current.davPath}/${child.name}`
			let stat: Stats
			try {
				stat = await fsPromises.lstat(absPath)
			} catch {
				continue
			}
			if (stat.isDirectory()) {
				result.set(davPath, {
					path: davPath,
					isDir: true,
					size: 0,
					mtimeMs: stat.mtimeMs,
					ctimeMs: stat.ctimeMs,
					ino: stat.ino,
				})
				queue.push({ absPath, davPath })
			} else if (stat.isFile()) {
				result.set(davPath, {
					path: davPath,
					isDir: false,
					size: stat.size,
					mtimeMs: stat.mtimeMs,
					ctimeMs: stat.ctimeMs,
					ino: stat.ino,
				})
			}
		}
	}
	return result
}

export async function writeLanFileAtomic(
	absPath: string,
	source: Readable,
): Promise<void> {
	const fs = getNodeFs()
	const fsPromises = getNodeFsPromises()
	const nodePath = getNodePath()
	const { pipeline } = getNodeStreamPromises()
	const tempPath = nodePath.join(
		nodePath.dirname(absPath),
		`.${nodePath.basename(absPath)}.${getNodeCrypto().randomUUID()}.tmp`,
	)
	try {
		await pipeline(source, fs.createWriteStream(tempPath, { flags: 'wx' }))
		try {
			await fsPromises.rename(tempPath, absPath)
		} catch (error) {
			const code =
				typeof error === 'object' && error !== null && 'code' in error
					? (error as { code?: unknown }).code
					: undefined
			if (code !== 'EEXIST' && code !== 'EPERM') throw error
			await fsPromises.rm(absPath, { force: true })
			await fsPromises.rename(tempPath, absPath)
		}
	} catch (error) {
		await fsPromises.rm(tempPath, { force: true }).catch(() => {})
		throw error
	}
}

export async function lanPathExists(absPath: string): Promise<boolean> {
	try {
		await getNodeFsPromises().lstat(absPath)
		return true
	} catch {
		return false
	}
}

export function getLanFsPromises() {
	return getNodeFsPromises()
}

export function getLanFs() {
	return getNodeFs()
}
