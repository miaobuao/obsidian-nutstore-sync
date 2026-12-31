type IncomingMessage = import('node:http').IncomingMessage
type ServerResponse = import('node:http').ServerResponse
type Socket = import('node:net').Socket
import type { DeviceSettings } from '~/migrations/versioned-types'
import { resolveLanRootPath } from './lan-root'
import { handleLanDavRequest } from './dav-handler'
import { LanDeltaIndex } from './delta-index'
import { getNodeCrypto, getNodeHttp } from './node-runtime'
import {
	handleLanNsdavDeltaRequest,
	handleLanNsdavLatestCursorRequest,
} from './nsdav-handler'

type LanShareSettings = DeviceSettings['lanService']

function safeStringEquals(a: string, b: string): boolean {
	const crypto = getNodeCrypto()
	const bufferA = Buffer.from(a, 'utf8')
	const bufferB = Buffer.from(b, 'utf8')
	if (bufferA.byteLength !== bufferB.byteLength) return false
	return crypto.timingSafeEqual(bufferA, bufferB)
}

function parseBasicAuth(
	header: string | undefined,
): { username: string; password: string } | null {
	if (!header?.startsWith('Basic ')) return null
	try {
		const decoded = Buffer.from(header.slice(6).trim(), 'base64').toString(
			'utf8',
		)
		const separator = decoded.indexOf(':')
		if (separator < 0) return null
		return {
			username: decoded.slice(0, separator),
			password: decoded.slice(separator + 1),
		}
	} catch {
		return null
	}
}

function sendText(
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

export class LanHelperServer {
	private server: import('node:http').Server | null = null
	private readonly sockets = new Set<Socket>()
	private deltaIndex: LanDeltaIndex | null = null
	private deltaRoot: string | null = null

	constructor(
		private readonly getSettings: () => LanShareSettings,
		private readonly getMountName: () => string,
	) {}

	get running(): boolean {
		return this.server !== null
	}

	async start(port: number): Promise<void> {
		if (this.server) await this.stop()
		const http = getNodeHttp()
		const server = http.createServer((req, res) => {
			void this.handleRequest(req, res).catch((error: unknown) => {
				console.error('[Nutstore LAN Share] request failed', error)
				if (!res.headersSent) {
					sendText(res, 500, 'Internal Server Error')
				} else if (!res.destroyed) {
					res.destroy()
				}
			})
		})
		server.on('connection', (socket) => {
			this.sockets.add(socket)
			socket.on('close', () => this.sockets.delete(socket))
		})
		await new Promise<void>((resolve, reject) => {
			const onError = (error: Error) => {
				server.off('listening', onListening)
				reject(error)
			}
			const onListening = () => {
				server.off('error', onError)
				resolve()
			}
			server.once('error', onError)
			server.once('listening', onListening)
			server.listen(port, '0.0.0.0')
		})
		this.server = server
	}

	async stop(): Promise<void> {
		const server = this.server
		this.server = null
		if (!server) return
		for (const socket of this.sockets) {
			socket.destroy()
		}
		this.sockets.clear()
		await new Promise<void>((resolve) => {
			server.close(() => resolve())
		})
	}

	private getDeltaIndex(root: string): LanDeltaIndex {
		if (this.deltaIndex && this.deltaRoot === root) {
			return this.deltaIndex
		}
		this.deltaRoot = root
		this.deltaIndex = new LanDeltaIndex(root)
		return this.deltaIndex
	}

	private authorized(req: IncomingMessage): boolean {
		const settings = this.getSettings()
		const credentials = parseBasicAuth(req.headers.authorization)
		if (!credentials) return false
		return (
			safeStringEquals(credentials.username, settings.username) &&
			safeStringEquals(credentials.password, settings.password)
		)
	}

	private async handleRequest(
		req: IncomingMessage,
		res: ServerResponse,
	): Promise<void> {
		if (!this.authorized(req)) {
			sendText(res, 401, 'Unauthorized', {
				'WWW-Authenticate': 'Basic realm="Nutstore Sync Helper"',
			})
			return
		}
		const url = new URL(req.url ?? '/', 'http://localhost')
		const pathname = url.pathname
		if (pathname === '/dav' || pathname.startsWith('/dav/')) {
			const root = await resolveLanRootPath(this.getSettings().rootPath)
			if (!root) {
				sendText(res, 503, 'Sync root is not configured or unavailable')
				return
			}
			await handleLanDavRequest(req, res, root, this.getMountName())
			return
		}
		if (pathname === '/nsdav/delta') {
			if (req.method !== 'POST') {
				sendText(res, 405, 'Method Not Allowed', { Allow: 'POST' })
				return
			}
			const root = await resolveLanRootPath(this.getSettings().rootPath)
			if (!root) {
				sendText(res, 503, 'Sync root is not configured or unavailable')
				return
			}
			await handleLanNsdavDeltaRequest(
				req,
				res,
				this.getDeltaIndex(root),
				this.getMountName(),
			)
			return
		}
		if (pathname === '/nsdav/latestDeltaCursor') {
			if (req.method !== 'POST') {
				sendText(res, 405, 'Method Not Allowed', { Allow: 'POST' })
				return
			}
			const root = await resolveLanRootPath(this.getSettings().rootPath)
			if (!root) {
				sendText(res, 503, 'Sync root is not configured or unavailable')
				return
			}
			await handleLanNsdavLatestCursorRequest(
				req,
				res,
				this.getDeltaIndex(root),
			)
			return
		}
		sendText(res, 404, 'Not Found')
	}
}
