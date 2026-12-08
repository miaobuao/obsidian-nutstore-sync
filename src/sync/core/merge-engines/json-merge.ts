import { isEqual } from 'es-toolkit/compat'
import { classifyPath } from '../path-classifier'
import { detectJsonIndent, isPlainObject, type JsonValue } from './json-utils'
import type {
	IntelligentMergeParams,
	IntelligentMergeResult,
	MergeEngine,
} from './types'

const MISSING_JSON_VALUE = Symbol('missing-json-value')

type MissingJsonValue = typeof MISSING_JSON_VALUE
type ParsedJsonResult =
	{ readonly ok: true; readonly value: JsonValue } | { readonly ok: false }

export function isJsonPath(filePath: string, configDir?: string): boolean {
	const { kind } = classifyPath(filePath, configDir)
	return kind === 'config-json' || kind === 'vault-json'
}

function parseJsonValue(text: string): ParsedJsonResult {
	try {
		return { ok: true, value: JSON.parse(text) }
	} catch {
		return { ok: false }
	}
}

function jsonValuesEqual(
	left: JsonValue | MissingJsonValue,
	right: JsonValue | MissingJsonValue,
): boolean {
	if (left === MISSING_JSON_VALUE || right === MISSING_JSON_VALUE) {
		return left === right
	}
	return isEqual(left, right)
}

function mergeJsonValue(
	base: JsonValue | MissingJsonValue,
	local: JsonValue,
	remote: JsonValue,
): JsonValue
function mergeJsonValue(
	base: JsonValue | MissingJsonValue,
	local: JsonValue | MissingJsonValue,
	remote: JsonValue | MissingJsonValue,
): JsonValue | MissingJsonValue
function mergeJsonValue(
	base: JsonValue | MissingJsonValue,
	local: JsonValue | MissingJsonValue,
	remote: JsonValue | MissingJsonValue,
): JsonValue | MissingJsonValue {
	if (jsonValuesEqual(local, remote)) {
		return local
	}
	if (jsonValuesEqual(local, base)) {
		return remote
	}
	if (jsonValuesEqual(remote, base)) {
		return local
	}

	if (
		isPlainObject(local) &&
		isPlainObject(remote) &&
		(isPlainObject(base) || base === MISSING_JSON_VALUE)
	) {
		const baseObject = base === MISSING_JSON_VALUE ? ({} as const) : base
		const keys = new Set([
			...Object.keys(local),
			...Object.keys(remote),
			...Object.keys(baseObject),
		])
		const merged = Object.create(null) as { [key: string]: JsonValue }

		for (const key of keys) {
			const mergedValue = mergeJsonValue(
				Object.hasOwn(baseObject, key) ? baseObject[key] : MISSING_JSON_VALUE,
				Object.hasOwn(local, key) ? local[key] : MISSING_JSON_VALUE,
				Object.hasOwn(remote, key) ? remote[key] : MISSING_JSON_VALUE,
			)
			if (mergedValue !== MISSING_JSON_VALUE) {
				merged[key] = mergedValue
			}
		}

		return merged
	}

	// Concurrent changes use the existing local-priority product rule.
	return local
}

function mergeJsonStrings(
	baseText: string,
	localText: string,
	remoteText: string,
	hasBase: boolean,
): IntelligentMergeResult {
	const localParsed = parseJsonValue(localText)
	const remoteParsed = parseJsonValue(remoteText)

	if (!localParsed.ok && !remoteParsed.ok) {
		return {
			success: false,
			conflictReason: 'invalid-syntax',
			error: 'Invalid JSON on both local and remote',
		}
	}
	if (!localParsed.ok) {
		return {
			success: false,
			conflictReason: 'invalid-syntax',
			error: 'Invalid JSON on local',
		}
	}
	if (!remoteParsed.ok) {
		return {
			success: false,
			conflictReason: 'invalid-syntax',
			error: 'Invalid JSON on remote',
		}
	}

	if (isEqual(localParsed.value, remoteParsed.value)) {
		return { success: true, isIdentical: true }
	}

	const baseParsed = hasBase
		? parseJsonValue(baseText)
		: ({ ok: false } as const)
	const base = baseParsed.ok ? baseParsed.value : MISSING_JSON_VALUE
	const merged = mergeJsonValue(base, localParsed.value, remoteParsed.value)

	const trailingNewline = localText.endsWith('\n') ? '\n' : ''
	return {
		success: true,
		mergedText:
			JSON.stringify(merged, null, detectJsonIndent(localText)) +
			trailingNewline,
	}
}

export const jsonMergeEngine: MergeEngine = {
	id: 'json',
	match: isJsonPath,
	merge(params: IntelligentMergeParams): IntelligentMergeResult {
		const {
			baseContentText,
			localContentText,
			remoteContentText,
			hasBase = true,
		} = params
		return mergeJsonStrings(
			baseContentText,
			localContentText,
			remoteContentText,
			hasBase,
		)
	},
}
