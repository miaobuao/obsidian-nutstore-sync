// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushUntil } from '@test/harness/async-scheduler'
import { obsidianRuntime } from '@test/obsidian-runtime'
import i18n from '~/i18n'
import type { ScanIssue } from '~/sync/scope'
import {
	appendExcludePathRules,
	type FilterPathTarget,
	type GlobFilterRule,
} from '~/utils/glob-match'
import ScanIssuesModal, { describeScanCause } from './ScanIssuesModal'
import type { ScanIssueRow } from './solid-js'
import type { SyncFilterRuleController } from './sync-filter-ignore'

const { lists } = vi.hoisted(() => ({
	lists: [] as {
		items: ScanIssueRow[]
		onIgnore?: (row: ScanIssueRow) => void
		destroyed: boolean
	}[],
}))

vi.mock('./solid-js', () => ({
	mountScanIssueList: (
		_el: Element,
		props: { items: ScanIssueRow[]; onIgnore?: (row: ScanIssueRow) => void },
	) => {
		const list = {
			items: props.items,
			onIgnore: props.onIgnore,
			destroyed: false,
		}
		lists.push(list)
		return {
			update: (next: typeof props) => {
				list.items = next.items
				list.onIgnore = next.onIgnore
			},
			destroy: () => {
				list.destroyed = true
			},
		}
	},
}))

const issues: ScanIssue[] = [
	{
		path: 'Notes 笔记🌱/Section & <draft>',
		operation: 'list',
		cause: new Error('Unavailable 暂不可用🌿'),
	},
	{ path: 'Archive/資料.md', operation: 'stat', cause: 'plain failure 失败' },
]

function createController(initialRules: GlobFilterRule[] = []) {
	let rules = [...initialRules]
	const ignoreCalls: Array<readonly FilterPathTarget[]> = []
	const controller: SyncFilterRuleController = {
		getRules: () => rules,
		ignoreTargets: vi.fn(async (targets: readonly FilterPathTarget[]) => {
			ignoreCalls.push(targets)
			const next = appendExcludePathRules(rules, targets)
			rules = next.rules
			return next.added
		}),
	}
	return { controller, getRules: () => rules, ignoreCalls }
}

const current = () => lists.at(-1)!
const rows = () =>
	current().items.map((item) => [item.path, item.step, item.cause])
const modals: ScanIssuesModal[] = []

function openModal(
	modalIssues: readonly ScanIssue[],
	controller: SyncFilterRuleController = createController().controller,
) {
	const modal = new ScanIssuesModal({} as never, modalIssues, controller)
	modals.push(modal)
	modal.open()
	return modal
}

afterEach(async () => {
	modals.splice(0).forEach((modal) => modal.close())
	obsidianRuntime.reset()
	lists.length = 0
	await i18n.changeLanguage('en')
})

