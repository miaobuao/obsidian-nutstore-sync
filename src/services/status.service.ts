import { Notice } from 'obsidian'
import i18n from '../i18n'
import NutstorePlugin from '../index'
import { formatRelativeTime } from '../utils/format-relative-time'
import { BaseService } from './service.interface'

export class StatusService extends BaseService {
	private syncStatusBar?: HTMLElement
	private updateInterval?: number

	constructor(private plugin: NutstorePlugin) {
		super()
	}

	override onload(): void {
		this.syncStatusBar ??= this.plugin.addStatusBarItem()
	}

	public updateSyncStatus(status: {
		text: string
		showNotice?: boolean
	}): void {
		this.stopTimeUpdates()
		this.syncStatusBar?.setText(status.text)
		if (status.showNotice) new Notice(status.text)
	}

	public setLastSyncTime(timestamp: number, failedCount = 0): void {
		this.stopTimeUpdates()
		const update = () => {
			const text =
				failedCount > 0
					? i18n.t('sync.completeWithFailed', { failedCount })
					: i18n.t('sync.complete')
			this.syncStatusBar?.setText(
				Date.now() - timestamp < 60_000
					? text
					: `${text} (${formatRelativeTime(timestamp)})`,
			)
		}
		update()
		this.updateInterval = window.setInterval(update, 60_000)
	}

	private stopTimeUpdates(): void {
		if (this.updateInterval !== undefined)
			window.clearInterval(this.updateInterval)
		this.updateInterval = undefined
	}

	override onunload(): void {
		this.stopTimeUpdates()
		this.syncStatusBar?.remove()
		this.syncStatusBar = undefined
	}
}
