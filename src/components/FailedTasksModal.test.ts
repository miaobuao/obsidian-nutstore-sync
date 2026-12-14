// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushUntil } from '@test/harness/async-scheduler'
import { obsidianRuntime } from '@test/obsidian-runtime'
import i18n from '~/i18n'
import type { SyncTaskRecord } from '~/services/progress.service'
import {
	appendExcludePathRules,
	type FilterPathTarget,
	type GlobFilterRule,
} from '~/utils/glob-match'
import FailedTasksModal from './FailedTasksModal'
import type { SyncFilterRuleController } from './sync-filter-ignore'

const modals: FailedTasksModal[] = []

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
	return {
		controller,
		getRules: () => rules,
		ignoreCalls,
	}
}

function openModal(
	tasks: readonly SyncTaskRecord[],
	controller: SyncFilterRuleController,
) {
	const modal = new FailedTasksModal({} as never, tasks, controller)
	modals.push(modal)
	modal.open()
	const headers = Array.from(modal.contentEl.querySelectorAll('thead th'))
	const rows = Array.from(modal.contentEl.querySelectorAll('tbody tr'))
	const buttonAt = (index: number) =>
		rows[index].querySelector<HTMLButtonElement>('td:last-child button')!
	return { modal, headers, rows, buttonAt }
}

afterEach(async () => {
	modals.splice(0).forEach((modal) => modal.close())
	obsidianRuntime.reset()
	await i18n.changeLanguage('en')
})