describe('ScanIssuesModal', () => {
	it.each(['en', 'zh'])(
		'hands every path, step and cause to the list in %s',
		async (language) => {
			await i18n.changeLanguage(language)
			const modal = openModal(issues)
			expect(modal.modalEl.classList.contains('mod-lg')).toBe(true)
			expect(modal.titleEl.textContent).toBe(i18n.t('scanIssues.title'))
			// Rows are ordered by path so the list is predictable.
			expect(rows()).toEqual([
				[
					'Archive/資料.md',
					i18n.t('scanIssues.operations.stat'),
					'plain failure 失败',
				],
				[
					'Notes 笔记🌱/Section & <draft>',
					i18n.t('scanIssues.operations.list'),
					'Unavailable 暂不可用🌿',
				],
			])
			expect(
				current().items.every((item) => item.canIgnore && !item.ignored),
			).toBe(true)
			expect(modal.contentEl.textContent).toContain(
				i18n.t('scanIssues.instruction', { count: 2 }),
			)
			modal.close()
			expect(current().destroyed).toBe(true)
			expect(modal.modalEl.classList.contains('mod-lg')).toBe(false)
		},
	)

	it('refreshes the open list and count when a later sync ends', () => {
		const modal = openModal(issues)
		modal.update([issues[1]])
		expect(rows()).toHaveLength(1)
		expect(lists).toHaveLength(1)
		expect(modal.contentEl.textContent).toContain(
			i18n.t('scanIssues.instruction', { count: 1 }),
		)
	})

	it('ignores unreadable directories and files, flips child issues, and skips vault root', async () => {
		const { controller, getRules, ignoreCalls } = createController()
		openModal(
			[
				{ path: '', operation: 'list', cause: new Error('root') },
				{ path: '目录 📘', operation: 'list', cause: new Error('denied') },
				{
					path: '目录 📘/子笔记?*[1].md',
					operation: 'stat',
					cause: new Error('unreadable'),
				},
				{
					path: '单独 文件 🌿.md',
					operation: 'stat',
					cause: new Error('unreadable'),
				},
			],
			controller,
		)

		expect(current().items[0]).toMatchObject({ path: '', canIgnore: false })
		expect(current().items[1]).toMatchObject({
			path: '单独 文件 🌿.md',
			canIgnore: true,
		})
		expect(current().items[2]).toMatchObject({
			path: '目录 📘',
			canIgnore: true,
		})
		expect(current().items[3]).toMatchObject({
			path: '目录 📘/子笔记?*[1].md',
			canIgnore: true,
		})

		current().onIgnore?.(current().items[2])
		await flushUntil(() => expect(current().items[2].ignored).toBe(true))
		expect(ignoreCalls).toEqual([[{ path: '目录 📘', isDir: true }]])
		expect(current().items[3].ignored).toBe(true)
		expect(current().items[1].ignored).toBe(false)
		expect(obsidianRuntime.notices.at(-1)?.message).toBe(
			i18n.t('failedTasks.ignoredNotice', { path: '目录 📘' }),
		)

		current().onIgnore?.(current().items[1])
		await flushUntil(() => expect(current().items[1].ignored).toBe(true))
		expect(ignoreCalls[1]).toEqual([{ path: '单独 文件 🌿.md' }])
		expect(getRules().map((r) => r.expr)).toEqual([
			'/目录 📘',
			'/单独 文件 🌿.md',
		])
	})

	it('tracks pending state, recovers on error, and handles closing mid-save', async () => {
		let rejectSave!: (err: Error) => void
		const controller: SyncFilterRuleController = {
			getRules: () => [],
			ignoreTargets: vi.fn(
				() =>
					new Promise<GlobFilterRule[]>((_, reject) => {
						rejectSave = reject
					}),
			),
		}
		const modal = openModal([issues[1]], controller)

		current().onIgnore?.(current().items[0])
		expect(current().items[0].pending).toBe(true)

		rejectSave(new Error('save failed'))
		await flushUntil(() => expect(current().items[0].pending).toBe(false))
		expect(current().items[0].ignored).toBe(false)
		expect(obsidianRuntime.notices.at(-1)?.message).toBe(
			i18n.t('failedTasks.ignoreFailed'),
		)

		let resolveSave!: (added: GlobFilterRule[]) => void
		vi.mocked(controller.ignoreTargets).mockImplementationOnce(
			() =>
				new Promise<GlobFilterRule[]>((resolve) => {
					resolveSave = resolve
				}),
		)
		current().onIgnore?.(current().items[0])
		modal.close()
		resolveSave([
			{
				expr: '/Archive/資料.md',
				options: { caseSensitive: false },
				type: 'exclude',
			},
		])
		await flushUntil(() =>
			expect(obsidianRuntime.notices.at(-1)?.message).toBe(
				i18n.t('failedTasks.ignoredNotice', { path: 'Archive/資料.md' }),
			),
		)
	})

	describe('with many issues', () => {
		const count = 200
		const many: ScanIssue[] = Array.from({ length: count }, (_, index) => ({
			path: `目录 Folder ${String(index).padStart(5, '0')}🌱/子目录`,
			operation: 'list',
			cause: new Error('Unavailable 暂不可用🌿'),
		}))

		it('passes all of them sorted to the windowed list', () => {
			openModal([...many].reverse())
			expect(current().items).toHaveLength(count)
			expect(current().items[0].path).toBe('目录 Folder 00000🌱/子目录')
			expect(current().items.at(-1)!.path).toBe(
				`目录 Folder ${String(count - 1).padStart(5, '0')}🌱/子目录`,
			)
		})

		it('copies every path', async () => {
			const writeText = vi.fn(async () => {})
			Object.defineProperty(navigator, 'clipboard', {
				value: { writeText },
				configurable: true,
			})
			const modal = openModal(many)
			modal.contentEl
				.querySelector<HTMLButtonElement>('.scan-issues-actions button')!
				.click()
			await flushUntil(() => expect(writeText).toHaveBeenCalledOnce())
			const text = (writeText.mock.calls[0] as unknown as [string])[0]
			expect(text.split('\n')).toHaveLength(count)
			expect(text.split('\n')[count - 1]).toBe(
				`目录 Folder ${String(count - 1).padStart(5, '0')}🌱/子目录\t${i18n.t('scanIssues.operations.list')}\tUnavailable 暂不可用🌿`,
			)
			expect(obsidianRuntime.notices.at(-1)?.message).toBe(
				i18n.t('scanIssues.copied', { count }),
			)
		})

		it('reports a clipboard failure instead of throwing', async () => {
			Object.defineProperty(navigator, 'clipboard', {
				value: {
					writeText: vi.fn(async () => Promise.reject(new Error('denied'))),
				},
				configurable: true,
			})
			const modal = openModal(issues)
			modal.contentEl
				.querySelector<HTMLButtonElement>('.scan-issues-actions button')!
				.click()
			await flushUntil(() =>
				expect(obsidianRuntime.notices.at(-1)?.message).toBe(
					i18n.t('scanIssues.copyFailed'),
				),
			)
		})
	})
})

describe('describeScanCause', () => {
	it.each([
		[
			"EACCES: permission denied, scandir '/base 库/Notes 笔记🌱/Section'",
			'Notes 笔记🌱/Section',
			'EACCES: permission denied, scandir',
		],
		['Unavailable 暂不可用🌿', 'Notes', 'Unavailable 暂不可用🌿'],
		[
			'Listed entry has no metadata: Notes/資料.md',
			'Notes/資料.md',
			'Listed entry has no metadata',
		],
		['Notes/資料.md', 'Notes/資料.md', 'Notes/資料.md'],
	])(
		'drops the path already shown in the row: %s',
		(message, path, expected) => {
			expect(
				describeScanCause({
					path,
					operation: 'list',
					cause: new Error(message),
				}),
			).toBe(expected)
		},
	)
})
