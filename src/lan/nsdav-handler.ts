type IncomingMessage = import('node:http').IncomingMessage
type ServerResponse = import('node:http').ServerResponse
import { XMLParser } from 'fast-xml-parser'
import { buildLanDeltaXml, buildLanLatestCursorXml } from './nsdav-xml'
import { toLanExternalDavPath } from './dav-path'
import { LanDeltaIndex } from './delta-index'

const lanXmlParser = new XMLParser({
	ignoreAttributes: true,
	removeNSPrefix: true,
	parseTagValue: false,
	trimValues: true,
})

interface ParsedLanDeltaRequest {
	delta?: {
		cursor?: unknown
	}
}

async function readLanRequestBody(req: IncomingMessage): Promise<string> {
	const chunks: Buffer[] = []
	let total = 0
	for await (const chunk of req) {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
		total += buffer.byteLength
		if (total > 1024 * 1024) {
			throw new Error('Request body too large')
		}
		chunks.push(buffer)
	}
	return Buffer.concat(chunks).toString('utf8')
}

function extractLanCursor(body: string): string | undefined {
	try {
		const parsed = lanXmlParser.parse(body) as ParsedLanDeltaRequest
		const cursor = parsed.delta?.cursor
		if (typeof cursor === 'string') return cursor
		if (typeof cursor === 'number') return String(cursor)
	} catch {
		// Treat malformed bodies as a reset request.
	}
	return undefined
}

function sendLanXml(res: ServerResponse, status: number, xml: string) {
	const body = Buffer.from(xml, 'utf8')
	res.writeHead(status, {
		'Content-Type': 'application/xml; charset=utf-8',
		'Content-Length': String(body.byteLength),
	})
	res.end(body)
}

export async function handleLanNsdavDeltaRequest(
	req: IncomingMessage,
	res: ServerResponse,
	index: LanDeltaIndex,
	mountName: string,
): Promise<void> {
	const body = await readLanRequestBody(req)
	const cursor = extractLanCursor(body)
	const result = await index.getDelta(cursor)
	sendLanXml(
		res,
		200,
		buildLanDeltaXml({
			reset: result.reset,
			cursor: result.cursor,
			entries: result.entries.map((entry) => ({
				...entry,
				path: toLanExternalDavPath(entry.path, mountName),
			})),
		}),
	)
}

export async function handleLanNsdavLatestCursorRequest(
	req: IncomingMessage,
	res: ServerResponse,
	index: LanDeltaIndex,
): Promise<void> {
	await readLanRequestBody(req)
	const cursor = await index.getLatestCursor()
	sendLanXml(res, 200, buildLanLatestCursorXml(cursor))
}
