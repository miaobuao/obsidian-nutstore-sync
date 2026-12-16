// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushMicrotasks } from '@test/harness/async-scheduler'
import { obsidianRuntime } from '@test/obsidian-runtime'
import { Events, MarkdownView, Menu, TFile, WorkspaceLeaf } from 'obsidian'
import type NutstorePlugin from '~/index'
import ConflictActionService from './conflict-action.service'

function createFixture() {
	const workspace = Object.assign(new Events(), {
		activeView: null as MarkdownView | null,
		getActiveViewOfType(ctor: unknown) {
			return ctor === MarkdownView ? this.activeView : null
		},
		onLayoutReady(cb: () => void) {
			cb()
		},
	})

	const files = new Map<string, { file: TFile; content: string }>()
	const vault = Object.assign(new Events(), {
		configDir: '.obsidian',
		getFiles: () => Array.from(files.values(), (entry) => entry.file),
		cachedRead: vi.fn(async (file: TFile) => {
			return files.get(file.path)?.content ?? ''
		}),
	})

	const openConflictResolver = vi.fn(async (_path?: string) => {})
	let syncActive = true

	const plugin = {
		app: { workspace, vault },
		sync: {
			lifecycle: {
				get active() {
					return syncActive
				},
			},
			openConflictResolver,
		},
	} as unknown as NutstorePlugin

	const service = new ConflictActionService(plugin)
	service.onload()

	const seed = (path: string, content: string, size = content.length) => {
		const file = new TFile()
		file.path = path
		file.stat = { ctime: 1, mtime: 1, size }
		files.set(path, { file, content })
		return file
	}

	const openMarkdownView = (file: TFile | null) => {
		const leaf = new WorkspaceLeaf()
		;(leaf as unknown as { app: unknown }).app = plugin.app
		const view = new MarkdownView(leaf)
		view.file = file
		workspace.activeView = view
		workspace.trigger('active-leaf-change', leaf)
		return view
	}

	return {
		workspace,
		vault,
		files,
		service,
		openConflictResolver,
		setSyncActive: (v: boolean) => {
			syncActive = v
		},
		seed,
		openMarkdownView,
	}
}

function viewActionButtons(view: MarkdownView): HTMLElement[] {
	return Array.from(view.containerEl.querySelectorAll('.view-action'))
}

