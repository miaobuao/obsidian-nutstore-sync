import { describe, expect, it } from 'vitest'
import { sha256Base64 } from './sha256'
import { contentEtagFromHash } from './content-etag'

describe('contentEtagFromHash', () => {
	it.each([
		['', 'Xdl1lMPe8DdWRR5kCJVEkQ'],
		['中性内容 Neutral content 🌿\n第二行 📘', 'B69nY4-oW1Sz_60f8SwHdA'],
		[
			'图标 emoji 👨\u200d👩\u200d👧\u200d👦 🏳️\u200d🌈 🛠️',
			'NxFyYZQJKkOTkBqDpH6PPg',
		],
	])(
		'derives the Nutstore ETag from the recorded SHA-256 of %j',
		async (text, expected) => {
			const hash = await sha256Base64(new TextEncoder().encode(text))
			expect(contentEtagFromHash(hash)).toBe(expected)
		},
	)
})
