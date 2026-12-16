// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushMicrotasks } from '@test/harness/async-scheduler'
import { obsidianRuntime } from '@test/obsidian-runtime'
import i18n from '~/i18n'
import {
	buildConflictCopyDocument,
	buildMarkerConflictDocument,
} from '~/sync/core/conflict-document'
import {
	mountConflictResolver,
	type ConflictDetailState,
	type ConflictResolverController,
	type ConflictResolverProps,
} from './index'

let controller: ConflictResolverController | undefined

beforeEach(async () => {
	obsidianRuntime.reset()
	await i18n.changeLanguage('en')
})

afterEach(() => {
	controller?.destroy()
	controller = undefined
	document.body.replaceChildren()
	obsidianRuntime.reset()
})

function mountView(overrides: Partial<ConflictResolverProps> = {}) {
	const host = document.body.appendChild(document.createElement('div'))
	const doc = buildConflictCopyDocument(
		'序言 🌱\n旧内容 📘\n尾注',
		'序言 🌱\n新内容 🚀\n尾注',
	)
	const props: ConflictResolverProps = {
		items: [
			{
				id: 'copy:notes/示例 🌱.md',
				kind: 'copy',
				path: 'notes/示例 🌱.md',
				displayName: '示例 🌱.md',
				folderPath: 'notes',
				badgeKind: 'copies',
				copyCount: 1,
			},
		],
		selectedId: 'copy:notes/示例 🌱.md',
		detail: {
			kind: 'text',
			id: 'copy:notes/示例 🌱.md',
			path: 'notes/示例 🌱.md',
			source: 'copy',
			document: doc,
			currentMeta: { size: 42, mtime: 1_700_000_000_000 },
			copyMeta: { size: 44, mtime: 1_700_000_100_000 },
			copies: [
				{
					path: 'notes/示例 🌱-NSConflict-1234abcd.md',
					label: '1234abcd',
					mtime: 1_700_000_100_000,
					size: 44,
				},
			],
			selectedCopyPath: 'notes/示例 🌱-NSConflict-1234abcd.md',
		},
		scanning: false,
		busy: false,
		onSelectItem: vi.fn(),
		onSelectCopy: vi.fn(),
		onRefresh: vi.fn(),
		onSaveMerged: vi.fn(),
		onKeepCurrent: vi.fn(),
		onKeepCopy: vi.fn(),
		onRestoreOrphan: vi.fn(),
		onTrashCopy: vi.fn(),
		onOpenFile: vi.fn(),
		...overrides,
	}
	controller = mountConflictResolver(host, props)
	return { host, props }
}

function findButtonByText(root: HTMLElement, text: string): HTMLButtonElement {
	const btn = Array.from(root.querySelectorAll('button')).find((b) =>
		b.textContent?.includes(text),
	)
	if (!btn) {
		throw new Error(`Button containing "${text}" not found`)
	}
	return btn
}

