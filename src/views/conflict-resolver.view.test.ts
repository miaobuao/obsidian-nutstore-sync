// @vitest-environment jsdom
import { Blob as NodeBlob } from 'node:buffer'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushMicrotasks } from '@test/harness/async-scheduler'
import { obsidianRuntime } from '@test/obsidian-runtime'
import { Events, TFile, TFolder, WorkspaceLeaf } from 'obsidian'
import i18n from '~/i18n'
import type NutstorePlugin from '~/index'
import { SyncLocalState } from '~/storage/sync-state'
import { DEFAULT_SETTINGS } from '~/settings'
import { MemoryVault } from '@test/harness/memory-vault'
import { SyncRecord } from '~/storage/sync-record'
import { buildConflictCopyPath } from '~/sync/core/conflict-copy'
import { emitEndSync } from '~/events/sync-end'
import { sha256Base64, sha256Hex } from '~/utils/sha256'
import ConflictResolverView, {
	prepareConflictResolverOpen,
} from './conflict-resolver.view'

interface SeededFile {
	file: TFile
	bytes: ArrayBuffer
}

const TEST_VAULT = '笔记测试 🌿'
const TEST_REMOTE = '/样本 📘'

function encode(text: string): ArrayBuffer {
	const u8 = new TextEncoder().encode(text)
	return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength)
}

function createViewFixture() {
	const files = new Map<string, SeededFile>()
	const folders = new Map<string, TFolder>()
	const createdBinaries: Array<{ path: string; bytes: ArrayBuffer }> = []
	const trashedPaths: string[] = []
	const createdFolders: string[] = []

	let onWindowMigratedCb: (() => void) | null = null
	let syncActive = true

	const seedFile = (
		path: string,
		content: string,
		mtime = 1_700_000_000_000,
	) => {
		const bytes = encode(content)
		const file = new TFile()
		file.path = path
		file.name = path.slice(path.lastIndexOf('/') + 1)
		const dot = file.name.lastIndexOf('.')
		file.extension = dot >= 0 ? file.name.slice(dot + 1) : ''
		file.basename = dot >= 0 ? file.name.slice(0, dot) : file.name
		file.stat = { ctime: mtime, mtime, size: bytes.byteLength }
		files.set(path, { file, bytes })
		return file
	}

	const seedFolder = (path: string) => {
		const folder = new TFolder()
		folder.path = path
		folder.name = path.slice(path.lastIndexOf('/') + 1)
		folders.set(path, folder)
		return folder
	}

	const seedCopy = async (originalPath: string, content: string) =>
		seedFile(
			buildConflictCopyPath(originalPath, await sha256Hex(encode(content))),
			content,
		)
	const fileText = (path: string) =>
		new TextDecoder().decode(files.get(path)?.bytes)
	const replaceBytes = (path: string, content: string) => {
		const entry = files.get(path)!
		const bytes = encode(content)
		expect(bytes.byteLength).toBe(entry.file.stat.size)
		entry.bytes = bytes
	}

	const localStore = new MemoryVault()
	const vault = Object.assign(new Events(), {
		adapter: localStore.adapter,
		configDir: '.obsidian',
		getName: () => TEST_VAULT,
		getFiles: () => Array.from(files.values(), (entry) => entry.file),
		getAllLoadedFiles: () => [
			...Array.from(folders.values()),
			...Array.from(files.values(), (entry) => entry.file),
		],
		getAbstractFileByPath: (path: string) =>
			files.get(path)?.file ?? folders.get(path) ?? null,
		cachedRead: vi.fn(async (file: TFile) => {
			const entry = files.get(file.path)
			return entry ? new TextDecoder().decode(entry.bytes) : ''
		}),
		readBinary: vi.fn(async (file: TFile) => {
			const entry = files.get(file.path)
			return entry ? entry.bytes.slice(0) : new ArrayBuffer(0)
		}),
		process: vi.fn(async (file: TFile, fn: (data: string) => string) => {
			const data = fn(fileText(file.path))
			const bytes = encode(data)
			file.stat = {
				...file.stat,
				mtime: file.stat.mtime + 1000,
				size: bytes.byteLength,
			}
			files.set(file.path, { file, bytes })
			return data
		}),
		modifyBinary: vi.fn(async (file: TFile, bytes: ArrayBuffer) => {
			file.stat = {
				...file.stat,
				mtime: file.stat.mtime + 1000,
				size: bytes.byteLength,
			}
			files.set(file.path, { file, bytes: bytes.slice(0) })
		}),
		createBinary: vi.fn(async (path: string, bytes: ArrayBuffer) => {
			createdBinaries.push({ path, bytes })
			const file = seedFile(path, new TextDecoder().decode(bytes))
			return file
		}),
		createFolder: vi.fn(async (path: string) => {
			createdFolders.push(path)
			return seedFolder(path)
		}),
		getResourcePath: (file: TFile) => `app://local/${file.path}`,
	})

	const fileManager = {
		trashFile: vi.fn(async (file: TFile) => {
			trashedPaths.push(file.path)
			files.delete(file.path)
		}),
	}

	const workspace = Object.assign(new Events(), {
		getLeaf: vi.fn(() => new WorkspaceLeaf()),
	})

	const app = {
		vault,
		fileManager,
		workspace,
		secretStorage: localStore.secretStorage,
	}
	const leaf = new WorkspaceLeaf()
	;(leaf as unknown as { app: unknown }).app = app

	const plugin = {
		app,
		settings: DEFAULT_SETTINGS,
		getConnectionSnapshot: () => ({
			account: DEFAULT_SETTINGS.account,
			loginMode: DEFAULT_SETTINGS.loginMode,
			nutstoreEnterpriseBaseUrl: DEFAULT_SETTINGS.nutstoreEnterpriseBaseUrl,
			credential: '',
			ssoCredentials: undefined,
		}),
		getRemoteAccountId: async () => '账号样本 🌱',
		remoteBaseDir: TEST_REMOTE,
		sync: {
			lifecycle: {
				get active() {
					return syncActive
				},
			},
		},
	} as unknown as NutstorePlugin

	const view = new ConflictResolverView(leaf, plugin)
	;(view as unknown as { app: unknown }).app = app
	document.body.appendChild(view.containerEl)

	const unsubWindowMigrated = vi.fn()
	Object.assign(view.contentEl, {
		onWindowMigrated: vi.fn((cb: () => void) => {
			onWindowMigratedCb = cb
			return unsubWindowMigrated
		}),
	})

	return {
		plugin,
		view,
		leaf,
		vault,
		fileManager,
		files,
		createdBinaries,
		createdFolders,
		trashedPaths,
		seedFile,
		seedCopy,
		seedFolder,
		fileText,
		replaceBytes,
		setSyncActive: (v: boolean) => {
			syncActive = v
		},
		triggerWindowMigrated: () => onWindowMigratedCb?.(),
		unsubWindowMigrated,
	}
}

