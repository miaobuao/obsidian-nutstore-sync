// @vitest-environment jsdom
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from 'vitest'
import i18n from '~/i18n'
import {
	mountScanIssueList,
	type ScanIssueListController,
	type ScanIssueRow,
} from './index'

const savedDescriptors = new Map<string, PropertyDescriptor | undefined>()
let originalResizeObserver: typeof ResizeObserver | undefined
const controllers: ScanIssueListController[] = []
const containers: HTMLElement[] = []

beforeAll(() => {
	for (const [name, value] of [
		['clientHeight', 400],
		['clientWidth', 600],
		['offsetHeight', 72],
	] as const) {
		savedDescriptors.set(
			name,
			Object.getOwnPropertyDescriptor(HTMLElement.prototype, name),
		)
		Object.defineProperty(HTMLElement.prototype, name, {
			configurable: true,
			get: () => value,
		})
	}
	originalResizeObserver = globalThis.ResizeObserver
	vi.stubGlobal(
		'ResizeObserver',
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	)
})

afterAll(() => {
	for (const [name, desc] of savedDescriptors.entries()) {
		if (desc) {
			Object.defineProperty(HTMLElement.prototype, name, desc)
		} else {
			delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name]
		}
	}
	if (originalResizeObserver) {
		vi.stubGlobal('ResizeObserver', originalResizeObserver)
	} else {
		vi.unstubAllGlobals()
	}
})

afterEach(async () => {
	controllers.splice(0).forEach((c) => c.destroy())
	containers.splice(0).forEach((el) => el.remove())
	await i18n.changeLanguage('en')
})

function makeRow(patch: Partial<ScanIssueRow> = {}): ScanIssueRow {
	return {
		key: 'list:目录 🌱/章节',
		path: '目录 🌱/章节',
		step: i18n.t('scanIssues.operations.list'),
		cause: 'Unavailable 暂不可用',
		canIgnore: true,
		ignored: false,
		pending: false,
		...patch,
	}
}

function renderList(
	items: ScanIssueRow[],
	onIgnore?: (row: ScanIssueRow) => void,
) {
	const container = document.createElement('div')
	document.body.appendChild(container)
	containers.push(container)
	const controller = mountScanIssueList(container, { items, onIgnore })
	controllers.push(controller)
	return { container, controller }
}

describe('ScanIssueList', () => {
	it.each(['zh', 'en'])(
		'renders ignore buttons per card and updates reactive states in %s',
		async (language) => {
			await i18n.changeLanguage(language)
			const onIgnore = vi.fn()
			const first = makeRow()
			const hidden = makeRow({
				key: 'list:',
				path: '',
				canIgnore: false,
			})
			const { container, controller } = renderList([first, hidden], onIgnore)

			const cards = Array.from(container.querySelectorAll('.scan-issues-item'))
			expect(cards).toHaveLength(2)
			expect(cards[0].querySelector('.scan-issues-body')).not.toBeNull()
			expect(cards[1].querySelector('button')).toBeNull()

			const button = cards[0].querySelector<HTMLButtonElement>(
				'button.ns-sync-ignore-btn.scan-issues-ignore-btn',
			)!
			expect(button.textContent).toBe(i18n.t('failedTasks.ignore'))
			expect(button.disabled).toBe(false)
			expect(button.hasAttribute('data-ignored')).toBe(false)

			button.click()
			expect(onIgnore).toHaveBeenCalledWith(first)

			controller.update({
				items: [makeRow({ pending: true }), hidden],
				onIgnore,
			})
			expect(button.disabled).toBe(true)
			expect(button.hasAttribute('data-ignored')).toBe(false)

			controller.update({
				items: [makeRow({ ignored: true }), hidden],
				onIgnore,
			})
			expect(button.disabled).toBe(true)
			expect(button.getAttribute('data-ignored')).toBe('true')
			expect(button.textContent).toBe(i18n.t('failedTasks.ignored'))
		},
	)
})