describe('ConflictActionService', () => {
	beforeEach(() => {
		obsidianRuntime.reset()
	})

	afterEach(() => {
		vi.restoreAllMocks()
		obsidianRuntime.reset()
	})

	it('adds the header action ONLY for verified conflict files and removes it completely on clean notes', async () => {
		const f = createFixture()
		const clean = f.seed(
			'笔记/日常 🌱.md',
			'# Clean note\nNothing conflicting here.',
		)
		const view = f.openMarkdownView(clean)
		await flushMicrotasks(6)
		expect(viewActionButtons(view)).toHaveLength(0)

		const withMarkers = f.seed(
			'笔记/冲突 📘.md',
			'<<<<<<< local\n甲\n=======\n乙\n>>>>>>> remote',
		)
		view.file = withMarkers
		f.workspace.trigger('file-open', withMarkers)
		await flushMicrotasks(6)
		expect(viewActionButtons(view)).toHaveLength(1)

		viewActionButtons(view)[0].click()
		expect(f.openConflictResolver).toHaveBeenCalledWith('笔记/冲突 📘.md')

		// Switching back to clean note completely removes the DOM button (no hidden element left behind).
		view.file = clean
		f.workspace.trigger('file-open', clean)
		await flushMicrotasks(6)
		expect(viewActionButtons(view)).toHaveLength(0)

		f.service.onunload()
	})

	it('shows action for a conflict copy file and for an original file with a sibling copy', async () => {
		vi.useFakeTimers()
		try {
			const f = createFixture()
			const original = f.seed('folder/doc.md', 'clean text')
			const copy = f.seed('folder/doc-NSConflict-abcd1234.md', 'copy text')

			const view = f.openMarkdownView(original)
			await flushMicrotasks(6)
			expect(viewActionButtons(view)).toHaveLength(1)

			view.file = copy
			f.workspace.trigger('file-open', copy)
			await flushMicrotasks(6)
			expect(viewActionButtons(view)).toHaveLength(1)

			// Removing the copy removes the action from the original note on vault delete.
			f.files.delete(copy.path)
			view.file = original
			f.vault.trigger('delete', copy)
			await vi.advanceTimersByTimeAsync(250)
			await flushMicrotasks(6)
			expect(viewActionButtons(view)).toHaveLength(0)

			f.service.onunload()
		} finally {
			vi.useRealTimers()
		}
	})

	it('shows action for a Nutstore conflict copy only while its original exists', async () => {
		vi.useFakeTimers()
		try {
			const f = createFixture()
			const standalone = f.seed('笔记/条目 🌿-冲突.md', '普通文档 📝')
			const view = f.openMarkdownView(standalone)
			await flushMicrotasks(6)
			expect(viewActionButtons(view)).toHaveLength(0)

			const original = f.seed('笔记/方案 🚀.md', '当前文案 🌱')
			const copy = f.seed('笔记/方案 🚀-NSConflict-成员甲.md', '副本文案 📘')
			view.file = original
			f.workspace.trigger('file-open', original)
			await flushMicrotasks(6)
			expect(viewActionButtons(view)).toHaveLength(1)

			view.file = copy
			f.workspace.trigger('file-open', copy)
			await flushMicrotasks(6)
			expect(viewActionButtons(view)).toHaveLength(1)

			f.files.delete(original.path)
			f.vault.trigger('delete', original)
			await vi.advanceTimersByTimeAsync(250)
			await flushMicrotasks(6)
			expect(viewActionButtons(view)).toHaveLength(0)

			f.service.onunload()
		} finally {
			vi.useRealTimers()
		}
	})

	it('skips marker inspection for files larger than 2 MiB', async () => {
		const f = createFixture()
		const large = f.seed(
			'huge.md',
			'<<<<<<< local\na\n=======\nb\n>>>>>>> remote',
			2 * 1024 * 1024 + 1,
		)
		const view = f.openMarkdownView(large)
		await flushMicrotasks(6)
		expect(viewActionButtons(view)).toHaveLength(0)
		expect(f.vault.cachedRead).not.toHaveBeenCalled()
		f.service.onunload()
	})

	it('adds file-menu item strictly for copy conflicts and cleans up on onunload', async () => {
		const f = createFixture()
		const clean = f.seed('clean.md', 'plain')
		const target = f.seed('target.md', 'plain')
		const copy = f.seed('target-NSConflict-1234abcd.md', 'copy')

		type TestMenuItems = {
			items: Array<{ onClick?: (evt: MouseEvent) => void }>
		}

		const cleanMenu = new Menu()
		f.workspace.trigger('file-menu', cleanMenu, clean)
		expect((cleanMenu as unknown as TestMenuItems).items).toHaveLength(0)

		const targetMenu = new Menu()
		f.workspace.trigger('file-menu', targetMenu, target)
		const targetItems = (targetMenu as unknown as TestMenuItems).items
		expect(targetItems).toHaveLength(1)
		targetItems[0].onClick?.({} as MouseEvent)
		expect(f.openConflictResolver).toHaveBeenCalledWith('target.md')

		const copyMenu = new Menu()
		f.workspace.trigger('file-menu', copyMenu, copy)
		expect((copyMenu as unknown as TestMenuItems).items).toHaveLength(1)

		const view = f.openMarkdownView(copy)
		await flushMicrotasks(6)
		expect(viewActionButtons(view)).toHaveLength(1)

		f.service.onunload()
		expect(viewActionButtons(view)).toHaveLength(0)
	})

	it('ignores marker files inside a custom non-dot configDir', async () => {
		const f = createFixture()
		f.vault.configDir = 'vault-config'
		const configFile = f.seed(
			'vault-config/notes.md',
			'<<<<<<< local\n甲\n=======\n乙\n>>>>>>> remote',
		)
		const view = f.openMarkdownView(configFile)
		await flushMicrotasks(6)
		expect(viewActionButtons(view)).toHaveLength(0)
		expect(f.vault.cachedRead).not.toHaveBeenCalled()
		f.service.onunload()
	})
})
