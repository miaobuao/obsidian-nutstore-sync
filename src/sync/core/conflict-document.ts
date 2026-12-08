import { diff_match_patch } from 'diff-match-patch'
import { diff3Segments, diffComm } from '~/sync/core/merge-engines/line-diff3'
import {
	detectLineEnding,
	parseMergeConflictDocument,
	type MergeConflictSegment,
} from '~/utils/merge-conflict-markers'

export type ConflictSegment = MergeConflictSegment
export type ConflictHunkSegment = Extract<ConflictSegment, { kind: 'hunk' }>

export interface ConflictDocument {
	eol: '\n' | '\r\n'
	segments: readonly ConflictSegment[]
	hunkCount: number
}

export type HunkChoice =
	| { kind: 'left' }
	| { kind: 'right' }
	| { kind: 'both'; order: 'left-first' | 'right-first' }
	| { kind: 'base' }
	| { kind: 'none' }
	| { kind: 'custom'; text: string }

export type HunkChoiceMap =
	| ReadonlyMap<string, HunkChoice>
	| Readonly<Record<string, HunkChoice | undefined>>

export type CommonEditMap =
	| ReadonlyMap<number, string>
	| Readonly<Record<number, string | undefined>>

export interface InlineDiffRun {
	text: string
	changed: boolean
}

export const MAX_MARKER_INSPECT_BYTES = 2 * 1024 * 1024

const MAX_INLINE_DIFF_CHARS = 8_000
const INLINE_DIFF_TIMEOUT_SECONDS = 0.05
const INLINE_DIFF_EDIT_COST = 4
const ASCII_WORD_RE = /[A-Za-z0-9_]+/g

const graphemeSegmenter =
	typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
		? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
		: null

/**
 * Reconstructs inline runs aligned to atomic display units (ASCII words/numbers
 * and Unicode grapheme clusters) so UTF-16 diffs from diff-match-patch never
 * split English words/numbers (e.g. "1[5]:[0]0") or surrogate-pair / ZWJ emoji
 * mid-glyph.
 */
function buildRunsFromChangedMask(
	text: string,
	changed: Uint8Array,
): InlineDiffRun[] {
	if (!text) return []
	const runs: InlineDiffRun[] = []
	const push = (chunk: string, isChanged: boolean) => {
		if (!chunk) return
		const last = runs[runs.length - 1]
		if (last && last.changed === isChanged) {
			last.text += chunk
		} else {
			runs.push({ text: chunk, changed: isChanged })
		}
	}
	const rangeChanged = (start: number, end: number): boolean => {
		for (let i = start; i < end; i += 1) {
			if (changed[i]) return true
		}
		return false
	}
	const pushGraphemesRange = (startOffset: number, endOffset: number) => {
		if (startOffset >= endOffset) return
		const slice = text.slice(startOffset, endOffset)
		if (graphemeSegmenter) {
			for (const part of graphemeSegmenter.segment(slice)) {
				const s = startOffset + part.index
				push(part.segment, rangeChanged(s, s + part.segment.length))
			}
			return
		}
		for (let i = startOffset; i < endOffset; ) {
			const cp = text.codePointAt(i) ?? 0
			const step = cp > 0xffff ? 2 : 1
			push(text.slice(i, i + step), rangeChanged(i, i + step))
			i += step
		}
	}

	let cursor = 0
	ASCII_WORD_RE.lastIndex = 0
	let match = ASCII_WORD_RE.exec(text)
	while (match !== null) {
		pushGraphemesRange(cursor, match.index)
		const end = match.index + match[0].length
		push(match[0], rangeChanged(match.index, end))
		cursor = end
		match = ASCII_WORD_RE.exec(text)
	}
	pushGraphemesRange(cursor, text.length)
	return runs
}

export function buildConflictCopyDocument(
	originalText: string,
	copyText: string,
	baseText?: string,
): ConflictDocument {
	const eol = detectLineEnding(originalText)
	const leftLines = originalText.split(/\r?\n/)
	const rightLines = copyText.split(/\r?\n/)
	const segments: ConflictSegment[] = []
	let hunkCount = 0

	const appendCommon = (lines: readonly string[]) => {
		if (!lines.length) return
		const previous = segments[segments.length - 1]
		if (previous?.kind === 'common') {
			for (const line of lines) previous.lines.push(line)
		} else {
			segments.push({ kind: 'common', lines: lines.slice() })
		}
	}
	const appendHunk = (left: string[], right: string[], base?: string[]) => {
		segments.push({
			kind: 'hunk',
			id: `hunk-${hunkCount++}`,
			leftLines: left,
			rightLines: right,
			...(base === undefined ? {} : { baseLines: base }),
		})
	}

	if (baseText !== undefined) {
		const merge = diff3Segments(leftLines, baseText.split(/\r?\n/), rightLines)
		for (const segment of merge.segments) {
			if (segment.kind === 'conflict') {
				appendHunk(
					segment.localLines.slice(),
					segment.remoteLines.slice(),
					segment.baseLines.slice(),
				)
			} else {
				appendCommon(segment.lines)
			}
		}
	} else {
		for (const region of diffComm(leftLines, rightLines)) {
			if (region.common !== undefined) appendCommon(region.common)
			else appendHunk(region.buffer1, region.buffer2)
		}
	}

	return { eol, segments, hunkCount }
}

