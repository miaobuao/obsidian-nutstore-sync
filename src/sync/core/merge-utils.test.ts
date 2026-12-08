import { describe, expect, it } from 'vitest'
import {
	LatestTimestampResolution,
	resolveAutoMerge,
	resolveByLatestTimestamp,
	type LatestTimestampParams,
} from './merge-utils'

/** Byte-exact fixture; binary comparisons must not depend on Node's Buffer. */
const bytes = (text: string) => new TextEncoder().encode(text)

describe('resolveAutoMerge clean 3-way text merge', () => {
	it('merges disjoint CJK/Emoji/English edits cleanly without conflict markers', () => {
		const result = resolveAutoMerge({
			filePath: '笔记/说明-🌱.md',
			baseContentText: '标题 Title\n共享段落 Shared line\n结尾 Summary',
			localContentText: '更新标题 🌿\n共享段落 Shared line\n结尾 Summary',
			remoteContentText: '标题 Title\n共享段落 Shared line\n更新结尾 📘',
			hasBase: true,
		})

		expect(result.success).toBe(true)
		expect(result.mergedText).toBe(
			'更新标题 🌿\n共享段落 Shared line\n更新结尾 📘',
		)
		expect(result.mergedText).not.toContain('<<<<<<<')
		expect(result.segments).toEqual([
			{ kind: 'local', lines: ['更新标题 🌿'] },
			{ kind: 'common', lines: ['共享段落 Shared line'] },
			{ kind: 'remote', lines: ['更新结尾 📘'] },
		])
	})

	it('returns structured conflict segments without writing conflict markers on overlapping edits', () => {
		const result = resolveAutoMerge({
			filePath: '笔记/重叠-📘.md',
			baseContentText: '标题\n原始内容\n结尾',
			localContentText: '标题\n本地内容 🌿\n结尾',
			remoteContentText: '标题\n远端内容 🚀\n结尾',
			hasBase: true,
		})

		expect(result.success).toBe(false)
		expect(result.mergedText).toBeUndefined()
		expect(result.conflictReason).toBe('overlapping-edits')
		expect(result.segments).toEqual([
			{ kind: 'common', lines: ['标题'] },
			{
				kind: 'conflict',
				localLines: ['本地内容 🌿'],
				baseLines: ['原始内容'],
				remoteLines: ['远端内容 🚀'],
			},
			{ kind: 'common', lines: ['结尾'] },
		])
	})

	it('collapses identical concurrent edits cleanly without false conflicts', () => {
		const result = resolveAutoMerge({
			filePath: '.obsidian/snippets/样式-🎨.css',
			configDir: '.obsidian',
			baseContentText: '.a { color: red; }\n/* 共享注释 */\n.b { margin: 0; }',
			localContentText: '.a { color: blue; }\n/* 共享注释 */\n.b { margin: 0; }',
			remoteContentText:
				'.a { color: blue; }\n/* 共享注释 */\n.b { padding: 4px; }',
			hasBase: true,
		})

		expect(result.success).toBe(true)
		expect(result.mergedText).toBe(
			'.a { color: blue; }\n/* 共享注释 */\n.b { padding: 4px; }',
		)
	})

	it('declines to fabricate a 3-way merge when common base is missing and sides differ', () => {
		const result = resolveAutoMerge({
			filePath: '笔记/无基线-🌱.md',
			baseContentText: '',
			localContentText: '本地版本 🌿',
			remoteContentText: '远端版本 📘',
			hasBase: false,
		})

		expect(result.success).toBe(false)
		expect(result.conflictReason).toBe('missing-base')
		expect(result.mergedText).toBeUndefined()

		const identical = resolveAutoMerge({
			filePath: '笔记/无基线-🌱.md',
			baseContentText: '',
			localContentText: '相同正文 🌱',
			remoteContentText: '相同正文 🌱',
			hasBase: false,
		})
		expect(identical).toEqual({ success: true, isIdentical: true })
	})

	it('refuses auto-merge for opaque non-note code files', () => {
		const result = resolveAutoMerge({
			filePath: 'scripts/helper.js',
			baseContentText: 'const a = 1;\nconst b = 2;',
			localContentText: 'const a = 10;\nconst b = 2;',
			remoteContentText: 'const a = 1;\nconst b = 20;',
			hasBase: true,
		})
		expect(result.success).toBe(false)
		expect(result.conflictReason).toBe('not-mergeable')
	})
})

