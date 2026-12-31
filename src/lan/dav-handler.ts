type IncomingMessage = import('node:http').IncomingMessage
type ServerResponse = import('node:http').ServerResponse
import {
	encodeLanDavHref,
	lanDavPathFromRoutePath,
	mapLanExternalDavPath,
	resolveLanWithinRoot,
	toLanExternalDavPath,
} from './dav-path'
import { escapeLanXmlText } from './nsdav-xml'
import {
	lanIfRangeMatches,
	normalizeLanEtagValue,
	parseLanRangeHeader,
} from './range'
import {
	baseNameLanDavPath,
	getLanDavEntry,
	getLanFs,
	getLanFsPromises,
	listLanDavChildren,
	parentLanDavPath,
	lanPathExists,
	writeLanFileAtomic,
	type LanDavEntry,
} from './fs-tree'
import { getNodeStreamPromises } from './node-runtime'

const LAN_DAV_ALLOW =
	'OPTIONS, PROPFIND, GET, HEAD, PUT, DELETE, MKCOL, MOVE, COPY'

function headerValue(value: string | string[] | undefined): string | undefined {
	if (Array.isArray(value)) return value[0]
	return value
}

function sendLanText(
	res: ServerResponse,
	status: number,
	text: string,
	headers: Record<string, string> = {},
) {
	if (res.headersSent) return
	const body = Buffer.from(text, 'utf8')
	res.writeHead(status, {
		'Content-Type': 'text/plain; charset=utf-8',
		'Content-Length': String(body.byteLength),
		...headers,
	})
	res.end(body)
}

function sendLanEmpty(
	res: ServerResponse,
	status: number,
	headers: Record<string, string> = {},
) {
	if (res.headersSent) return
	res.writeHead(status, headers)
	res.end()
}

function propfindResponseXml(
	entry: LanDavEntry,
	externalPath = entry.davPath,
): string {
	const href = entry.isDir
		? `${encodeLanDavHref(externalPath).replace(/\/$/, '')}/`
		: encodeLanDavHref(externalPath)
	const resourceType = entry.isDir
		? '<d:resourcetype><d:collection/></d:resourcetype>'
		: '<d:resourcetype/>'
	const displayName =
		externalPath === '/' ? '/' : baseNameLanDavPath(externalPath)
	const etag = entry.etag
		? `<d:getetag>${escapeLanXmlText(entry.etag)}</d:getetag>`
		: entry.isDir
			? '<d:getetag/>'
			: ''
	const contentLength = entry.isDir
		? ''
		: `<d:getcontentlength>${entry.size}</d:getcontentlength>`
	return `<d:response>
<d:href>${escapeLanXmlText(href)}</d:href>
<d:propstat>
<d:prop>
<d:displayname>${escapeLanXmlText(displayName)}</d:displayname>
${resourceType}
<d:getlastmodified>${escapeLanXmlText(entry.lastModified)}</d:getlastmodified>
${contentLength}
<d:getcontenttype>${escapeLanXmlText(entry.contentType)}</d:getcontenttype>
${etag}
</d:prop>
<d:status>HTTP/1.1 200 OK</d:status>
</d:propstat>
</d:response>`
}

async function handleVirtualRootPropfind(
	req: IncomingMessage,
	res: ServerResponse,
	root: string,
	mountName: string,
) {
	const rootEntry = await getLanDavEntry(root, '/')
	const depth = headerValue(req.headers.depth)?.trim() ?? 'infinity'
	const virtualRoot: LanDavEntry = {
		davPath: '/',
		absPath: root,
		isDir: true,
		size: 0,
		mtimeMs: rootEntry?.mtimeMs ?? Date.now(),
		ctimeMs: rootEntry?.ctimeMs ?? Date.now(),
		ino: rootEntry?.ino ?? 0,
		etag: null,
		lastModified: rootEntry?.lastModified ?? new Date().toUTCString(),
		contentType: 'httpd/unix-directory',
	}
	const responses = [propfindResponseXml(virtualRoot, '/')]
	if (depth !== '0' && rootEntry) {
		responses.push(
			propfindResponseXml(rootEntry, toLanExternalDavPath('/', mountName)),
		)
	}
	const payload = Buffer.from(
		`<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
${responses.join('\n')}
</d:multistatus>`,
		'utf8',
	)
	res.writeHead(207, {
		'Content-Type': 'application/xml; charset=utf-8',
		'Content-Length': String(payload.byteLength),
		DAV: '1, 2',
	})
	res.end(payload)
}

