import { getNodeFsPromises, getNodeOs, getNodePath } from './node-runtime'

async function isDirectory(candidate: string): Promise<boolean> {
	try {
		return (await getNodeFsPromises().stat(candidate)).isDirectory()
	} catch {
		return false
	}
}

async function addIfDirectory(
	target: string[],
	candidate: string,
): Promise<void> {
	if (await isDirectory(candidate)) target.push(candidate)
}

async function detectCloudStorageRoots(target: string[]): Promise<void> {
	const nodePath = getNodePath()
	const cloudStorage = nodePath.join(
		getNodeOs().homedir(),
		'Library',
		'CloudStorage',
	)
	let providerNames: string[]
	try {
		providerNames = await getNodeFsPromises().readdir(cloudStorage)
	} catch {
		return
	}
	for (const providerName of providerNames) {
		if (!/坚果云|nutstore/i.test(providerName)) continue
		const providerPath = nodePath.join(cloudStorage, providerName)
		let children: string[]
		try {
			children = await getNodeFsPromises().readdir(providerPath)
		} catch {
			continue
		}
		for (const child of children) {
			await addIfDirectory(target, nodePath.join(providerPath, child))
		}
	}
}

function sortRoots(roots: string[]): string[] {
	const nodePath = getNodePath()
	const unique = [...new Set(roots)]
	return unique.sort((a, b) => {
		const aPreferred = a.endsWith(`${nodePath.sep}我的坚果云`) ? 0 : 1
		const bPreferred = b.endsWith(`${nodePath.sep}我的坚果云`) ? 0 : 1
		return aPreferred - bPreferred || a.localeCompare(b)
	})
}

export async function detectLanNutstoreRoots(): Promise<string[]> {
	const nodePath = getNodePath()
	const home = getNodeOs().homedir()
	const roots: string[] = []
	for (const name of [
		'Nutstore Files',
		'Nutstore',
		'坚果云',
		'我的坚果云',
		nodePath.join('Library', 'CloudStorage', 'Nutstore'),
	]) {
		await addIfDirectory(roots, nodePath.join(home, name))
	}
	await detectCloudStorageRoots(roots)
	return sortRoots(roots)
}

export async function resolveLanRootPath(
	rootPath: string,
): Promise<string | null> {
	const trimmed = rootPath.trim()
	if (!trimmed) return null
	const nodePath = getNodePath()
	const resolved = nodePath.resolve(trimmed)
	try {
		const fsPromises = getNodeFsPromises()
		const real = await fsPromises.realpath(resolved)
		if (!(await isDirectory(real))) return null
		return real
	} catch {
		return null
	}
}
