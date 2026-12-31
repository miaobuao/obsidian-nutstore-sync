export type ParsedLanRange =
	| { kind: 'none' }
	| { kind: 'range'; start: number; end: number }
	| { kind: 'unsatisfiable' }

export function parseLanRangeHeader(
	header: string | undefined,
	size: number,
): ParsedLanRange {
	if (!header) return { kind: 'none' }
	const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim())
	if (!match) return { kind: 'none' }
	const [, rawStart, rawEnd] = match
	if (rawStart === '' && rawEnd === '') return { kind: 'unsatisfiable' }
	if (size <= 0) return { kind: 'unsatisfiable' }

	let start: number
	let end: number
	if (rawStart === '') {
		const suffixLength = Number(rawEnd)
		if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
			return { kind: 'unsatisfiable' }
		}
		start = Math.max(0, size - suffixLength)
		end = size - 1
	} else {
		start = Number(rawStart)
		if (!Number.isSafeInteger(start) || start < 0 || start >= size) {
			return { kind: 'unsatisfiable' }
		}
		end = rawEnd === '' ? size - 1 : Math.min(Number(rawEnd), size - 1)
		if (!Number.isSafeInteger(end) || end < start) {
			return { kind: 'unsatisfiable' }
		}
	}
	return { kind: 'range', start, end }
}

export function normalizeLanEtagValue(
	value: string | null | undefined,
): string {
	if (!value) return ''
	let normalized = value.trim()
	if (normalized.startsWith('W/')) normalized = normalized.slice(2)
	if (
		normalized.length >= 2 &&
		normalized.startsWith('"') &&
		normalized.endsWith('"')
	) {
		normalized = normalized.slice(1, -1)
	}
	return normalized
}

export function lanIfRangeMatches(
	ifRange: string | null | undefined,
	etag: string | null,
): boolean {
	if (!ifRange) return true
	if (!etag) return false
	return normalizeLanEtagValue(ifRange) === normalizeLanEtagValue(etag)
}