async function handlePropfind(
	req: IncomingMessage,
	res: ServerResponse,
	root: string,
	davPath: string,
	mountName: string,
) {
	const entry = await getLanDavEntry(root, davPath)
	if (!entry) {
		sendLanText(res, 404, 'Not Found')
		return
	}
	const depth = headerValue(req.headers.depth)?.trim() ?? 'infinity'
	const entries: LanDavEntry[] = [entry]
	if (entry.isDir && depth !== '0') {
		entries.push(...(await listLanDavChildren(root, entry)))
	}
	const body = `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
${entries
	.map((item) =>
		propfindResponseXml(item, toLanExternalDavPath(item.davPath, mountName)),
	)
	.join('\n')}
</d:multistatus>`
	const payload = Buffer.from(body, 'utf8')
	res.writeHead(207, {
		'Content-Type': 'application/xml; charset=utf-8',
		'Content-Length': String(payload.byteLength),
		DAV: '1, 2',
	})
	res.end(payload)
}

function etagMatches(value: string | undefined, etag: string | null): boolean {
	if (!value || !etag) return false
	const candidates = value.split(',').map((part) => part.trim())
	return candidates.some(
		(candidate) =>
			candidate === '*' ||
			normalizeLanEtagValue(candidate) === normalizeLanEtagValue(etag),
	)
}

async function handleGet(
	req: IncomingMessage,
	res: ServerResponse,
	root: string,
	davPath: string,
	headOnly: boolean,
) {
	const entry = await getLanDavEntry(root, davPath)
	if (!entry) {
		sendLanText(res, 404, 'Not Found')
		return
	}
	if (entry.isDir || !entry.etag) {
		sendLanText(res, 405, 'Method Not Allowed')
		return
	}
	const etag = entry.etag
	if (etagMatches(headerValue(req.headers['if-none-match']), etag)) {
		sendLanEmpty(res, 304, { ETag: etag })
		return
	}

	const baseHeaders: Record<string, string> = {
		'Content-Type': entry.contentType,
		ETag: etag,
		'Last-Modified': entry.lastModified,
		'Accept-Ranges': 'bytes',
	}

	const rangeHeader = headerValue(req.headers.range)
	const ifRange = headerValue(req.headers['if-range'])
	const useRange = Boolean(rangeHeader) && lanIfRangeMatches(ifRange, etag)
	const parsedRange = useRange
		? parseLanRangeHeader(rangeHeader, entry.size)
		: ({ kind: 'none' } as const)

	if (parsedRange.kind === 'unsatisfiable') {
		sendLanEmpty(res, 416, {
			...baseHeaders,
			'Content-Range': `bytes */${entry.size}`,
		})
		return
	}

	let status = 200
	let start = 0
	let end = entry.size - 1
	let contentLength = entry.size
	const headers = { ...baseHeaders }
	if (parsedRange.kind === 'range') {
		status = 206
		start = parsedRange.start
		end = parsedRange.end
		contentLength = end - start + 1
		headers['Content-Range'] = `bytes ${start}-${end}/${entry.size}`
	}
	headers['Content-Length'] = String(contentLength)
	if (entry.size === 0) {
		sendLanEmpty(res, status, headers)
		return
	}
	if (headOnly) {
		sendLanEmpty(res, status, headers)
		return
	}
	res.writeHead(status, headers)
	const { pipeline } = getNodeStreamPromises()
	await pipeline(
		getLanFs().createReadStream(entry.absPath, { start, end }),
		res,
	)
}

