type NodeRequire = (id: string) => unknown

let cachedRequire: NodeRequire | null = null

function getNodeRequire(): NodeRequire {
	if (cachedRequire) return cachedRequire
	const windowHolder = window as unknown as { require?: NodeRequire }
	const required = windowHolder.require
	if (typeof required !== 'function') {
		throw new Error('Node runtime is not available')
	}
	cachedRequire = required
	return cachedRequire
}

export function requireNode<T>(id: string): T {
	return getNodeRequire()(id) as T
}

export function getNodeFs() {
	return requireNode<typeof import('node:fs')>('node:fs')
}

export function getNodeFsPromises() {
	return getNodeFs().promises
}

export function getNodePath() {
	return requireNode<typeof import('node:path')>('node:path')
}

export function getNodeOs() {
	return requireNode<typeof import('node:os')>('node:os')
}

export function getNodeHttp() {
	return requireNode<typeof import('node:http')>('node:http')
}

export function getNodeCrypto() {
	return requireNode<typeof import('node:crypto')>('node:crypto')
}

export function getNodeStreamPromises() {
	return requireNode<typeof import('node:stream/promises')>(
		'node:stream/promises',
	)
}