describe('resolveByLatestTimestamp', () => {
	it('情况 1.1: 时间戳相同，应无更改', () => {
		const params: LatestTimestampParams = {
			localMtime: 1000,
			remoteMtime: 1000,
			localContent: bytes('abc'),
			remoteContent: bytes('abc'),
		}
		const result = resolveByLatestTimestamp(params)
		expect(result.status).toBe(LatestTimestampResolution.NoChange)
	})

	it('情况 1.2: 远程较新但内容相同，应无更改', () => {
		const params: LatestTimestampParams = {
			localMtime: 1000,
			remoteMtime: 1001,
			localContent: bytes('abc'),
			remoteContent: bytes('abc'),
		}
		const result = resolveByLatestTimestamp(params)
		expect(result.status).toBe(LatestTimestampResolution.NoChange)
	})

	it('情况 1.3: 本地较新但内容相同，应无更改', () => {
		const params: LatestTimestampParams = {
			localMtime: 1001,
			remoteMtime: 1000,
			localContent: bytes('abc'),
			remoteContent: bytes('abc'),
		}
		const result = resolveByLatestTimestamp(params)
		expect(result.status).toBe(LatestTimestampResolution.NoChange)
	})

	it('情况 2.1: 远程较新且内容不同，应使用远程版本', () => {
		const params: LatestTimestampParams = {
			localMtime: 1000,
			remoteMtime: 1001,
			localContent: bytes('abc'),
			remoteContent: bytes('abcd'),
		}
		const result = resolveByLatestTimestamp(params)
		expect(result.status).toBe(LatestTimestampResolution.UseRemote)
		if (result.status === LatestTimestampResolution.UseRemote) {
			expect(result.content).toEqual(bytes('abcd'))
		}
	})

	it('情况 2.2: 远程较新，二进制内容不同，应使用远程版本', () => {
		const params: LatestTimestampParams = {
			localMtime: 1000,
			remoteMtime: 1001,
			localContent: bytes('binarydata1'),
			remoteContent: bytes('binarydata2'),
		}
		const result = resolveByLatestTimestamp(params)
		expect(result.status).toBe(LatestTimestampResolution.UseRemote)
		if (result.status === LatestTimestampResolution.UseRemote) {
			expect(result.content).toEqual(bytes('binarydata2'))
		}
	})

	it('情况 3.1: 本地较新且内容不同，应使用本地版本', () => {
		const params: LatestTimestampParams = {
			localMtime: 1001,
			remoteMtime: 1000,
			localContent: bytes('xyz'),
			remoteContent: bytes('xy'),
		}
		const result = resolveByLatestTimestamp(params)
		expect(result.status).toBe(LatestTimestampResolution.UseLocal)
		if (result.status === LatestTimestampResolution.UseLocal) {
			expect(result.content).toEqual(bytes('xyz'))
		}
	})

	it('情况 3.2: 本地较新，二进制内容不同，应使用本地版本', () => {
		const params: LatestTimestampParams = {
			localMtime: 1001,
			remoteMtime: 1000,
			localContent: bytes('localbinary'),
			remoteContent: bytes('remotebinary'),
		}
		const result = resolveByLatestTimestamp(params)
		expect(result.status).toBe(LatestTimestampResolution.UseLocal)
		if (result.status === LatestTimestampResolution.UseLocal) {
			expect(result.content).toEqual(bytes('localbinary'))
		}
	})
})

describe('resolveAutoMerge JSON', () => {
	it('合并中英文嵌套修改并识别本地删除', () => {
		const result = resolveAutoMerge({
			filePath: 'settings/example.json',
			baseContentText: JSON.stringify({
				label: 'Original',
				editor: { fontSize: 14, lineHeight: 1.5 },
				obsolete: true,
				items: ['甲', '乙'],
			}),
			localContentText: JSON.stringify({
				label: '本地版本',
				editor: { fontSize: 16, lineHeight: 1.5 },
				items: ['甲'],
			}),
			remoteContentText: JSON.stringify({
				label: 'Remote version',
				editor: { fontSize: 14, lineHeight: 1.8 },
				obsolete: true,
				items: ['甲', '乙'],
				remoteOnly: '保留',
			}),
		})

		expect(result.success).toBe(true)
		expect(JSON.parse(result.mergedText!)).toEqual({
			label: '本地版本',
			editor: { fontSize: 16, lineHeight: 1.8 },
			items: ['甲'],
			remoteOnly: '保留',
		})
	})

	it('远程删除未被本地修改的键', () => {
		const result = resolveAutoMerge({
			filePath: 'settings/example.json',
			baseContentText: '{"enabled":true,"mode":"standard"}',
			localContentText: '{"enabled":true,"mode":"standard"}',
			remoteContentText: '{"mode":"standard"}',
		})

		expect(JSON.parse(result.mergedText!)).toEqual({ mode: 'standard' })
	})

	it('缺少 base 时以远程为底并递归覆盖本地值', () => {
		const result = resolveAutoMerge({
			filePath: 'settings/example.json',
			hasBase: false,
			baseContentText: '',
			localContentText: JSON.stringify({
				localOnly: '本地',
				options: { shared: '本地值' },
			}),
			remoteContentText: JSON.stringify({
				remoteOnly: 'Remote',
				options: { shared: 'remote value', retained: true },
			}),
		})

		expect(JSON.parse(result.mergedText!)).toEqual({
			localOnly: '本地',
			remoteOnly: 'Remote',
			options: { shared: '本地值', retained: true },
		})
	})

	it('双方均非合法 JSON 时返回合并失败而非降级文本合并或静默覆盖', () => {
		const result = resolveAutoMerge({
			filePath: 'settings/示例-🌱.json',
			baseContentText: 'entry = base',
			localContentText: 'local entry = base 🌿',
			remoteContentText: 'entry = base remote 📘',
		})

		expect(result.success).toBe(false)
		expect(result.conflictReason).toBe('invalid-syntax')
		expect(result.mergedText).toBeUndefined()
	})

	it('保留本地 JSON 的缩进与末尾换行', () => {
		const result = resolveAutoMerge({
			filePath: 'settings/example.json',
			baseContentText: '{\n  "本地": 1,\n  "remote": 1\n}\n',
			localContentText: '{\n  "本地": 2,\n  "remote": 1\n}\n',
			remoteContentText: '{\n  "本地": 1,\n  "remote": 2\n}\n',
		})

		expect(result.mergedText).toBe('{\n  "本地": 2,\n  "remote": 2\n}\n')
	})
})
