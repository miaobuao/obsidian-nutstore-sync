import { describe, expect, it } from 'vitest'
import {
	decodeLanDavPath,
	encodeLanDavHref,
	lanDavPathFromRoutePath,
	mapLanExternalDavPath,
	toLanExternalDavPath,
} from './dav-path'
import { sanitizeLanMountName } from './mount-name'
import { parseLanRangeHeader, lanIfRangeMatches } from './range'
import { diffLanSnapshots, type LanSnapshotEntry } from './snapshot-diff'
import { buildLanDeltaXml } from './nsdav-xml'

describe('LAN DAV path helpers', () => {
	it('decodes unicode paths and route prefixes', () => {
		expect(decodeLanDavPath('/%E4%B8%AD%E6%96%87/a%20b.md')).toBe(
			'/中文/a b.md',
		)
		expect(lanDavPathFromRoutePath('/dav')).toBe('/')
		expect(lanDavPathFromRoutePath('/dav/note.md')).toBe('/note.md')
		expect(lanDavPathFromRoutePath('/other/note.md')).toBeNull()
		expect(encodeLanDavHref('/中文/a.md')).toBe('/dav/%E4%B8%AD%E6%96%87/a.md')
	})

	it('rejects traversal and invalid encodings', () => {
		expect(decodeLanDavPath('/../secret')).toBeNull()
		expect(decodeLanDavPath('/a/%2F/b')).toBeNull()
		expect(decodeLanDavPath('/%E0%A4%A')).toBeNull()
	})

	it('mounts the configured root under a virtual top-level folder', () => {
		expect(mapLanExternalDavPath('/', 'MyVault')).toEqual({
			kind: 'virtual-root',
		})
		expect(mapLanExternalDavPath('/MyVault', 'MyVault')).toEqual({
			kind: 'mounted',
			internalPath: '/',
		})
		expect(mapLanExternalDavPath('/MyVault/a.md', 'MyVault')).toEqual({
			kind: 'mounted',
			internalPath: '/a.md',
		})
		expect(mapLanExternalDavPath('/Other/a.md', 'MyVault')).toBeNull()
		expect(toLanExternalDavPath('/a.md', 'MyVault')).toBe('/MyVault/a.md')
		expect(sanitizeLanMountName(' a/b ')).toBe('a_b')
		expect(sanitizeLanMountName('..')).toBe('')
	})
})

describe('LAN range parsing', () => {
	it('parses and validates byte ranges', () => {
		expect(parseLanRangeHeader('bytes=10-19', 100)).toEqual({
			kind: 'range',
			start: 10,
			end: 19,
		})
		expect(parseLanRangeHeader('bytes=-10', 100)).toEqual({
			kind: 'range',
			start: 90,
			end: 99,
		})
		expect(parseLanRangeHeader('bytes=100-', 100)).toEqual({
			kind: 'unsatisfiable',
		})
		expect(parseLanRangeHeader('bytes=5-1', 100)).toEqual({
			kind: 'unsatisfiable',
		})
		expect(lanIfRangeMatches('"etag"', 'etag')).toBe(true)
		expect(lanIfRangeMatches('other', 'etag')).toBe(false)
	})
})

describe('LAN snapshot diff', () => {
	function entry(path: string, size = 1): LanSnapshotEntry {
		return {
			path,
			isDir: false,
			size,
			mtimeMs: 1,
			ctimeMs: 1,
			ino: 1,
		}
	}

	it('reports additions, changes and deletions', () => {
		const previous = new Map([
			['/changed.md', entry('/changed.md')],
			['/deleted.md', entry('/deleted.md')],
		])
		const next = new Map([
			['/changed.md', entry('/changed.md', 2)],
			['/added.md', entry('/added.md')],
		])
		const changes = diffLanSnapshots(previous, next)
		expect(changes.map((change) => [change.path, change.isDeleted])).toEqual([
			['/changed.md', false],
			['/added.md', false],
			['/deleted.md', true],
		])
	})
})

describe('LAN NSDav XML', () => {
	it('escapes entry paths and emits reset state', () => {
		const xml = buildLanDeltaXml({
			reset: false,
			cursor: 'id:1',
			entries: [
				{
					path: '/a&b.md',
					size: 3,
					isDeleted: false,
					isDir: false,
					modified: '2026-01-01T00:00:00.000Z',
					revision: 1,
				},
			],
		})
		expect(xml).toContain('<s:path>/a&amp;b.md</s:path>')
		expect(xml).toContain('<s:reset>false</s:reset>')
	})
})