describe('FailedTasksModal', () => {
	it.each(['zh', 'en'])(
		'renders an ignore action per row, escapes exact paths, and updates state in %s',
		async (language) => {
			await i18n.changeLanguage(language)
			const { controller, getRules, ignoreCalls } = createController()
			const tasks: SyncTaskRecord[] = [
				{
					kind: 'filenameError',
					localPath: '章节 🌱/问题?*[1].md',
					success: false,
					error: 'Unsupported character',
				},
			]
			const { modal, headers, rows, buttonAt } = openModal(tasks, controller)

			expect(modal.modalEl.classList.contains('failed-tasks-modal')).toBe(true)
			expect(modal.modalEl.classList.contains('mod-lg')).toBe(true)
			expect(headers.at(-1)?.textContent).toBe(i18n.t('failedTasks.action'))
			expect(rows).toHaveLength(1)
			const button = buttonAt(0)
			expect(button.type).toBe('button')
			expect(button.classList.contains('ns-sync-ignore-btn')).toBe(true)
			expect(button.hasAttribute('data-ignored')).toBe(false)
			expect(button.textContent).toBe(i18n.t('failedTasks.ignore'))
			expect(button.disabled).toBe(false)

			button.click()
			await flushUntil(() => expect(button.disabled).toBe(true))

			expect(ignoreCalls).toEqual([[{ path: '章节 🌱/问题?*[1].md' }]])
			expect(getRules()).toEqual([
				{
					expr: '/章节 🌱/问题\\?\\*\\[1].md',
					options: { caseSensitive: false },
					type: 'exclude',
				},
			])
			expect(button.getAttribute('data-ignored')).toBe('true')
			expect(button.textContent).toBe(i18n.t('failedTasks.ignored'))
			expect(obsidianRuntime.notices.at(-1)?.message).toBe(
				i18n.t('failedTasks.ignoredNotice', { path: '章节 🌱/问题?*[1].md' }),
			)

			modal.close()
			expect(modal.modalEl.classList.contains('failed-tasks-modal')).toBe(false)
			expect(modal.modalEl.classList.contains('mod-lg')).toBe(false)
		},
	)

	it('marks child task rows as ignored when their parent directory is ignored', async () => {
		const { controller, getRules, ignoreCalls } = createController()
		const tasks: SyncTaskRecord[] = [
			{
				kind: 'createRemoteDir',
				localPath: '目录 📘',
				success: false,
				error: 'Permission denied',
			},
			{
				kind: 'upload',
				localPath: '目录 📘/子文档 🌿.md',
				success: false,
				error: 'Parent missing',
			},
		]
		const { buttonAt } = openModal(tasks, controller)

		buttonAt(0).click()
		await flushUntil(() => expect(buttonAt(0).disabled).toBe(true))

		expect(ignoreCalls).toEqual([[{ path: '目录 📘', isDir: true }]])
		expect(getRules().map((r) => r.expr)).toEqual(['/目录 📘'])
		expect(buttonAt(1).disabled).toBe(true)
		expect(buttonAt(1).textContent).toBe(i18n.t('failedTasks.ignored'))
	})

	it('ignores both source and destination paths for failed moveRemote tasks', async () => {
		const { controller, getRules, ignoreCalls } = createController()
		const tasks: SyncTaskRecord[] = [
			{
				kind: 'moveRemote',
				fromLocalPath: '旧目录 🌱/文档.md',
				localPath: '新目录 📘/文档.md',
				success: false,
				error: 'Conflict',
			},
		]
		const { buttonAt } = openModal(tasks, controller)

		buttonAt(0).click()
		await flushUntil(() => expect(buttonAt(0).disabled).toBe(true))

		expect(ignoreCalls).toEqual([
			[
				{ path: '旧目录 🌱/文档.md', isDir: false },
				{ path: '新目录 📘/文档.md', isDir: false },
			],
		])
		expect(getRules().map((r) => r.expr)).toEqual([
			'/旧目录 🌱/文档.md',
			'/新目录 📘/文档.md',
		])
		expect(obsidianRuntime.notices.at(-1)?.message).toBe(
			i18n.t('failedTasks.ignoredNotice', {
				path: '旧目录 🌱/文档.md → 新目录 📘/文档.md',
			}),
		)
	})

	it('reflects initial rule state including disabled rules, overrides, and empty paths', () => {
		const opts = { caseSensitive: false }
		const { controller } = createController([
			{ expr: '/已排除 🌿.md', options: opts, type: 'exclude' },
			{ expr: '/禁用规则.md', options: opts, type: 'exclude', disabled: true },
			{ expr: '*.tmp', options: opts, type: 'exclude' },
			{ expr: '/例外.tmp', options: opts, type: 'include' },
		])
		const tasks: SyncTaskRecord[] = [
			{ kind: 'upload', localPath: '已排除 🌿.md', success: false, error: 'e' },
			{ kind: 'upload', localPath: '禁用规则.md', success: false, error: 'e' },
			{ kind: 'upload', localPath: '例外.tmp', success: false, error: 'e' },
			{ kind: 'upload', localPath: '.', success: false, error: 'e' },
		]
		const { buttonAt } = openModal(tasks, controller)

		expect(buttonAt(0).disabled).toBe(true)
		expect(buttonAt(0).textContent).toBe(i18n.t('failedTasks.ignored'))

		expect(buttonAt(1).disabled).toBe(false)
		expect(buttonAt(1).textContent).toBe(i18n.t('failedTasks.ignore'))

		expect(buttonAt(2).disabled).toBe(false)
		expect(buttonAt(2).textContent).toBe(i18n.t('failedTasks.ignore'))

		expect(buttonAt(3).disabled).toBe(true)
		expect(buttonAt(3).textContent).toBe(i18n.t('failedTasks.ignore'))
		buttonAt(3).click()
		expect(controller.ignoreTargets).not.toHaveBeenCalled()
	})

	it('re-enables the button and reports failure when saving rules rejects', async () => {
		const controller: SyncFilterRuleController = {
			getRules: () => [],
			ignoreTargets: vi.fn(async () => {
				throw new Error('save failed')
			}),
		}
		const tasks: SyncTaskRecord[] = [
			{
				kind: 'download',
				localPath: '笔记 📚/内容.md',
				success: false,
				error: 'e',
			},
		]
		const { buttonAt } = openModal(tasks, controller)

		buttonAt(0).click()
		await flushUntil(() =>
			expect(obsidianRuntime.notices.at(-1)?.message).toBe(
				i18n.t('failedTasks.ignoreFailed'),
			),
		)
		expect(buttonAt(0).disabled).toBe(false)
		expect(buttonAt(0).textContent).toBe(i18n.t('failedTasks.ignore'))
	})

	it('handles closing the modal while ignoreTargets is still in flight', async () => {
		let resolveIgnore!: (added: GlobFilterRule[]) => void
		const controller: SyncFilterRuleController = {
			getRules: () => [],
			ignoreTargets: vi.fn(
				() =>
					new Promise<GlobFilterRule[]>((resolve) => {
						resolveIgnore = resolve
					}),
			),
		}
		const { modal, buttonAt } = openModal(
			[{ kind: 'upload', localPath: '笔记 🌿.md', success: false, error: 'e' }],
			controller,
		)

		buttonAt(0).click()
		modal.close()
		resolveIgnore([
			{
				expr: '/笔记 🌿.md',
				options: { caseSensitive: false },
				type: 'exclude',
			},
		])
		await flushUntil(() =>
			expect(obsidianRuntime.notices.at(-1)?.message).toBe(
				i18n.t('failedTasks.ignoredNotice', { path: '笔记 🌿.md' }),
			),
		)
	})
})
