import { getNodePath } from './node-runtime'

export function decodeLanDavPath(rawPath: string): string | null {
	if (!rawPath.startsWith('/')) return null
	const segments: string[] = []
	for (const rawSegment of rawPath.split('/')) {
		if (rawSegment === '') continue
		let segment: string
		try {
			segment = decodeURIComponent(rawSegment)
		} catch {
			return null
		}
		if (segment === '.') continue
		if (
			segment === '..' ||
			segment.includes('/') ||
			segment.includes('\\') ||
			segment.includes('\0')
		) {
			return null
		}
		segments.push(segment)
	}
	return `/${segments.join('/')}`
}

export function lanDavPathFromRoutePath(pathname: string): string | null {
	if (pathname === '/dav' || pathname === '/dav/') return '/'
	if (!pathname.startsWith('/dav/')) return null
	return decodeLanDavPath(pathname.slice('/dav'.length))
}

export type LanVirtualPath =
	{ kind: 'virtual-root' } | { kind: 'mounted'; internalPath: string }

export function mapLanExternalDavPath(
	externalPath: string,
	mountName: string,
): LanVirtualPath | null {
	if (externalPath === '/') return { kind: 'virtual-root' }
	const prefix = `/${mountName}`
	if (externalPath === prefix) {
		return { kind: 'mounted', internalPath: '/' }
	}
	if (externalPath.startsWith(`${prefix}/`)) {
		return {
			kind: 'mounted',
			internalPath: externalPath.slice(prefix.length) || '/',
		}
	}
	return null
}

export function toLanExternalDavPath(
	internalPath: string,
	mountName: string,
): string {
	return internalPath === '/' ? `/${mountName}` : `/${mountName}${internalPath}`
}

export function encodeLanDavPath(davPath: string): string {
	if (davPath === '/') return '/'
	return davPath.split('/').filter(Boolean).map(encodeURIComponent).join('/')
}

export function encodeLanDavHref(davPath: string): string {
	const encoded = encodeLanDavPath(davPath)
	return encoded === '/' ? '/dav/' : `/dav/${encoded}`
}

export function resolveLanWithinRoot(
	root: string,
	davPath: string,
): string | null {
	if (!davPath.startsWith('/')) return null
	const nodePath = getNodePath()
	const rootResolved = nodePath.resolve(root)
	const relative = davPath.replace(/^\/+/, '')
	const target = nodePath.resolve(rootResolved, relative)
	if (
		target !== rootResolved &&
		!target.startsWith(rootResolved + nodePath.sep)
	) {
		return null
	}
	return target
}

export function isLanWithinRoot(root: string, target: string): boolean {
	const nodePath = getNodePath()
	const rootResolved = nodePath.resolve(root)
	const targetResolved = nodePath.resolve(target)
	return (
		targetResolved === rootResolved ||
		targetResolved.startsWith(rootResolved + nodePath.sep)
	)
}
