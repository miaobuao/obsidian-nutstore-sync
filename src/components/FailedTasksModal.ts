import { App, Modal, Setting } from 'obsidian'
import i18n from '~/i18n'
import type { SyncTaskRecord } from '~/services/progress.service'
import { addClassTokens, removeClassTokens } from '~/utils/class-tokens'
import { formatTaskDisplayPath, getTaskLabel } from '~/utils/get-task-name'
import { compileFilterRules, type FilterPathTarget } from '~/utils/glob-match'
import {
	applyIgnoreButtonState,
	areTargetsExcluded,
	executeIgnoreTargets,
	getTaskIgnoreTargets,
	type SyncFilterRuleController,
} from './sync-filter-ignore'

interface FailedTaskRowState {
	targets: FilterPathTarget[]
	button: HTMLButtonElement
	pending: boolean
}

/** The failed tasks of a run, as recorded in its snapshot. */
export default class FailedTasksModal extends Modal {
	private isOpen = false
	private rowStates: FailedTaskRowState[] = []

	constructor(
		app: App,
		private failedTasks: readonly SyncTaskRecord[],
		private filterController: SyncFilterRuleController,
	) {
		super(app)
	}

	onOpen() {
		this.isOpen = true
		this.rowStates = []
		addClassTokens(this.modalEl, 'failed-tasks-modal', 'mod-lg')
		this.setTitle(i18n.t('failedTasks.title'))

		const { contentEl } = this
		contentEl.empty()

		contentEl.createEl('p', {
			cls: 'failed-tasks-intro',
			text: i18n.t('failedTasks.instruction'),
		})

		const tableContainer = contentEl.createDiv({
			cls: 'failed-tasks-table-wrap',
		})
		const table = tableContainer.createEl('table', {
			cls: 'failed-tasks-table',
		})

		const thead = table.createEl('thead')
		const headerRow = thead.createEl('tr')
		headerRow.createEl('th', {
			cls: 'failed-tasks-task-col',
			text: i18n.t('failedTasks.taskName'),
		})
		headerRow.createEl('th', {
			cls: 'failed-tasks-path-col',
			text: i18n.t('failedTasks.localPath'),
		})
		headerRow.createEl('th', {
			cls: 'failed-tasks-error-col',
			text: i18n.t('failedTasks.errorMessage'),
		})
		headerRow.createEl('th', {
			cls: 'failed-tasks-action-col',
			text: i18n.t('failedTasks.action'),
		})

		const tbody = table.createEl('tbody')
		this.failedTasks.forEach((task) => {
			const row = tbody.createEl('tr')
			row.createEl('td', {
				cls: 'failed-tasks-task-col',
				text: getTaskLabel(task),
			})
			row.createEl('td', {
				cls: 'failed-tasks-path-col',
				text: formatTaskDisplayPath(task),
			})
			row.createEl('td', {
				cls: 'failed-tasks-error-col',
				text: task.error ?? '',
			})

			const actionCell = row.createEl('td', {
				cls: 'failed-tasks-action-col',
			})
			const button = actionCell.createEl('button', {
				cls: 'ns-sync-ignore-btn',
				attr: { type: 'button' },
			})
			const state: FailedTaskRowState = {
				targets: getTaskIgnoreTargets(task),
				button,
				pending: false,
			}
			button.addEventListener('click', () => {
				void this.handleIgnoreClick(task, state)
			})
			this.rowStates.push(state)
		})

		this.refreshRowButtons()

		new Setting(contentEl)
			.setClass('failed-tasks-actions')
			.addButton((button) => {
				button
					.setButtonText(i18n.t('failedTasks.close'))
					.setCta()
					.onClick(() => this.close())
			})
	}

	private refreshRowButtons() {
		const compiled = compileFilterRules(this.filterController.getRules())
		for (const row of this.rowStates) {
			applyIgnoreButtonState(row.button, {
				ignored: areTargetsExcluded(row.targets, compiled),
				pending: row.pending,
				disabled: row.targets.length === 0,
			})
		}
	}

	private async handleIgnoreClick(
		task: SyncTaskRecord,
		row: FailedTaskRowState,
	): Promise<void> {
		if (row.pending || row.button.disabled || row.targets.length === 0) {
			return
		}
		row.pending = true
		row.button.disabled = true
		try {
			await executeIgnoreTargets(
				this.filterController,
				row.targets,
				formatTaskDisplayPath(task),
			)
		} finally {
			row.pending = false
			if (this.isOpen) {
				this.refreshRowButtons()
			}
		}
	}

	onClose() {
		this.isOpen = false
		this.rowStates = []
		removeClassTokens(this.modalEl, 'failed-tasks-modal', 'mod-lg')
		const { contentEl } = this
		contentEl.empty()
	}
}