async function handlePut(
	req: IncomingMessage,
	res: ServerResponse,
	root: string,
	davPath: string,
) {
	if (davPath === '/') {
		sendLanText(res, 405, 'Method Not Allowed')
		return
	}
	const absPath = resolveLanWithinRoot(root, davPath)
	if (!absPath) {
		sendLanText(res, 400, 'Bad Request')
		return
	}
	const parent = await getLanDavEntry(root, parentLanDavPath(davPath))
	if (!parent || !parent.isDir) {
		sendLanText(res, 409, 'Conflict')
		return
	}
	const existing = await getLanDavEntry(root, davPath)
	if (existing?.isDir) {
		sendLanText(res, 409, 'Conflict')
		return
	}

	const ifMatch = headerValue(req.headers['if-match'])
	if (ifMatch) {
		if (!existing) {
			if (ifMatch.trim() === '*') {
				sendLanText(res, 412, 'Precondition Failed')
			} else {
				sendLanText(res, 409, 'Conflict')
			}
			return
		}
		if (
			normalizeLanEtagValue(ifMatch) !== normalizeLanEtagValue(existing.etag)
		) {
			sendLanText(res, 412, 'Precondition Failed')
			return
		}
	}
	const ifNoneMatch = headerValue(req.headers['if-none-match'])
	if (ifNoneMatch && existing && ifNoneMatch.trim() === '*') {
		sendLanText(res, 412, 'Precondition Failed')
		return
	}

	await writeLanFileAtomic(absPath, req)
	sendLanEmpty(res, existing ? 204 : 201)
}

async function handleDelete(
	res: ServerResponse,
	root: string,
	davPath: string,
) {
	if (davPath === '/') {
		sendLanText(res, 403, 'Forbidden')
		return
	}
	const absPath = resolveLanWithinRoot(root, davPath)
	if (!absPath) {
		sendLanText(res, 400, 'Bad Request')
		return
	}
	if (!(await lanPathExists(absPath))) {
		sendLanText(res, 404, 'Not Found')
		return
	}
	await getLanFsPromises().rm(absPath, { recursive: true, force: false })
	sendLanEmpty(res, 204)
}

async function handleMkcol(res: ServerResponse, root: string, davPath: string) {
	if (davPath === '/' || (await getLanDavEntry(root, davPath))) {
		sendLanText(res, 405, 'Method Not Allowed')
		return
	}
	const parent = await getLanDavEntry(root, parentLanDavPath(davPath))
	if (!parent || !parent.isDir) {
		sendLanText(res, 409, 'Conflict')
		return
	}
	const absPath = resolveLanWithinRoot(root, davPath)
	if (!absPath) {
		sendLanText(res, 400, 'Bad Request')
		return
	}
	await getLanFsPromises().mkdir(absPath)
	sendLanEmpty(res, 201)
}

async function resolveDestination(
	req: IncomingMessage,
	root: string,
	mountName: string,
): Promise<string | null> {
	const destination = headerValue(req.headers.destination)
	if (!destination) return null
	try {
		const url = new URL(destination, 'http://localhost')
		const externalPath = lanDavPathFromRoutePath(url.pathname)
		if (!externalPath) return null
		const mapped = mapLanExternalDavPath(externalPath, mountName)
		if (!mapped || mapped.kind !== 'mounted') return null
		const davPath = mapped.internalPath
		if (davPath === '/') return null
		const absPath = resolveLanWithinRoot(root, davPath)
		if (!absPath) return null
		return davPath
	} catch {
		return null
	}
}

async function prepareDestination(
	root: string,
	destDavPath: string,
	overwrite: boolean,
): Promise<{ destAbs: string; existed: boolean } | { error: number }> {
	const destAbs = resolveLanWithinRoot(root, destDavPath)
	if (!destAbs) return { error: 400 }
	const parent = await getLanDavEntry(root, parentLanDavPath(destDavPath))
	if (!parent || !parent.isDir) return { error: 409 }
	const existed = await lanPathExists(destAbs)
	if (existed) {
		if (!overwrite) return { error: 409 }
		await getLanFsPromises().rm(destAbs, {
			recursive: true,
			force: false,
		})
	}
	return { destAbs, existed }
}

function overwriteAllowed(req: IncomingMessage): boolean {
	const raw = headerValue(req.headers.overwrite)
	return raw === undefined || raw.trim().toUpperCase() !== 'F'
}

