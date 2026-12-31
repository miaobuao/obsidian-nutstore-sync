export function sanitizeLanMountName(raw: string): string {
	const cleaned = raw
		.trim()
		.replaceAll('\\', '_')
		.replaceAll('/', '_')
		.replaceAll('\0', '')
	if (!cleaned || cleaned === '.' || cleaned === '..') return ''
	return cleaned
}