function drawerOpen(view: ConflictResolverView): boolean {
	return (
		view.contentEl
			.querySelector('.ncr-sidebar')
			?.classList.contains('is-open') === true
	)
}

function findButton(view: ConflictResolverView, label: string) {
	return Array.from(view.contentEl.querySelectorAll('button')).find(
		(button) => button.textContent?.trim() === label,
	)
}

describe('ConflictResolverView', () => {
	beforeEach(async () => {
		obsidianRuntime.reset()
		await i18n.changeLanguage('en')
	})

	afterEach(() => {
		document.body.replaceChildren()
		vi.restoreAllMocks()
		vi.unstubAllGlobals()
		obsidianRuntime.reset()
	})

	it('does not hijack manual selection back to targetPath when background marker scanning discovers conflicts', async () => {
		const f = createViewFixture()
		f.seedFile('notes/目标 🌱.md', '当前 A\n共同')
		await f.seedCopy('notes/目标 🌱.md', '副本 B\n共同')
		f.seedFile('notes/备选 🚀.md', '当前 X\n共同')
		await f.seedCopy('notes/备选 🚀.md', '副本 Y\n共同')

		await f.view.onOpen()

		// Add a deferred marker candidate right before setState so background batch scanning finishes after user clicks another item.
		let resolveMarkerRead!: (value: string) => void
		const markerFile = f.seedFile(
			'notes/历史标记.md',
			'<<<<<<< local\n甲\n=======\n乙\n>>>>>>> remote',
		)
		const baseCachedRead = f.vault.cachedRead
		f.vault.cachedRead = vi.fn((file: TFile) => {
			if (file.path === markerFile.path) {
				return new Promise<string>((resolve) => {
					resolveMarkerRead = resolve
				})
			}
			return baseCachedRead(file)
		})

		const setStatePromise = f.view.setState(
			{ targetPath: 'notes/目标 🌱.md' },
			{ history: false },
		)
		await flushMicrotasks(8)

		// Initially selected targetPath; now user manually clicks the second copy conflict before scan completes.
		const buttons = Array.from(
			f.view.contentEl.querySelectorAll<HTMLButtonElement>('.ncr-list-item'),
		)
		const otherBtn = buttons.find((b) => b.textContent?.includes('备选 🚀.md'))!
		otherBtn.click()
		await flushMicrotasks(8)
		expect(
			f.view.contentEl.querySelector('.ncr-detail-path')?.textContent,
		).toBe('notes/备选 🚀.md')

		// Finish the deferred background marker scan.
		resolveMarkerRead('<<<<<<< local\n甲\n=======\n乙\n>>>>>>> remote')
		await setStatePromise
		await flushMicrotasks(8)

		// Selection must remain on the user's chosen item and also include the discovered marker item.
		expect(
			f.view.contentEl.querySelector('.ncr-detail-path')?.textContent,
		).toBe('notes/备选 🚀.md')
		expect(f.view.contentEl.textContent).toContain('历史标记.md')

		await f.view.onClose()
	})

	it('reloads same-size edits to the original without overwriting or reusing its choices', async () => {
		const f = createViewFixture()
		const path = '笔记/草稿 🌿.md'
		f.seedFile(path, '云端版本 📘')
		const copy = await f.seedCopy(path, '本地版本 🌱')
		await f.view.onOpen()
		await vi.waitFor(() =>
			expect(findButton(f.view, 'Keep Copy')).toBeDefined(),
		)
		f.view.contentEl
			.querySelector<HTMLButtonElement>('.ncr-pane-accept-btn--right')!
			.click()
		expect(f.view.contentEl.querySelector('.ncr-hunk-resolved')).not.toBeNull()

		f.replaceBytes(path, '新版批注 🧾')
		findButton(f.view, 'Keep Copy')!.click()
		await vi.waitFor(() =>
			expect(f.view.contentEl.textContent).toContain('新版批注 🧾'),
		)
		expect(f.vault.modifyBinary).not.toHaveBeenCalled()
		expect(f.fileText(path)).toBe('新版批注 🧾')
		expect(f.fileText(copy.path)).toBe('本地版本 🌱')
		expect(f.fileManager.trashFile).not.toHaveBeenCalled()
		expect(f.view.contentEl.querySelector('.ncr-hunk-resolved')).toBeNull()
		await f.view.onClose()
	})

	it('does not overwrite a marker conflict edited after the binary check but before the text write', async () => {
		const f = createViewFixture()
		const path = '笔记/图例 🌿.md'
		const markers =
			'<<<<<<< current\n云端图例 📘\n=======\n本地图例 🌱\n>>>>>>> incoming'
		const edited = markers.replace('云端图例 📘', '新版图例 🧾')
		f.seedFile(path, markers)
		const apply = f.vault.process.getMockImplementation()!
		f.vault.process.mockImplementationOnce(async (file, edit) => {
			f.replaceBytes(path, edited)
			return apply(file, edit)
		})
		await f.view.onOpen()
		await vi.waitFor(() => expect(findButton(f.view, 'Save')).toBeDefined())
		findButton(f.view, 'Accept All Incoming')!.click()
		findButton(f.view, 'Save')!.click()
		await vi.waitFor(() =>
			expect(f.view.contentEl.textContent).toContain('新版图例 🧾'),
		)
		expect(f.fileText(path)).toBe(edited)
		expect(findButton(f.view, 'Save')?.disabled).toBe(true)
		await f.view.onClose()
	})

	it.each(['draft', '0123abcd'])(
		'ignores legacy .conflict-%s filenames',
		async (suffix) => {
			const f = createViewFixture()
			f.seedFile('笔记/提纲 🌿.md', '提纲 📘')
			const path = `笔记/提纲 🌿.conflict-${suffix}.md`
			f.seedFile(path, '普通草稿 📝')
			await f.view.onOpen()
			await vi.waitFor(() =>
				expect(f.view.contentEl.textContent).toContain('No conflicts'),
			)
			expect(findButton(f.view, 'Keep Current')).toBeUndefined()
			expect(findButton(f.view, 'Keep Copy')).toBeUndefined()
			expect(findButton(f.view, 'Move to Trash')).toBeUndefined()
			expect(f.view.contentEl.querySelectorAll('.ncr-list-item')).toHaveLength(
				0,
			)
			expect(f.fileText(path)).toBe('普通草稿 📝')
			await f.view.onClose()
		},
	)

	it('blocks an orphan fingerprinted copy whose bytes do not match its hash', async () => {
		const f = createViewFixture()
		const path = '笔记/提纲 🌿-NSConflict-0123abcd.md'
		f.seedFile(path, '普通草稿 📝')
		await f.view.onOpen()
		await vi.waitFor(() =>
			expect(f.view.contentEl.textContent).toContain(
				'Open it to review it manually.',
			),
		)
		expect(findButton(f.view, 'Restore Original')).toBeUndefined()
		expect(findButton(f.view, 'Move to Trash')).toBeUndefined()
		expect(f.view.contentEl.querySelectorAll('.ncr-list-item')).toHaveLength(1)
		expect(f.fileText(path)).toBe('普通草稿 📝')
		await f.view.onClose()
	})

	it('treats a mismatched fingerprinted copy as a normal conflict copy when the original exists', async () => {
		const f = createViewFixture()
		const path = '笔记/条目 🌿.md'
		f.seedFile(path, '当前内容 📘')
		const wrongHash = (await sha256Hex(encode('另一份旧内容 🌱'))).slice(0, 8)
		const copyPath = `笔记/条目 🌿-NSConflict-${wrongHash}.md`
		const copy = f.seedFile(copyPath, '传入内容 🧾')

		await f.view.onOpen()
		await vi.waitFor(() =>
			expect(findButton(f.view, 'Keep Copy')).toBeDefined(),
		)
		expect(
			f.view.contentEl.textContent?.includes('Open it to review it manually.'),
		).toBe(false)
		findButton(f.view, 'Keep Copy')!.click()
		await vi.waitFor(() => expect(f.trashedPaths).toEqual([copy.path]))
		expect(f.fileText(path)).toBe('传入内容 🧾')
		await f.view.onClose()
	})

	it('resolves Nutstore client conflict copies with shared-folder and device suffixes', async () => {
		const f = createViewFixture()
		const path = '笔记/方案 🚀.md'
		f.seedFile(path, '标题 🌿\n当前内容 📘\n尾行')
		const first = f.seedFile(
			'笔记/方案 🚀-NSConflict-成员甲.md',
			'标题 🌿\n传入内容 🧾\n尾行',
		)
		const second = f.seedFile(
			'笔记/方案 🚀-冲突2514-成员乙-Win10.md',
			'标题 🌿\n另一内容 🎨\n尾行',
			1_700_000_100_000,
		)

		await f.view.onOpen()
		await vi.waitFor(() => expect(findButton(f.view, 'Save')).toBeDefined())
		expect(f.view.contentEl.querySelectorAll('.ncr-list-item')).toHaveLength(1)
		expect(f.view.contentEl.textContent).toContain('方案 🚀.md')

		const tabs = Array.from(
			f.view.contentEl.querySelectorAll<HTMLButtonElement>('.ncr-copy-tab'),
		)
		expect(tabs).toHaveLength(2)
		expect(tabs[0].textContent).toContain('#1 · 冲突2514-成员乙-Win10')
		expect(tabs[1].textContent).toContain('#2 · NSConflict-成员甲')

		tabs[1].click()
		await vi.waitFor(() =>
			expect(f.view.contentEl.textContent).toContain('传入内容 🧾'),
		)
		expect(
			f.view.contentEl.textContent?.includes('Open it to review it manually.'),
		).toBe(false)
		findButton(f.view, 'Keep Copy')!.click()
		await vi.waitFor(() => expect(f.trashedPaths).toEqual([first.path]))
		expect(f.fileText(path)).toBe('标题 🌿\n传入内容 🧾\n尾行')
		expect(f.fileText(second.path)).toBe('标题 🌿\n另一内容 🎨\n尾行')

		await f.view.onClose()
	})

	it('does not treat standalone Nutstore-like filenames as conflict copies', async () => {
		const f = createViewFixture()
		f.seedFile('笔记/条目 🌿-冲突.md', '普通草稿 📝')
		f.seedFile('笔记/条目 🌿-NSConflictX.md', '普通草稿 📝')

		await f.view.onOpen()
		await vi.waitFor(() =>
			expect(f.view.contentEl.textContent).toContain('No conflicts'),
		)
		expect(findButton(f.view, 'Keep Current')).toBeUndefined()
		expect(findButton(f.view, 'Keep Copy')).toBeUndefined()
		expect(f.view.contentEl.querySelectorAll('.ncr-list-item')).toHaveLength(0)

		await f.view.onClose()
	})

	it('does not trash a copy edited during the original write even when its stat stays the same', async () => {
		const f = createViewFixture()
		const path = '笔记/样本 🌿.md'
		f.seedFile(path, '云端版本 📘')
		const copy = await f.seedCopy(path, '本地版本 🌱')
		const apply = f.vault.modifyBinary.getMockImplementation()!
		f.vault.modifyBinary.mockImplementationOnce(async (file, bytes) => {
			await apply(file, bytes)
			f.replaceBytes(copy.path, '新版批注 🧾')
		})
		await f.view.onOpen()
		await vi.waitFor(() =>
			expect(findButton(f.view, 'Keep Copy')).toBeDefined(),
		)
		findButton(f.view, 'Keep Copy')!.click()
		await vi.waitFor(() =>
			expect(f.view.contentEl.textContent).toContain('新版批注 🧾'),
		)
		expect(f.fileText(path)).toBe('本地版本 🌱')
		expect(f.fileText(copy.path)).toBe('新版批注 🧾')
		expect(f.fileManager.trashFile).not.toHaveBeenCalled()
		await f.view.onClose()
	})

	it.each([
		{ title: 'keeps both independent edits after one choice', matches: true },
		{ title: 'compares two ways if the original changed', matches: false },
	])('$title', async ({ matches }) => {
		vi.stubGlobal('Blob', NodeBlob)
		const f = createViewFixture()
		const path = '笔记/图例 🌿.md'
		const base = '标题 🗺️\r\n索引\r\n图例 🎨\r\n正文\r\n附录 📎\r\n'
		const current = base
			.replace('标题 🗺️', '云端标题 📘')
			.replace('图例 🎨', '云端图例 🌊')
		const copyText = base
			.replace('图例 🎨', '本地图例 🌱')
			.replace('附录 📎', '本地附录 🧾')
		f.seedFile(
			path,
			matches ? current : current.replace('云端标题 📘', '更新标题 📝'),
		)
		const copy = await f.seedCopy(path, copyText)
		const storage = await SyncLocalState.forPlugin(f.plugin)
		const key = await storage.storeBase(encode(base))
		const stat = {
			path: copy.path,
			basename: copy.name,
			isDir: false as const,
			isDeleted: false,
			...copy.stat,
		}
		const records = new SyncRecord(storage)
		const copyRecord = {
			local: stat,
			remote: stat,
			contentHash: await sha256Base64(encode(copyText)),
			conflictBase: {
				key,
				originalContentHash: await sha256Base64(encode(current)),
			},
		}
		await records.setRecords(new Map([[copy.path, copyRecord]]))
		try {
			await f.view.onOpen()
			await vi.waitFor(() => expect(findButton(f.view, 'Save')).toBeDefined())
			const choices = f.view.contentEl.querySelectorAll<HTMLButtonElement>(
				'.ncr-pane-accept-btn--right',
			)
			expect(choices).toHaveLength(matches ? 1 : 3)
			if (!matches) return
			choices[0].click()
			findButton(f.view, 'Save')!.click()
			await vi.waitFor(() => expect(f.trashedPaths).toEqual([copy.path]))
			expect(f.fileText(path)).toBe(
				current
					.replace('云端图例 🌊', '本地图例 🌱')
					.replace('附录 📎', '本地附录 🧾'),
			)
		} finally {
			await f.view.onClose()
		}
	})

	it('preserves the selected markers conflict when clicking Refresh', async () => {
		const f = createViewFixture()
		f.seedFile(
			'notes/标记文件 🌿.md',
			'<<<<<<< local\n当前文案\n=======\n传入文案\n>>>>>>> remote',
		)

		await f.view.onOpen()
		await vi.waitFor(() => expect(findButton(f.view, 'Save')).toBeDefined())
		expect(
			f.view.contentEl.querySelector('.ncr-detail-path')?.textContent,
		).toBe('notes/标记文件 🌿.md')

		const refreshBtn =
			f.view.contentEl.querySelector<HTMLButtonElement>('.ncr-refresh-btn')!
		refreshBtn.click()
		await vi.waitFor(() => expect(findButton(f.view, 'Save')).toBeDefined())

		expect(
			f.view.contentEl.querySelector('.ncr-detail-path')?.textContent,
		).toBe('notes/标记文件 🌿.md')
		expect(f.view.contentEl.querySelectorAll('.ncr-choice-card')).toHaveLength(
			2,
		)

		await f.view.onClose()
	})

	it('blocks restoring an orphan conflict copy when a case-colliding path exists', async () => {
		const f = createViewFixture()
		f.seedFolder('Folder')
		f.seedFile('Folder/Note.md', 'existing cased note')
		await f.seedCopy('Folder/note.md', 'orphan content 🌱')

		await f.view.onOpen()
		await vi.waitFor(() =>
			expect(findButton(f.view, 'Restore Original')).toBeDefined(),
		)
		findButton(f.view, 'Restore Original')!.click()
		await flushMicrotasks(10)

		expect(f.createdBinaries).toHaveLength(0)
		expect(f.trashedPaths).toHaveLength(0)

		await f.view.onClose()
	})

	it('remounts view content when migrated to a popout window and cleans up listener on close', async () => {
		const f = createViewFixture()
		f.seedFile('notes/迁移.md', '版本 A')
		await f.seedCopy('notes/迁移.md', '版本 B')

		await f.view.onOpen()
		await flushMicrotasks(8)

		const beforeRoot = f.view.contentEl.querySelector(
			'.nutstore-conflict-resolver',
		)
		expect(beforeRoot).not.toBeNull()

		f.triggerWindowMigrated()
		await flushMicrotasks(4)

		const afterRoot = f.view.contentEl.querySelector(
			'.nutstore-conflict-resolver',
		)
		expect(afterRoot).not.toBeNull()
		expect(afterRoot).not.toBe(beforeRoot)

		await f.view.onClose()
		expect(f.unsubWindowMigrated).toHaveBeenCalledTimes(1)
	})

	it('starts on the requested conflict with the drawer closed when opened from a file', async () => {
		const origInnerWidth = window.innerWidth
		Object.defineProperty(window, 'innerWidth', {
			configurable: true,
			value: 420,
		})
		try {
			const f = createViewFixture()
			f.seedFile(
				'notes/目标 🌱.md',
				'<<<<<<< local\n甲\n=======\n乙\n>>>>>>> remote',
			)

			// A file open hands its intent over before Obsidian creates the view.
			prepareConflictResolverOpen(f.leaf, 'notes/目标 🌱.md')
			await f.view.onOpen()

			// The very first render is already the detail pane: no open drawer, so
			// no close animation either.
			expect(drawerOpen(f.view)).toBe(false)
			expect(
				f.view.contentEl
					.querySelector('.ncr-workspace')
					?.classList.contains('is-mobile-hidden'),
			).not.toBe(true)
			expect(
				f.view.contentEl.querySelector('.ncr-detail-path')?.textContent,
			).toBe('notes/目标 🌱.md')

			await vi.waitFor(() => expect(findButton(f.view, 'Save')).toBeDefined())
			expect(drawerOpen(f.view)).toBe(false)
			expect(
				f.view.contentEl.querySelectorAll('.ncr-choice-card'),
			).toHaveLength(2)

			await f.view.onClose()
		} finally {
			Object.defineProperty(window, 'innerWidth', {
				configurable: true,
				value: origInnerWidth,
			})
		}
	})

	it('applies an explicit open request without waiting for the background scan', async () => {
		const origInnerWidth = window.innerWidth
		Object.defineProperty(window, 'innerWidth', {
			configurable: true,
			value: 420,
		})
		try {
			const f = createViewFixture()
			f.seedFile(
				'notes/目标 🌱.md',
				'<<<<<<< local\n甲\n=======\n乙\n>>>>>>> remote',
			)

			// A deferred candidate keeps the background scan running.
			let resolveMarkerRead!: (value: string) => void
			const deferred = f.seedFile(
				'notes/延迟 🚀.md',
				'<<<<<<< local\n丙\n=======\n丁\n>>>>>>> remote',
			)
			const deferredRead = new Promise<string>((resolve) => {
				resolveMarkerRead = resolve
			})
			const baseCachedRead = f.vault.cachedRead
			f.vault.cachedRead = vi.fn((file: TFile) =>
				file.path === deferred.path ? deferredRead : baseCachedRead(file),
			)

			// Obsidian awaits onOpen() before applying the leaf state, so onOpen must
			// not wait for the scan: the drawer would otherwise stay open for seconds.
			let openSettled = false
			void f.view.onOpen().then(() => {
				openSettled = true
			})
			await flushMicrotasks(8)
			expect(openSettled).toBe(true)
			// Nothing discovered yet, so the empty conflict set has no drawer to show.
			expect(f.view.contentEl.querySelector('.ncr-sidebar')).toBeNull()

			const setStatePromise = f.view.setState(
				{ targetPath: 'notes/目标 🌱.md', reveal: true },
				{ history: false },
			)
			await flushMicrotasks(4)
			expect(drawerOpen(f.view)).toBe(false)

			resolveMarkerRead('<<<<<<< local\n丙\n=======\n丁\n>>>>>>> remote')
			await setStatePromise
			await flushMicrotasks(8)
			expect(f.view.contentEl.querySelector('.ncr-sidebar')).not.toBeNull()
			expect(drawerOpen(f.view)).toBe(false)

			await f.view.onClose()
		} finally {
			Object.defineProperty(window, 'innerWidth', {
				configurable: true,
				value: origInnerWidth,
			})
		}
	})

	it('keeps the mobile list drawer open while background scans and refreshes run', async () => {
		const origInnerWidth = window.innerWidth
		Object.defineProperty(window, 'innerWidth', {
			configurable: true,
			value: 420,
		})
		try {
			const f = createViewFixture()
			f.seedFile(
				'notes/当前 🌱.md',
				'<<<<<<< local\n甲\n=======\n乙\n>>>>>>> remote',
			)

			await f.view.onOpen()
			await flushMicrotasks(10)

			// No explicit request (command/ribbon): the list drawer starts open.
			expect(drawerOpen(f.view)).toBe(true)

			let resolveMarkerRead!: (value: string) => void
			const deferred = f.seedFile(
				'notes/延迟 🚀.md',
				'<<<<<<< local\n丙\n=======\n丁\n>>>>>>> remote',
			)
			const baseCachedRead = f.vault.cachedRead
			f.vault.cachedRead = vi.fn((file: TFile) => {
				if (file.path === deferred.path) {
					return new Promise<string>((resolve) => {
						resolveMarkerRead = resolve
					})
				}
				return baseCachedRead(file)
			})

			const setStatePromise = f.view.setState(
				{ targetPath: 'notes/当前 🌱.md', reveal: true },
				{ history: false },
			)
			await flushMicrotasks(8)
			// An explicit request closes the drawer onto the requested conflict.
			expect(drawerOpen(f.view)).toBe(false)

			// Reopen the list while the background scan is still running.
			f.view.contentEl
				.querySelector<HTMLButtonElement>('.ncr-list-toggle-btn')!
				.click()
			await flushMicrotasks(4)
			expect(drawerOpen(f.view)).toBe(true)

			resolveMarkerRead('<<<<<<< local\n丙\n=======\n丁\n>>>>>>> remote')
			await setStatePromise
			await flushMicrotasks(12)

			// Scan completion must not yank the user back into the detail pane.
			expect(drawerOpen(f.view)).toBe(true)

			// The selected conflict disappears mid-session (synced away): selection
			// falls back to another item, which must not navigate either.
			f.vault.cachedRead = baseCachedRead
			f.files.delete('notes/当前 🌱.md')
			f.view.contentEl
				.querySelector<HTMLButtonElement>('.ncr-refresh-btn')!
				.click()
			await flushMicrotasks(12)
			expect(drawerOpen(f.view)).toBe(true)

			// The next explicit request closes the drawer again.
			await f.view.setState(
				{ targetPath: 'notes/延迟 🚀.md', reveal: true },
				{ history: false },
			)
			await flushMicrotasks(10)
			expect(drawerOpen(f.view)).toBe(false)

			await f.view.onClose()
		} finally {
			Object.defineProperty(window, 'innerWidth', {
				configurable: true,
				value: origInnerWidth,
			})
		}
	})

	it('preserves unsaved choices when the mobile drawer is closed and the same conflict reopened', async () => {
		const origInnerWidth = window.innerWidth
		Object.defineProperty(window, 'innerWidth', {
			configurable: true,
			value: 420,
		})
		try {
			const f = createViewFixture()
			f.seedFile('notes/移动端 🌱.md', '相同行\n旧文本 A\n尾行')
			await f.seedCopy('notes/移动端 🌱.md', '相同行\n新文本 B\n尾行')

			await f.view.onOpen()
			await flushMicrotasks(10)
			expect(drawerOpen(f.view)).toBe(true)

			// Pick the conflict in the drawer -> drawer closes, detail shown.
			f.view.contentEl
				.querySelector<HTMLButtonElement>('.ncr-list-item')!
				.click()
			await flushMicrotasks(6)
			expect(drawerOpen(f.view)).toBe(false)

			// Pick right version on hunk-0
			await vi.waitFor(() =>
				expect(findButton(f.view, 'Keep Copy')).toBeDefined(),
			)
			const useCopyBtn = f.view.contentEl.querySelector<HTMLButtonElement>(
				'.ncr-pane-accept-btn--right',
			)!
			useCopyBtn.click()
			await flushMicrotasks(4)
			expect(
				f.view.contentEl.querySelectorAll('.ncr-hunk-resolved'),
			).toHaveLength(1)

			// Open the drawer: the detail pane (and its draft) stays mounted.
			f.view.contentEl
				.querySelector<HTMLButtonElement>('.ncr-list-toggle-btn')!
				.click()
			await flushMicrotasks(4)
			expect(drawerOpen(f.view)).toBe(true)
			expect(
				f.view.contentEl.querySelectorAll('.ncr-hunk-resolved'),
			).toHaveLength(1)

			// Re-tap the SAME conflict item -> drawer closes with the choice intact.
			f.view.contentEl
				.querySelector<HTMLButtonElement>('.ncr-list-item')!
				.click()
			await flushMicrotasks(6)
			expect(drawerOpen(f.view)).toBe(false)
			expect(
				f.view.contentEl.querySelectorAll('.ncr-hunk-resolved'),
			).toHaveLength(1)

			// A persisted layout restore must not close an open drawer...
			f.view.contentEl
				.querySelector<HTMLButtonElement>('.ncr-list-toggle-btn')!
				.click()
			await flushMicrotasks(4)
			await f.view.setState(
				{ targetPath: 'notes/移动端 🌱.md' },
				{ history: false },
			)
			await flushMicrotasks(6)
			expect(drawerOpen(f.view)).toBe(true)

			// ...but an explicit note-icon request does, keeping the draft choices.
			await f.view.setState(
				{ targetPath: 'notes/移动端 🌱.md', reveal: true },
				{ history: false },
			)
			await flushMicrotasks(6)
			expect(drawerOpen(f.view)).toBe(false)
			expect(
				f.view.contentEl.querySelectorAll('.ncr-hunk-resolved'),
			).toHaveLength(1)

			await f.view.onClose()
		} finally {
			Object.defineProperty(window, 'innerWidth', {
				configurable: true,
				value: origInnerWidth,
			})
		}
	})

	it('discards stale scans during mutateSelected and preserves draft choices on unchanged onEndSync', async () => {
		const f = createViewFixture()
		f.seedFile('notes/当前冲突 📘.md', '当前内容 A\n共享')
		const copy = await f.seedCopy('notes/当前冲突 📘.md', '远端副本 B\n共享')
		const markerFile = f.seedFile(
			'notes/延迟扫描 🌱.md',
			'<<<<<<< local\n甲\n=======\n乙\n>>>>>>> remote',
		)

		let resolveDeferredScan!: (value: string) => void
		const baseCachedRead = f.vault.cachedRead
		f.vault.cachedRead = vi.fn((file: TFile) => {
			if (file.path === markerFile.path) {
				return new Promise<string>((resolve) => {
					resolveDeferredScan = resolve
				})
			}
			return baseCachedRead(file)
		})

		await f.view.onOpen()
		await vi.waitFor(() =>
			expect(findButton(f.view, 'Keep Copy')).toBeDefined(),
		)

		let resolveTrash!: () => void
		const baseTrash = f.fileManager.trashFile
		f.fileManager.trashFile = vi.fn(async (file: TFile) => {
			if (file.path === copy.path) {
				await new Promise<void>((resolve) => {
					resolveTrash = resolve
				})
			}
			await baseTrash(file)
		})

		// Start resolving the selected copy while the background marker scan is still in flight.
		findButton(f.view, 'Keep Copy')!.click()
		await vi.waitFor(() => expect(resolveTrash).toBeDefined())

		// The default next item comes first, but an explicit request should win.
		f.seedFile('notes/01 备选 🌿.md', '当前内容')
		await f.seedCopy('notes/01 备选 🌿.md', '副本内容')
		f.seedFile('notes/同步新增 🚀.md', '第一行\n本地\n第三行')
		await f.seedCopy('notes/同步新增 🚀.md', '第一行\n远端\n第三行')
		emitEndSync({ showNotice: false, failedCount: 0, conflictCopyCount: 1 })

		await f.view.setState(
			{ targetPath: 'notes/同步新增 🚀.md', reveal: true },
			{ history: false },
		)

		// Resolve the stale in-flight scan before completing the mutation.
		resolveDeferredScan('<<<<<<< local\n甲\n=======\n乙\n>>>>>>> remote')
		await flushMicrotasks(6)
		// Stale scan must not resurrect notes/延迟扫描 🌱.md yet.
		expect(
			Array.from(f.view.contentEl.querySelectorAll('.ncr-list-item')).map(
				(el) => el.textContent,
			),
		).not.toEqual(expect.arrayContaining([expect.stringContaining('延迟扫描')]))

		// Complete mutation; deferred onEndSync refresh brings in both synced & marker items.
		resolveTrash()
		await vi.waitFor(() =>
			expect(
				f.view.contentEl.querySelector('.ncr-detail-path')?.textContent,
			).toBe('notes/同步新增 🚀.md'),
		)

		// Resolve one hunk on notes/同步新增 🚀.md, then fire onEndSync with unchanged files -> draft stays intact.
		f.view.contentEl
			.querySelector<HTMLButtonElement>('.ncr-pane-accept-btn--right')!
			.click()
		await flushMicrotasks(4)
		expect(
			f.view.contentEl.querySelectorAll('.ncr-hunk-resolved'),
		).toHaveLength(1)

		emitEndSync({ showNotice: false, failedCount: 0, conflictCopyCount: 1 })
		await flushMicrotasks(8)
		expect(
			f.view.contentEl.querySelectorAll('.ncr-hunk-resolved'),
		).toHaveLength(1)

		await f.view.onClose()
	})
})
