// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { obsidianRuntime } from '@test/obsidian-runtime'
import { Platform } from 'obsidian'
import type NutstorePlugin from '~/index'
import i18n from '~/i18n'
import {
	emitSyncUpdateMtimeProgress,
	type SyncPreparationProgress,
} from '~/events'
import type {
	SyncRunSnapshot,
	SyncTaskRecord,
} from '~/services/progress.service'
import { SkipReason } from '~/sync/tasks/skipped.task'
import {
	appendExcludePathRules,
	type FilterPathTarget,
	type GlobFilterRule,
} from '~/utils/glob-match'
import { flushUntil } from '@test/harness/async-scheduler'
import SyncProgressModal from './SyncProgressModal'

const notice = vi.fn()

beforeEach(() => {
	obsidianRuntime.onNotice = ({ message, timeout }) => {
		notice(message, timeout)
	}
})

const path = '/notes/示例🌿/chapter & <draft>'
const scanning = (processed = 2, queued = 3): SyncPreparationProgress => ({
	phase: 'traversingRemote',
	traversal: {
		phase: 'scanning',
		currentPath: path,
		processedDirectories: processed,
		queuedDirectories: queued,
		discoveredItems: 8,
		processedChanges: 0,
	},
})
const modals: SyncProgressModal[] = []
afterEach(async () => {
	notice.mockClear()
	obsidianRuntime.reset()
	modals.splice(0).forEach((modal) => modal.onClose())
	Platform.isMobile = false
	await i18n.changeLanguage('en')
})

const runOf = (patch: Partial<SyncRunSnapshot> = {}): SyncRunSnapshot => ({
	status: 'syncing',
	startedAt: 0,
	preparation: null,
	total: 0,
	completed: [],
	current: null,
	currentInFlight: false,
	failedCount: 0,
	scanIssues: [],
	...patch,
})

function mount(preparation: SyncPreparationProgress = scanning()) {
	const progress: { modalRun: SyncRunSnapshot } = {
		modalRun: runOf({ status: 'preparing', preparation }),
	}
	/** The service replaces the snapshot on every change; do the same here. */
	const set = (patch: Partial<SyncRunSnapshot>) => {
		progress.modalRun = { ...progress.modalRun, ...patch }
	}
	const settings = {
		skipLargeFiles: { maxSize: '' },
		filterRules: { rules: [] as GlobFilterRule[] },
	}
	const addExcludedFilterPaths = vi.fn(
		async (targets: readonly FilterPathTarget[]) => {
			const next = appendExcludePathRules(settings.filterRules.rules, targets)
			settings.filterRules.rules = next.rules
			return next.added
		},
	)
	const showScanIssues = vi.fn()
	const modal = new SyncProgressModal({
		app: {},
		settings,
		settingsService: { addExcludedFilterPaths },
		sync: {
			progress: Object.assign(progress, {
				showScanIssues,
				isShowingRetainedRun: () => false,
			}),
		},
	} as unknown as NutstorePlugin)
	modals.push(modal)
	modal.onOpen()
	const find = (cls: string) =>
		modal.modalEl.querySelector<HTMLElement>(`.nutstore-sync-progress__${cls}`)!
	return {
		modal,
		progress,
		set,
		settings,
		addExcludedFilterPaths,
		showScanIssues,
		find,
		bar: find('primary').querySelector<HTMLElement>(
			'.nutstore-sync-progress__bar',
		)!,
		track: find('primary').querySelector<HTMLElement>('[role="progressbar"]')!,
	}
}