export function buildMarkerConflictDocument(text: string): ConflictDocument {
	const { eol, segments, hunkCount } = parseMergeConflictDocument(text)
	return { eol, segments, hunkCount }
}

export function resolveHunkLines(
	hunk: ConflictHunkSegment,
	choice: HunkChoice,
): string[] {
	switch (choice.kind) {
		case 'left':
			return hunk.leftLines.slice()
		case 'right':
			return hunk.rightLines.slice()
		case 'both':
			return choice.order === 'left-first'
				? [...hunk.leftLines, ...hunk.rightLines]
				: [...hunk.rightLines, ...hunk.leftLines]
		case 'base':
			return hunk.baseLines ? hunk.baseLines.slice() : []
		case 'none':
			return []
		case 'custom':
			return choice.text === '' ? [] : choice.text.split(/\r?\n/)
	}
}

function isChoiceMap(
	choices: HunkChoiceMap,
): choices is ReadonlyMap<string, HunkChoice> {
	return choices instanceof Map
}

function readChoice(choices: HunkChoiceMap, id: string): HunkChoice | undefined {
	if (isChoiceMap(choices)) {
		return choices.get(id)
	}
	return Object.prototype.hasOwnProperty.call(choices, id)
		? choices[id]
		: undefined
}

function isCommonEditMap(
	edits: CommonEditMap,
): edits is ReadonlyMap<number, string> {
	return edits instanceof Map
}

function readCommonEdit(
	edits: CommonEditMap,
	index: number,
): string | undefined {
	if (isCommonEditMap(edits)) {
		return edits.get(index)
	}
	return Object.prototype.hasOwnProperty.call(edits, index)
		? edits[index]
		: undefined
}

export function assembleConflictDocument(
	doc: ConflictDocument,
	choices: HunkChoiceMap,
	commonEdits?: CommonEditMap,
): string | null {
	const output: string[] = []
	for (let segIdx = 0; segIdx < doc.segments.length; segIdx += 1) {
		const segment = doc.segments[segIdx]
		if (segment.kind === 'common') {
			const edited = commonEdits
				? readCommonEdit(commonEdits, segIdx)
				: undefined
			if (edited !== undefined) {
				if (edited !== '') {
					const lines = edited.split(/\r?\n/)
					for (let i = 0; i < lines.length; i += 1) {
						output.push(lines[i])
					}
				}
			} else {
				for (let i = 0; i < segment.lines.length; i += 1) {
					output.push(segment.lines[i])
				}
			}
			continue
		}
		const choice = readChoice(choices, segment.id)
		if (!choice) return null
		const resolved = resolveHunkLines(segment, choice)
		for (let i = 0; i < resolved.length; i += 1) {
			output.push(resolved[i])
		}
	}
	return output.join(doc.eol)
}

export function diffInlineRuns(
	leftText: string,
	rightText: string,
): { left: InlineDiffRun[]; right: InlineDiffRun[] } {
	if (leftText === rightText) {
		return {
			left: leftText ? [{ text: leftText, changed: false }] : [],
			right: rightText ? [{ text: rightText, changed: false }] : [],
		}
	}

	if (leftText.length + rightText.length > MAX_INLINE_DIFF_CHARS) {
		return {
			left: leftText ? [{ text: leftText, changed: false }] : [],
			right: rightText ? [{ text: rightText, changed: false }] : [],
		}
	}

	const dmp = new diff_match_patch()
	dmp.Diff_Timeout = INLINE_DIFF_TIMEOUT_SECONDS
	dmp.Diff_EditCost = INLINE_DIFF_EDIT_COST
	const diffs = dmp.diff_main(leftText, rightText)
	dmp.diff_cleanupSemantic(diffs)
	dmp.diff_cleanupEfficiency(diffs)

	const leftChanged = new Uint8Array(leftText.length)
	const rightChanged = new Uint8Array(rightText.length)
	let leftOffset = 0
	let rightOffset = 0

	for (let i = 0; i < diffs.length; i += 1) {
		const [op, chunk] = diffs[i]
		const len = chunk.length
		if (op === diff_match_patch.DIFF_EQUAL) {
			leftOffset += len
			rightOffset += len
		} else if (op === diff_match_patch.DIFF_DELETE) {
			leftChanged.fill(1, leftOffset, leftOffset + len)
			leftOffset += len
		} else if (op === diff_match_patch.DIFF_INSERT) {
			rightChanged.fill(1, rightOffset, rightOffset + len)
			rightOffset += len
		}
	}

	return {
		left: buildRunsFromChangedMask(leftText, leftChanged),
		right: buildRunsFromChangedMask(rightText, rightChanged),
	}
}
