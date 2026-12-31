export function contentTypeForLanPath(filePath: string): string {
	const dot = filePath.lastIndexOf('.')
	const ext = dot >= 0 ? filePath.slice(dot).toLowerCase() : ''
	switch (ext) {
		case '.md':
		case '.markdown':
			return 'text/markdown; charset=utf-8'
		case '.txt':
			return 'text/plain; charset=utf-8'
		case '.json':
			return 'application/json; charset=utf-8'
		case '.html':
		case '.htm':
			return 'text/html; charset=utf-8'
		case '.css':
			return 'text/css; charset=utf-8'
		case '.js':
		case '.mjs':
		case '.cjs':
			return 'text/javascript; charset=utf-8'
		case '.xml':
			return 'application/xml; charset=utf-8'
		case '.svg':
			return 'image/svg+xml'
		case '.png':
			return 'image/png'
		case '.jpg':
		case '.jpeg':
			return 'image/jpeg'
		case '.gif':
			return 'image/gif'
		case '.webp':
			return 'image/webp'
		case '.pdf':
			return 'application/pdf'
		default:
			return 'application/octet-stream'
	}
}