describe('sync progress modal', () => {
	it.each(['zh', 'en'])(
		'shows mobile upload advice only for a sync with large uploads in %s',
		async (language) => {
			await i18n.changeLanguage(language)
			const { modal, set, find, settings } = mount()
			const hint = find('large-upload-hint')
			expect(hint.style.display).toBe('none')
			set({ status: 'syncing', preparation: null, hasLargeUploads: true })
			modal.update()
			expect(hint.style.display).toBe('none')
			vi.mocked(Platform).isMobile = true
			modal.update()
			expect(hint.style.display).toBe('')
			expect(hint.textContent).toContain(i18n.t('settings.skipLargeFiles.name'))
			expect(hint.textContent).toContain('20 MB')
			expect(hint.textContent).toContain('40 MB')
			for (const maxSize of ['30 MB', '100 MB']) {
				settings.skipLargeFiles.maxSize = maxSize
				modal.update()
				expect(hint.style.display).toBe('none')
			}
			settings.skipLargeFiles.maxSize = '  '
			modal.update()
			expect(hint.style.display).toBe('')
			set({ current: null })
			modal.update()
			expect(hint.style.display).toBe('')
			set({ hasLargeUploads: false })
			modal.update()
			expect(hint.style.display).toBe('none')
		},
	)

	it.each([
		{
			language: 'zh',
			label: '扫描进度',
			stats: ['已扫描目录', '待扫描目录', '已发现项目'],
		},
		{
			language: 'en',
			label: 'Scan progress',
			stats: ['Directories scanned', 'Directories queued', 'Items found'],
		},
	])(
		'shows real scan work and preserves a multilingual path in $language',
		async ({ language, label, stats }) => {
			await i18n.changeLanguage(language)
			const { find, bar, track } = mount()
			expect(find('label').textContent).toBe(label)
			expect(find('bar-label').textContent).toBe('2 / 5')
			expect(bar.style.width).toBe('40%')
			expect(track.hasAttribute('aria-valuenow')).toBe(false)
			expect(find('current-file').textContent).toBe(path)
			expect(find('current-file').title).toBe(path)
			expect(find('current-file').childElementCount).toBe(0)
			expect(
				Array.from(
					find('stats').querySelectorAll('.nutstore-sync-progress__stat-label'),
				).map((el) => el.textContent),
			).toEqual(stats)
			expect(
				Array.from(
					find('stats').querySelectorAll('.nutstore-sync-progress__stat-count'),
				).map((el) => el.textContent),
			).toEqual(['2', '3', '8'])
		},
	)

	it('recalculates known work when scanning discovers more directories without restarting the icon', () => {
		const { modal, set, find, bar } = mount(scanning(2, 2))
		const icon = modal.titleEl.querySelector('svg')
		expect(bar.style.width).toBe('50%')
		set({ preparation: scanning(3, 9) })
		modal.update()
		expect(bar.style.width).toBe('25%')
		expect(find('bar-label').textContent).toBe('3 / 12')
		expect(modal.titleEl.querySelector('svg')).toBe(icon)
	})

	it('keeps unknown preparation work visible without inventing a total', () => {
		const { bar, find, track } = mount({ phase: 'checkingRemote' })
		expect(bar.style.width).toBe('40%')
		expect(bar.classList.contains('nutstore-sync-progress-indeterminate')).toBe(
			true,
		)
		expect(find('stats').style.display).toBe('none')
		expect(track.hasAttribute('aria-valuenow')).toBe(false)
	})

	it('retains scan counts while waiting for a retry and restores scanning afterward', () => {
		const { modal, set, bar, find } = mount()
		set({
			preparation: {
				...scanning(),
				traversal: { ...scanning().traversal!, phase: 'retrying' },
			},
		})
		modal.update()
		expect(modal.modalEl.dataset.preparationPhase).toBe('retrying')
		expect(find('bar-label').textContent).toBe('2 / 5')
		expect(bar.style.width).toBe('40%')
		set({ preparation: scanning(3, 2) })
		modal.update()
		expect(modal.modalEl.dataset.preparationPhase).toBe('scanning')
		expect(bar.style.width).toBe('60%')
	})

	it('uses an activity bar for incremental changes whose total is unknown', () => {
		const preparation = scanning()
		Object.assign(preparation.traversal!, {
			phase: 'incremental',
			processedChanges: 4,
		})
		const { find, bar } = mount(preparation)
		expect(find('summary').textContent).toBe('Processed 4 remote changes')
		expect(find('stats').style.display).toBe('none')
		expect(bar.classList.contains('nutstore-sync-progress-indeterminate')).toBe(
			true,
		)
	})

	it('switches from scanning to task progress and shows an empty successful sync as complete', () => {
		const { modal, set, find, track, bar } = mount()
		set({ status: 'syncing', preparation: null })
		modal.update()
		expect(find('label').textContent).toBe('Sync progress')
		expect(find('stats').style.display).toBe('none')
		expect(find('hint').style.display).toBe('none')
		expect(track.getAttribute('aria-valuenow')).toBe('0')
		expect(bar.classList.contains('nutstore-sync-progress-indeterminate')).toBe(
			false,
		)
		set({ status: 'complete' })
		modal.update()
		expect(modal.modalEl.dataset.state).toBe('complete')
		expect(bar.style.width).toBe('100%')
		expect(find('files').style.display).toBe('none')
	})

	it.each(['zh', 'en'])(
		'shows unavailable Unicode paths as a warning and clears them on the next run in %s',
		async (language) => {
			await i18n.changeLanguage(language)
			const { modal, set, find, showScanIssues } = mount()
			const scanIssues = [
				{
					path: 'Notes 笔记🌱/Section & <draft>📘',
					operation: 'list' as const,
					cause: new Error('Unavailable 暂不可用🌿'),
				},
			]
			set({ status: 'partialScan', preparation: null, scanIssues })
			modal.update()
			expect(modal.modalEl.dataset.state).toBe('partialScan')
			expect(modal.titleEl.textContent).toBe(i18n.t('sync.partialScanTitle'))
			expect(modal.titleEl.textContent).not.toContain('1')
			expect(modal.contentEl.textContent).toContain(
				i18n.t('scanIssues.summary', { count: 1 }),
			)
			expect(modal.titleEl.querySelector('draft')).toBeNull()
			const view = find('scan-issues').querySelector('button')!
			expect(view.textContent).toBe(i18n.t('scanIssues.view'))
			view.click()
			expect(showScanIssues).toHaveBeenCalledOnce()
			expect(find('scan-issues').style.display).not.toBe('none')
			expect(
				find('footer').querySelector('button')?.classList.contains('hidden'),
			).toBe(true)
			set({ status: 'preparing', scanIssues: [], preparation: scanning() })
			modal.update()
			expect(modal.modalEl.dataset.state).toBe('preparing')
			expect(find('scan-issues').style.display).toBe('none')
			expect(modal.titleEl.textContent).not.toContain('Section & <draft>📘')
		},
	)

	it.each(['zh', 'en'])(
		'lists each finished task with its failure reason and no task in flight in %s',
		async (language) => {
			await i18n.changeLanguage(language)
			const { modal, set, find } = mount()
			const ref = (localPath: string) => ({
				kind: 'upload' as const,
				localPath,
			})
			set({
				status: 'failedTasks',
				preparation: null,
				total: 2,
				failedCount: 1,
				completed: [
					{ ...ref('笔记🌱/<a> & b.md'), success: true },
					{
						...ref('Notes/章节 📘.md'),
						success: false,
						error: '无法连接 <offline>',
					},
				],
				current: ref('Notes/章节 📘.md'),
				currentInFlight: false,
			})
			modal.update()
			const rows = Array.from(
				find('files-list').querySelectorAll<HTMLElement>(':scope > div'),
			)
			expect(rows).toHaveLength(2)
			expect(rows[0].textContent).toContain('Notes/章节 📘.md')
			expect(rows[0].textContent).toContain('无法连接 <offline>')
			expect(rows[0].querySelector('offline')).toBeNull()
			expect(rows[1].textContent).toContain('笔记🌱/<a> & b.md')
			expect(rows[1].textContent).not.toContain('无法连接')
			expect(find('current-file').textContent).toBe('')
			expect(modal.titleEl.textContent).toBe(
				i18n.t('sync.completeWithFailed', { failedCount: 1 }),
			)
		},
	)

	it('adds only new rows per update and starts over for the next run', () => {
		const { modal, set, find } = mount()
		const ref = (localPath: string) => ({ kind: 'upload' as const, localPath })
		const rows = () =>
			Array.from(
				find('files-list').querySelectorAll<HTMLElement>(':scope > div'),
			)
		// The service appends to one array for the whole run.
		const completed: SyncTaskRecord[] = []
		set({ status: 'syncing', preparation: null, total: 3, completed })
		completed.push({ ...ref('笔记🌱/a.md'), success: true })
		set({ current: ref('Notes/b 📘.md'), currentInFlight: true })
		modal.update()
		const [inFlight, first] = rows()
		expect(inFlight.textContent).toContain('Notes/b 📘.md')

		completed.push({ ...ref('Notes/b 📘.md'), success: true })
		set({ currentInFlight: false })
		modal.update()
		expect(rows()).toHaveLength(2)
		expect(rows()[1]).toBe(first)
		expect(inFlight.isConnected).toBe(false)

		set({ completed: [{ ...ref('Next 下一次🌿.md'), success: true }] })
		modal.update()
		expect(rows()).toHaveLength(1)
		expect(rows()[0].textContent).toContain('Next 下一次🌿.md')
	})

	it.each(['zh', 'en'])(
		'explains why a run failed and offers only closing in %s',
		async (language) => {
			await i18n.changeLanguage(language)
			const { modal, set, find } = mount()
			set({
				status: 'error',
				preparation: null,
				error: new Error('远端不可用 🌿 <503>'),
			})
			modal.update()
			expect(modal.modalEl.dataset.state).toBe('error')
			expect(modal.titleEl.textContent).toBe(i18n.t('sync.failedStatus'))
			expect(find('summary').textContent).toBe('远端不可用 🌿 <503>')
			expect(find('summary').style.display).not.toBe('none')
			expect(find('status').style.display).not.toBe('none')
			expect(
				find('footer').querySelector('button')?.classList.contains('hidden'),
			).toBe(true)
			set({ status: 'syncing', error: undefined })
			modal.update()
			expect(find('summary').style.display).toBe('none')
		},
	)

	it.each(['zh', 'en'])(
		'keeps cancellation pending until the request settles in %s',
		async (language) => {
			await i18n.changeLanguage(language)
			const { modal, set, find } = mount()
			set({ status: 'cancelling' })
			modal.update()
			expect(modal.modalEl.dataset.state).toBe('cancelling')
			expect(modal.titleEl.textContent).toBe(i18n.t('sync.syncingFiles'))
			expect(find('footer').querySelector('button')?.textContent).toBe(
				i18n.t('sync.cancelling'),
			)
			expect(find('summary').style.display).toBe('none')
			const stopButton = find('footer').querySelector('button')!
			expect(stopButton.disabled).toBe(false)
			expect(notice).not.toHaveBeenCalled()
			stopButton.click()
			stopButton.click()
			expect(notice).toHaveBeenCalledTimes(2)
			expect(notice).toHaveBeenNthCalledWith(
				1,
				i18n.t('sync.cancellingHint'),
				3000,
			)
			expect(notice).toHaveBeenNthCalledWith(
				2,
				i18n.t('sync.cancellingHint'),
				3000,
			)
			set({ status: 'cancelled', preparation: null })
			modal.update()
			expect(modal.modalEl.dataset.state).toBe('cancelled')
			expect(modal.titleEl.textContent).toBe(i18n.t('sync.cancelled'))
		},
	)

	it('renders cache progress beside its label and clears it for preparation', () => {
		const { modal, set, find } = mount()
		set({ status: 'syncing', preparation: null })
		modal.update()
		emitSyncUpdateMtimeProgress(4, 2)
		expect(
			find('cache').querySelector('.nutstore-sync-progress__meta')?.textContent,
		).toBe('Cache update progress50%')
		set({ status: 'preparing', preparation: scanning() })
		modal.update()
		expect(find('cache').style.display).toBe('none')
	})

	it.each(['zh', 'en'])(
		'renders moveRemote tasks with source → destination path in %s',
		async (language) => {
			await i18n.changeLanguage(language)
			const { modal, set, find } = mount()
			const ref = {
				kind: 'moveRemote' as const,
				fromLocalPath: '旧目录 🌱/文档.md',
				localPath: '新目录 📘/文档.md',
			}
			set({
				status: 'syncing',
				preparation: null,
				total: 1,
				current: ref,
				currentInFlight: true,
				completed: [],
			})
			modal.update()
			const expectedPath = '旧目录 🌱/文档.md → 新目录 📘/文档.md'
			expect(find('current-file').textContent).toContain(expectedPath)
			expect(find('current-file').title).toBe(expectedPath)
			const rowText = find('files-list').textContent ?? ''
			expect(rowText).toContain(i18n.t('sync.fileOp.moveRemote'))
			expect(rowText).toContain(expectedPath)
		},
	)

	it.each(['zh', 'en'])(
		'offers inline ignore only for failed and skipped rows and refreshes sibling rows in %s',
		async (language) => {
			await i18n.changeLanguage(language)
			const { modal, set, find, settings, addExcludedFilterPaths } = mount()
			set({
				status: 'failedTasks',
				preparation: null,
				total: 4,
				failedCount: 2,
				completed: [
					{
						kind: 'upload',
						localPath: '正常 🌿.md',
						success: true,
					},
					{
						kind: 'skip',
						skipReason: SkipReason.FileTooLarge,
						localPath: '附件 📦/大文件?*[1].bin',
						success: true,
					},
					{
						kind: 'createRemoteDir',
						localPath: '目录 📘',
						success: false,
						error: 'Permission denied',
					},
					{
						kind: 'upload',
						localPath: '目录 📘/子文档.md',
						success: false,
						error: 'Parent missing',
					},
				],
				current: { kind: 'download', localPath: '进行中.md' },
				currentInFlight: true,
			})
			modal.update()

			const rows = Array.from(
				find('files-list').querySelectorAll<HTMLElement>(':scope > div'),
			)
			// Newest row is prepended: [in-flight, child upload, dir failure, skipped, normal upload]
			expect(rows).toHaveLength(5)
			expect(rows[0].querySelector('button')).toBeNull()
			expect(rows[4].querySelector('button')).toBeNull()

			const skipRow = rows[3]
			expect(
				skipRow.querySelector('.nutstore-sync-progress__file-label')
					?.textContent,
			).toBe(i18n.t('sync.fileOp.skip'))
			expect(
				skipRow.querySelector('.nutstore-sync-progress__file-note')
					?.textContent,
			).toBe(i18n.t('sync.skipReason.file-too-large'))

			const skipButton = skipRow.querySelector<HTMLButtonElement>('button')!
			expect(skipButton.textContent).toBe(i18n.t('failedTasks.ignore'))
			skipButton.click()
			await flushUntil(() => expect(skipButton.disabled).toBe(true))

			expect(addExcludedFilterPaths).toHaveBeenCalledWith([
				{ path: '附件 📦/大文件?*[1].bin' },
			])
			expect(settings.filterRules.rules.map((r) => r.expr)).toEqual([
				'/附件 📦/大文件\\?\\*\\[1].bin',
			])
			expect(skipButton.getAttribute('data-ignored')).toBe('true')
			expect(skipButton.textContent).toBe(i18n.t('failedTasks.ignored'))

			// Ignoring the failed directory row also flips its failed child row.
			const dirButton = rows[2].querySelector<HTMLButtonElement>('button')!
			const childButton = rows[1].querySelector<HTMLButtonElement>('button')!
			dirButton.click()
			await flushUntil(() => expect(dirButton.disabled).toBe(true))
			expect(childButton.disabled).toBe(true)
			expect(childButton.getAttribute('data-ignored')).toBe('true')
			expect(childButton.textContent).toBe(i18n.t('failedTasks.ignored'))
		},
	)

	it('recovers ignore button when saving fails and syncs external rule additions', async () => {
		const { modal, set, find, settings, addExcludedFilterPaths } = mount()
		set({
			status: 'failedTasks',
			preparation: null,
			total: 2,
			failedCount: 1,
			completed: [
				{
					kind: 'skip',
					skipReason: SkipReason.FolderContainsIgnoredItems,
					localPath: '归档 🌱',
					success: true,
				},
				{
					kind: 'download',
					localPath: '笔记 📚/内容.md',
					success: false,
					error: 'Network error',
				},
			],
		})
		modal.update()

		const rows = Array.from(
			find('files-list').querySelectorAll<HTMLElement>(':scope > div'),
		)
		const downloadButton = rows[0].querySelector<HTMLButtonElement>('button')!
		const skipButton = rows[1].querySelector<HTMLButtonElement>('button')!

		addExcludedFilterPaths.mockRejectedValueOnce(new Error('disk error'))
		downloadButton.click()
		await flushUntil(() =>
			expect(notice).toHaveBeenLastCalledWith(
				i18n.t('failedTasks.ignoreFailed'),
				undefined,
			),
		)
		expect(downloadButton.disabled).toBe(false)
		expect(downloadButton.hasAttribute('data-ignored')).toBe(false)

		settings.filterRules.rules = [
			{
				expr: '/归档 🌱',
				options: { caseSensitive: false },
				type: 'exclude',
			},
		]
		modal.refreshIgnoreButtons()
		expect(skipButton.disabled).toBe(true)
		expect(skipButton.getAttribute('data-ignored')).toBe('true')
	})
})