describe('ConflictResolver UI', () => {
	it('starts undecided with Save disabled, then collapses hunk when card is clicked and saves payload', async () => {
		const onSaveMerged = vi.fn()
		const { host } = mountView({ onSaveMerged })
		await flushMicrotasks(6)

		const saveBtn = findButtonByText(host, 'Save')
		expect(saveBtn.disabled).toBe(true)

		// Click the right choice card (Conflict Copy with 🚀)
		const rightCard = host.querySelector<HTMLButtonElement>(
			'.ncr-choice-card--right',
		)!
		expect(rightCard.textContent).toContain('新内容 🚀')
		rightCard.click()
		await flushMicrotasks(4)

		// Undecided cards collapse into resolved block with Change trigger
		expect(host.querySelector('.ncr-choice-card')).toBeNull()
		expect(
			host.querySelector<HTMLTextAreaElement>(
				'.ncr-hunk-resolved .ncr-hunk-textarea',
			)?.value,
		).toBe('新内容 🚀')
		expect(saveBtn.disabled).toBe(false)

		saveBtn.click()
		expect(onSaveMerged).toHaveBeenCalledWith('序言 🌱\n新内容 🚀\n尾注')
	})

	it('supports direct inline editing with CJK + Emoji content without a Done confirmation step', async () => {
		const onSaveMerged = vi.fn()
		const { host } = mountView({ onSaveMerged })
		await flushMicrotasks(6)

		findButtonByText(host, 'Edit').click()
		await flushMicrotasks(4)

		const textarea =
			host.querySelector<HTMLTextAreaElement>('.ncr-hunk-textarea')!
		expect(textarea).not.toBeNull()
		textarea.value = '手动合并 🌿✨'
		textarea.dispatchEvent(new Event('input', { bubbles: true }))
		await flushMicrotasks(4)

		expect(textarea.value).toBe('手动合并 🌿✨')
		const saveBtn = findButtonByText(host, 'Save')
		expect(saveBtn.disabled).toBe(false)
		saveBtn.click()
		expect(onSaveMerged).toHaveBeenCalledWith('序言 🌱\n手动合并 🌿✨\n尾注')
	})

	it('supports marker conflict documents with collapsed base disclosure and Accept All shortcuts', async () => {
		const onSaveMerged = vi.fn()
		const markerDoc = buildMarkerConflictDocument(
			[
				'头部',
				'<<<<<<< local',
				'当前版本 A',
				'||||||| base',
				'原始基准 O',
				'=======',
				'传入版本 B',
				'>>>>>>> remote',
			].join('\n'),
		)

		const { host } = mountView({
			items: [
				{
					id: 'markers:notes/marker.md',
					kind: 'markers',
					path: 'notes/marker.md',
					displayName: 'marker.md',
					folderPath: 'notes',
					badgeKind: 'markers',
					copyCount: 0,
				},
			],
			selectedId: 'markers:notes/marker.md',
			detail: {
				kind: 'text',
				id: 'markers:notes/marker.md',
				path: 'notes/marker.md',
				source: 'markers',
				document: markerDoc,
				currentMeta: { size: 100, mtime: 1_700_000_000_000 },
			},
			onSaveMerged,
		})
		await flushMicrotasks(6)

		// Base lines are collapsed by default; clicking Base reveals them without adding a 3rd choice card.
		expect(host.querySelectorAll('.ncr-choice-card')).toHaveLength(2)
		expect(host.textContent).not.toContain('原始基准 O')
		findButtonByText(host, 'Base').click()
		await flushMicrotasks(4)
		expect(host.textContent).toContain('原始基准 O')

		findButtonByText(host, 'Accept All Incoming').click()
		await flushMicrotasks(4)
		const saveBtn = findButtonByText(host, 'Save')
		expect(saveBtn.disabled).toBe(false)
		saveBtn.click()
		expect(onSaveMerged).toHaveBeenCalledWith('头部\n传入版本 B')
	})

	it('jumps to hunk DOM elements on Prev/Next navigation and preserves choices when copy tabs update', async () => {
		const multiDoc = buildConflictCopyDocument(
			'首行\n差异一 A\n中间相同\n差异二 A 🌿\n尾行',
			'首行\n差异一 B\n中间相同\n差异二 B 🚀\n尾行',
		)
		const initialDetail: Extract<
			NonNullable<ConflictResolverProps['detail']>,
			{ kind: 'text' }
		> = {
			kind: 'text',
			id: 'copy:notes/多处冲突.md',
			path: 'notes/多处冲突.md',
			source: 'copy',
			document: multiDoc,
			currentMeta: { size: 50, mtime: 1_700_000_000_000 },
			copyMeta: { size: 52, mtime: 1_700_000_100_000 },
			copies: [
				{
					path: 'notes/多处冲突-NSConflict-11111111.md',
					label: '11111111',
					mtime: 1_700_000_100_000,
					size: 52,
				},
			],
			selectedCopyPath: 'notes/多处冲突-NSConflict-11111111.md',
		}

		const { host, props } = mountView({
			items: [
				{
					id: 'copy:notes/多处冲突.md',
					kind: 'copy',
					path: 'notes/多处冲突.md',
					displayName: '多处冲突.md',
					folderPath: 'notes',
					badgeKind: 'copies',
					copyCount: 1,
				},
			],
			selectedId: 'copy:notes/多处冲突.md',
			detail: initialDetail,
		})
		await flushMicrotasks(6)

		const hunkNodes = Array.from(
			host.querySelectorAll<HTMLDivElement>('.ncr-hunk'),
		)
		expect(hunkNodes).toHaveLength(2)
		const scrollCalls: string[] = []
		for (const node of hunkNodes) {
			node.scrollIntoView = vi.fn(() => {
				scrollCalls.push(node.dataset.hunkId ?? '')
			})
		}

		const nextBtn = host.querySelector<HTMLButtonElement>(
			'button[aria-label="Next conflict"]',
		)!
		const prevBtn = host.querySelector<HTMLButtonElement>(
			'button[aria-label="Previous conflict"]',
		)!
		nextBtn.click()
		expect(scrollCalls).toEqual(['hunk-1'])
		prevBtn.click()
		expect(scrollCalls).toEqual(['hunk-1', 'hunk-0'])

		// Select choice on hunk-0, then update sibling copy tabs without changing document.
		hunkNodes[0]
			.querySelector<HTMLButtonElement>('.ncr-choice-card--left')!
			.click()
		await flushMicrotasks(4)
		expect(host.querySelectorAll('.ncr-hunk-resolved')).toHaveLength(1)

		controller!.update({
			...props,
			detail: {
				...initialDetail,
				copies: [
					...initialDetail.copies!,
					{
						path: 'notes/多处冲突-NSConflict-22222222.md',
						label: '22222222',
						mtime: 1_700_000_200_000,
						size: 55,
					},
				],
			},
		})
		await flushMicrotasks(4)
		// Choice on hunk-0 must survive the copy-tab refresh, and 2 tabs must appear.
		expect(host.querySelectorAll('.ncr-hunk-resolved')).toHaveLength(1)
		const tabs = host.querySelectorAll('.ncr-copy-tab')
		expect(tabs).toHaveLength(2)
		expect(tabs[0].textContent).toContain('#1 · 11111111')
		expect(tabs[1].textContent).toContain('#2 · 22222222')
	})

	it('shows a single empty state without the list sidebar when there are no conflicts', async () => {
		const onRefresh = vi.fn()
		const { host } = mountView({
			items: [],
			selectedId: null,
			detail: null,
			onRefresh,
		})
		await flushMicrotasks(6)

		expect(host.querySelector('.ncr-sidebar')).toBeNull()
		expect(host.querySelector('.ncr-resizer')).toBeNull()
		expect(host.querySelectorAll('.ncr-empty-state')).toHaveLength(1)
		expect(host.textContent).toContain('No conflicts')

		findButtonByText(host, 'Refresh').click()
		expect(onRefresh).toHaveBeenCalledTimes(1)
	})

	it('disables sidebar items while busy and shows a visible hint for blank-line-only hunks', async () => {
		const blankDoc = buildConflictCopyDocument('甲\n\n乙', '甲\n丙\n乙')
		const { host } = mountView({
			busy: true,
			detail: {
				kind: 'text',
				id: 'copy:notes/示例 🌱.md',
				path: 'notes/示例 🌱.md',
				source: 'copy',
				document: blankDoc,
				currentMeta: { size: 10, mtime: 1_700_000_000_000 },
				copyMeta: { size: 12, mtime: 1_700_000_100_000 },
				copies: [
					{
						path: 'notes/示例 🌱-NSConflict-1234abcd.md',
						label: '1234abcd',
						mtime: 1_700_000_100_000,
						size: 12,
					},
				],
				selectedCopyPath: 'notes/示例 🌱-NSConflict-1234abcd.md',
			},
		})
		await flushMicrotasks(6)

		const sidebarBtn = host.querySelector<HTMLButtonElement>('.ncr-list-item')!
		expect(sidebarBtn.disabled).toBe(true)

		const leftCard = host.querySelector<HTMLButtonElement>(
			'.ncr-choice-card--left',
		)!
		expect(leftCard.textContent).toContain('blank line')
	})

	it('supports explicit Use Current/Copy, Drop Both, Use Base, staged image choice with save, and sidebar resizing', async () => {
		const onSaveMerged = vi.fn()
		const markerDoc = buildMarkerConflictDocument(
			[
				'头部',
				'<<<<<<< local',
				'版本一',
				'||||||| base',
				'原始基准',
				'=======',
				'版本二',
				'>>>>>>> remote',
				'中段',
				'<<<<<<< local',
				'删掉甲',
				'=======',
				'删掉乙',
				'>>>>>>> remote',
				'尾部',
			].join('\n'),
		)

		const { host, props } = mountView({
			detail: {
				kind: 'text',
				id: 'markers:notes/diff3.md',
				path: 'notes/diff3.md',
				source: 'markers',
				draftKey: 'markers:notes/diff3.md|1:1',
				document: markerDoc,
				currentMeta: { size: 100, mtime: 1_700_000_000_000 },
			},
			onSaveMerged,
		})
		await flushMicrotasks(6)

		// Keyboard resize on sidebar splitter updates --ncr-sidebar-width.
		const resizer = host.querySelector<HTMLDivElement>('.ncr-resizer')!
		expect(resizer).not.toBeNull()
		resizer.dispatchEvent(
			new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
		)
		await flushMicrotasks(2)
		const root = host.querySelector<HTMLDivElement>(
			'.nutstore-conflict-resolver',
		)!
		expect(root.style.getPropertyValue('--ncr-sidebar-width')).toBe('276px')

		// Expand base on hunk-0 and pick Use This on base; pick Drop Both on hunk-1.
		const hunk0 = host.querySelector<HTMLDivElement>('[data-hunk-id="hunk-0"]')!
		const hunk1 = host.querySelector<HTMLDivElement>('[data-hunk-id="hunk-1"]')!
		findButtonByText(hunk0, 'Base').click()
		await flushMicrotasks(4)
		const baseBox = hunk0.querySelector<HTMLElement>('.ncr-base-box')!
		findButtonByText(baseBox, 'Use This').click()
		findButtonByText(hunk1, 'Drop Both').click()
		await flushMicrotasks(4)

		findButtonByText(host, 'Save').click()
		expect(onSaveMerged).toHaveBeenCalledWith('头部\n原始基准\n中段\n尾部')

		// Switch to an image conflict: choosing a card only stages the choice, saving applies it.
		const onKeepCurrent = vi.fn()
		const onKeepCopy = vi.fn()
		const imageDetail: Extract<ConflictDetailState, { kind: 'image' }> = {
			kind: 'image',
			id: 'copy:notes/pic.png',
			path: 'notes/pic.png',
			currentUrl: 'app://local/pic.png',
			copyUrl: 'app://local/pic-NSConflict-1234abcd.png',
			currentMeta: { size: 100, mtime: 1_700_000_000_000 },
			copyMeta: { size: 200, mtime: 1_700_000_100_000 },
			copies: [
				{
					path: 'notes/pic-NSConflict-1234abcd.png',
					label: '1234abcd',
					mtime: 1_700_000_100_000,
					size: 200,
				},
			],
			selectedCopyPath: 'notes/pic-NSConflict-1234abcd.png',
		}
		controller!.update({
			...props,
			onKeepCurrent,
			onKeepCopy,
			detail: imageDetail,
		})
		await flushMicrotasks(4)

		let mediaCards = host.querySelectorAll<HTMLElement>('.ncr-media-card')
		expect(mediaCards).toHaveLength(2)
		const saveBtn = findButtonByText(host, 'Save') as HTMLButtonElement
		expect(saveBtn.disabled).toBe(true)

		findButtonByText(mediaCards[0], 'Use This').click()
		await flushMicrotasks(2)
		expect(onKeepCurrent).not.toHaveBeenCalled()
		expect(
			host
				.querySelectorAll<HTMLElement>('.ncr-media-card')[0]
				.classList.contains('is-selected'),
		).toBe(true)
		expect(findButtonByText(host, 'Save').disabled).toBe(false)

		// Switching to another copy and back keeps the staged choice.
		controller!.update({
			...props,
			onKeepCurrent,
			onKeepCopy,
			detail: {
				...imageDetail,
				selectedCopyPath: 'notes/pic-NSConflict-9999zzzz.png',
			},
		})
		await flushMicrotasks(2)
		expect(
			host
				.querySelectorAll<HTMLElement>('.ncr-media-card')[0]
				.classList.contains('is-selected'),
		).toBe(false)
		controller!.update({
			...props,
			onKeepCurrent,
			onKeepCopy,
			detail: imageDetail,
		})
		await flushMicrotasks(2)
		mediaCards = host.querySelectorAll<HTMLElement>('.ncr-media-card')
		expect(mediaCards[0].classList.contains('is-selected')).toBe(true)
		expect(findButtonByText(host, 'Save').disabled).toBe(false)

		findButtonByText(host, 'Save').click()
		expect(onKeepCurrent).toHaveBeenCalledTimes(1)
		expect(onKeepCopy).not.toHaveBeenCalled()

		findButtonByText(mediaCards[1], 'Use This').click()
		await flushMicrotasks(2)
		expect(onKeepCopy).not.toHaveBeenCalled()
		findButtonByText(host, 'Save').click()
		expect(onKeepCopy).toHaveBeenCalledTimes(1)
	})

	it('allows directly typing in non-conflict common cells without an Edit toggle and supports reverting', async () => {
		const onSaveMerged = vi.fn()
		const { host } = mountView({ onSaveMerged })
		await flushMicrotasks(6)

		// First common cell ('序言 🌱') is ALREADY directly editable as a live cell!
		const commonBlocks =
			host.querySelectorAll<HTMLDivElement>('.ncr-common-block')
		expect(commonBlocks).toHaveLength(2)
		const textarea =
			commonBlocks[0].querySelector<HTMLTextAreaElement>('.ncr-live-textarea')!
		expect(textarea.value).toBe('序言 🌱')
		textarea.value = '润色序言 🌿'
		textarea.dispatchEvent(new Event('input', { bubbles: true }))
		await flushMicrotasks(4)

		const modifiedCommon = host.querySelector<HTMLDivElement>(
			'.ncr-common-block.is-modified',
		)!
		expect(modifiedCommon).not.toBeNull()

		// Resolve hunk and save -> includes both edited common cell and chosen hunk.
		host
			.querySelector<HTMLButtonElement>('.ncr-pane-accept-btn--right')!
			.click()
		await flushMicrotasks(4)
		findButtonByText(host, 'Save').click()
		expect(onSaveMerged).toHaveBeenCalledWith('润色序言 🌿\n新内容 🚀\n尾注')

		// Clicking Revert restores the original common text.
		findButtonByText(modifiedCommon, 'Revert').click()
		await flushMicrotasks(4)
		expect(host.querySelector('.ncr-common-block.is-modified')).toBeNull()
		findButtonByText(host, 'Save').click()
		expect(onSaveMerged).toHaveBeenLastCalledWith('序言 🌱\n新内容 🚀\n尾注')
	})

	it('keeps the drawer closed when the requested conflict arrives after mount', async () => {
		const origInnerWidth = window.innerWidth
		Object.defineProperty(window, 'innerWidth', {
			configurable: true,
			value: 420,
		})
		try {
			const doc = buildConflictCopyDocument(
				'序言 🌱\n旧内容 📘\n尾注',
				'序言 🌱\n新内容 🚀\n尾注',
			)
			const { host, props } = mountView({
				selectedId: null,
				detail: null,
				openRequestSeq: 1,
			})
			await flushMicrotasks(6)

			const drawerOpen = () =>
				host.querySelector('.ncr-sidebar')?.classList.contains('is-open') ===
				true

			expect(drawerOpen()).toBe(false)

			// The view resolves the requested file asynchronously after mount.
			controller!.update({
				...props,
				selectedId: 'copy:notes/示例 🌱.md',
				detail: {
					kind: 'text',
					id: 'copy:notes/示例 🌱.md',
					path: 'notes/示例 🌱.md',
					source: 'copy',
					document: doc,
					currentMeta: { size: 10, mtime: 1_700_000_000_000 },
					copyMeta: { size: 12, mtime: 1_700_000_100_000 },
					copies: [],
					selectedCopyPath: 'notes/示例 🌱-NSConflict-1234abcd.md',
				},
			})
			await flushMicrotasks(4)
			expect(drawerOpen()).toBe(false)
		} finally {
			Object.defineProperty(window, 'innerWidth', {
				configurable: true,
				value: origInnerWidth,
			})
		}
	})

	it('drives the mobile list as a drawer that only explicit requests can close', async () => {
		const origInnerWidth = window.innerWidth
		Object.defineProperty(window, 'innerWidth', {
			configurable: true,
			value: 420,
		})
		try {
			const doc = buildConflictCopyDocument(
				'序言 🌱\n旧内容 📘\n尾注',
				'序言 🌱\n新内容 🚀\n尾注',
			)
			const textDetail = {
				kind: 'text' as const,
				id: 'copy:notes/示例 🌱.md',
				path: 'notes/示例 🌱.md',
				source: 'copy' as const,
				document: doc,
				currentMeta: { size: 10, mtime: 1_700_000_000_000 },
				copyMeta: { size: 12, mtime: 1_700_000_100_000 },
				copies: [],
				selectedCopyPath: 'notes/示例 🌱-NSConflict-1234abcd.md',
			}
			const { host, props } = mountView({
				selectedId: 'copy:notes/示例 🌱.md',
				detail: textDetail,
				openRequestSeq: 1,
			})
			await flushMicrotasks(6)

			const drawerOpen = () =>
				host.querySelector('.ncr-sidebar')?.classList.contains('is-open') ===
				true

			// An explicit request at mount (note icon) starts on the detail pane.
			expect(drawerOpen()).toBe(false)

			host.querySelector<HTMLButtonElement>('.ncr-list-toggle-btn')!.click()
			await flushMicrotasks(2)
			expect(drawerOpen()).toBe(true)

			// A background scan changing the selection keeps the drawer open.
			controller!.update({
				...props,
				selectedId: 'copy:notes/其它 🚀.md',
				detail: { ...textDetail, id: 'copy:notes/其它 🚀.md' },
			})
			await flushMicrotasks(4)
			expect(drawerOpen()).toBe(true)

			// The next explicit request closes the drawer onto the detail pane.
			controller!.update({
				...props,
				selectedId: 'copy:notes/其它 🚀.md',
				detail: { ...textDetail, id: 'copy:notes/其它 🚀.md' },
				openRequestSeq: 2,
			})
			await flushMicrotasks(4)
			expect(drawerOpen()).toBe(false)

			// The scrim dismisses the drawer and Escape closes it too.
			host.querySelector<HTMLButtonElement>('.ncr-list-toggle-btn')!.click()
			await flushMicrotasks(2)
			host.querySelector<HTMLElement>('.ncr-drawer-scrim')!.click()
			await flushMicrotasks(2)
			expect(drawerOpen()).toBe(false)

			host.querySelector<HTMLButtonElement>('.ncr-list-toggle-btn')!.click()
			await flushMicrotasks(2)
			expect(drawerOpen()).toBe(true)
			host
				.querySelector<HTMLElement>('.nutstore-conflict-resolver')!
				.dispatchEvent(
					new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
				)
			await flushMicrotasks(2)
			expect(drawerOpen()).toBe(false)
		} finally {
			Object.defineProperty(window, 'innerWidth', {
				configurable: true,
				value: origInnerWidth,
			})
		}
	})
})