async function handleMove(
	req: IncomingMessage,
	res: ServerResponse,
	root: string,
	davPath: string,
	mountName: string,
) {
	if (davPath === '/') {
		sendLanText(res, 403, 'Forbidden')
		return
	}
	const source = await getLanDavEntry(root, davPath)
	if (!source) {
		sendLanText(res, 404, 'Not Found')
		return
	}
	const destDavPath = await resolveDestination(req, root, mountName)
	if (!destDavPath) {
		sendLanText(res, 400, 'Bad Request')
		return
	}
	if (destDavPath === davPath) {
		sendLanEmpty(res, 204)
		return
	}
	const prepared = await prepareDestination(
		root,
		destDavPath,
		overwriteAllowed(req),
	)
	if ('error' in prepared) {
		sendLanText(
			res,
			prepared.error,
			prepared.error === 409 ? 'Conflict' : 'Bad Request',
		)
		return
	}
	await getLanFsPromises().rename(source.absPath, prepared.destAbs)
	sendLanEmpty(res, prepared.existed ? 204 : 201)
}

async function handleCopy(
	req: IncomingMessage,
	res: ServerResponse,
	root: string,
	davPath: string,
	mountName: string,
) {
	if (davPath === '/') {
		sendLanText(res, 403, 'Forbidden')
		return
	}
	const source = await getLanDavEntry(root, davPath)
	if (!source) {
		sendLanText(res, 404, 'Not Found')
		return
	}
	const destDavPath = await resolveDestination(req, root, mountName)
	if (!destDavPath) {
		sendLanText(res, 400, 'Bad Request')
		return
	}
	if (destDavPath === davPath) {
		sendLanEmpty(res, 204)
		return
	}
	const prepared = await prepareDestination(
		root,
		destDavPath,
		overwriteAllowed(req),
	)
	if ('error' in prepared) {
		sendLanText(
			res,
			prepared.error,
			prepared.error === 409 ? 'Conflict' : 'Bad Request',
		)
		return
	}
	await getLanFsPromises().cp(source.absPath, prepared.destAbs, {
		recursive: source.isDir,
		errorOnExist: false,
		force: true,
	})
	sendLanEmpty(res, prepared.existed ? 204 : 201)
}

export async function handleLanDavRequest(
	req: IncomingMessage,
	res: ServerResponse,
	root: string,
	mountName: string,
): Promise<void> {
	const url = new URL(req.url ?? '/', 'http://localhost')
	const externalPath = lanDavPathFromRoutePath(url.pathname)
	if (externalPath === null) {
		sendLanText(res, 404, 'Not Found')
		return
	}
	const mapped = mapLanExternalDavPath(externalPath, mountName)
	if (!mapped) {
		sendLanText(res, 404, 'Not Found')
		return
	}
	if (mapped.kind === 'virtual-root') {
		if (req.method === 'OPTIONS') {
			sendLanEmpty(res, 200, {
				DAV: '1, 2',
				Allow: LAN_DAV_ALLOW,
				'MS-Author-Via': 'DAV',
			})
			return
		}
		if (req.method === 'PROPFIND') {
			await handleVirtualRootPropfind(req, res, root, mountName)
			return
		}
		sendLanEmpty(res, 405, { Allow: LAN_DAV_ALLOW })
		return
	}
	const davPath = mapped.internalPath
	switch (req.method) {
		case 'OPTIONS':
			sendLanEmpty(res, 200, {
				DAV: '1, 2',
				Allow: LAN_DAV_ALLOW,
				'MS-Author-Via': 'DAV',
			})
			return
		case 'PROPFIND':
			await handlePropfind(req, res, root, davPath, mountName)
			return
		case 'GET':
			await handleGet(req, res, root, davPath, false)
			return
		case 'HEAD':
			await handleGet(req, res, root, davPath, true)
			return
		case 'PUT':
			await handlePut(req, res, root, davPath)
			return
		case 'DELETE':
			await handleDelete(res, root, davPath)
			return
		case 'MKCOL':
			await handleMkcol(res, root, davPath)
			return
		case 'MOVE':
			await handleMove(req, res, root, davPath, mountName)
			return
		case 'COPY':
			await handleCopy(req, res, root, davPath, mountName)
			return
		default:
			sendLanEmpty(res, 405, { Allow: LAN_DAV_ALLOW })
	}
}
