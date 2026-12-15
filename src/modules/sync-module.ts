import { Notice } from 'obsidian'
import type NutstorePlugin from '~/index'
import i18n from '~/i18n'
import { emitCancelSync, emitStopGc } from '~/events'
import { SyncStartMode } from '~/sync'
import SyncExecutorService from '~/services/sync-executor.service'
import WebDavSsoService from '~/services/webdav-sso.service'
import { WebDAVService } from '~/services/webdav.service'
import GcService from '~/services/gc.service'
import ScheduledSyncService from '~/services/scheduled-sync.service'
import RealtimeSyncService from '~/services/realtime-sync.service'
import EventsService from '~/services/events.service'
import ConflictActionService from '~/services/conflict-action.service'
import { ProgressService } from '~/services/progress.service'
import { StatusService } from '~/services/status.service'
import { SyncRibbonManager } from '~/components/SyncRibbonManager'
import SyncConfirmModal from '~/components/SyncConfirmModal'
import type { SyncSelection } from '~/settings'
import ConflictResolverView, {
	clearConflictResolverOpen,
	CONFLICT_RESOLVER_VIEW_TYPE,
	prepareConflictResolverOpen,
} from '~/views/conflict-resolver.view'
import { ModuleLifecycle, type ModuleScope } from './lifecycle'

/** Owns synchronization, its triggers and its presentation for one plugin. */
export class SyncModule {
	readonly executor: SyncExecutorService
	readonly webdav: WebDAVService
	readonly sso: WebDavSsoService
	readonly gc: GcService
	readonly scheduled: ScheduledSyncService
	readonly realtime: RealtimeSyncService
	readonly events: EventsService
	readonly progress: ProgressService
	readonly status: StatusService
	readonly ribbon: SyncRibbonManager
	readonly conflictActions: ConflictActionService
	readonly lifecycle = new ModuleLifecycle(
		(scope) => this.start(scope),
		() => this.stop(),
	)

	constructor(private readonly plugin: NutstorePlugin) {
		this.executor = new SyncExecutorService(plugin)
		this.webdav = new WebDAVService(plugin)
		this.sso = new WebDavSsoService(plugin)
		this.gc = new GcService(plugin)
		this.scheduled = new ScheduledSyncService(plugin, this.executor)
		this.realtime = new RealtimeSyncService(plugin, this.executor)
		this.events = new EventsService(plugin)
		this.progress = new ProgressService(plugin)
		this.status = new StatusService(plugin)
		this.ribbon = new SyncRibbonManager(plugin)
		this.conflictActions = new ConflictActionService(plugin)
	}

	registerViews() {
		this.plugin.registerView(
			CONFLICT_RESOLVER_VIEW_TYPE,
			(leaf) => new ConflictResolverView(leaf, this.plugin),
		)
	}

	private start(scope: ModuleScope) {
		for (const service of [
			this.events,
			this.progress,
			this.status,
			this.ribbon,
			this.realtime,
			this.conflictActions,
		]) {
			service.onload()
			scope.register(() => service.onunload())
		}
		this.plugin.addCommand({
			id: 'start-sync',
			name: i18n.t('sync.startButton'),
			icon: 'refresh-cw',
			checkCallback: (checking) => {
				if (scope.signal.aborted || this.executor.isRunning()) return false
				if (!checking) this.requestSync()
				return true
			},
		})
		this.plugin.addCommand({
			id: 'stop-sync',
			name: i18n.t('sync.stopButton'),
			icon: 'x-circle',
			checkCallback: (checking) => {
				if (scope.signal.aborted || !this.executor.isRunning()) return false
				if (!checking) emitCancelSync()
				return true
			},
		})
		this.plugin.addCommand({
			id: 'show-sync-progress',
			name: i18n.t('sync.showProgressButton'),
			icon: 'activity',
			checkCallback: (checking) => {
				if (scope.signal.aborted) return false
				if (!checking) this.progress.showProgressModal()
				return true
			},
		})
		this.plugin.addCommand({
			id: 'open-conflict-resolver',
			name: i18n.t('conflictResolver.openCommand'),
			icon: 'git-merge',
			checkCallback: (checking) => {
				if (scope.signal.aborted) return false
				if (!checking) void this.openConflictResolver()
				return true
			},
		})
		scope.register(() => {
			for (const id of [
				'start-sync',
				'stop-sync',
				'show-sync-progress',
				'open-conflict-resolver',
			])
				this.plugin.removeCommand(id)
		})
		void this.scheduled.start()
		scope.register(() => this.scheduled.onunload())
	}

	private async stop() {
		for (const leaf of this.plugin.app.workspace.getLeavesOfType(
			CONFLICT_RESOLVER_VIEW_TYPE,
		)) {
			leaf.detach()
		}
		emitCancelSync()
		emitStopGc()
		await this.executor.stop()
		await this.gc.waitUntilIdle()
		this.plugin.toggleSyncUI(false)
	}

	async openConflictResolver(targetPath?: string) {
		if (!this.lifecycle.active) return
		const scope = this.lifecycle.scope
		const workspace = this.plugin.app.workspace
		const existing = workspace.getLeavesOfType(CONFLICT_RESOLVER_VIEW_TYPE)
		const leaf = existing[0] ?? workspace.getLeaf('tab')
		if (!leaf) return
		for (const previous of existing) {
			if (previous !== leaf) previous.detach()
		}
		if (targetPath && !(leaf.view instanceof ConflictResolverView)) {
			// A new view cannot read this intent from `setState` before its first
			// render, so hand it over for `onOpen` to consume.
			prepareConflictResolverOpen(leaf, targetPath)
		}
		try {
			await leaf.setViewState({
				type: CONFLICT_RESOLVER_VIEW_TYPE,
				// `reveal` tells the view this is an explicit request to show a
				// conflict, unlike persisted layout state.
				state: targetPath ? { targetPath, reveal: true } : {},
				active: true,
			})
		} finally {
			clearConflictResolverOpen(leaf)
		}
		if (scope.signal.aborted) {
			leaf.detach()
			return
		}
		void workspace.revealLeaf(leaf)
	}

	/** Commands and ribbon share confirmation, account checks and execution. */
	requestSync() {
		if (!this.lifecycle.active) return
		if (this.executor.isRunning()) {
			this.progress.showProgressModal()
			return
		}
		const scope = this.lifecycle.scope
		if (!this.plugin.isAccountConfigured()) {
			new Notice(i18n.t('sync.error.accountNotConfigured'))
			this.plugin.app.setting?.open()
			this.plugin.app.setting?.openTabById(this.plugin.manifest.id)
			return
		}
		const run = (selection: Partial<SyncSelection> = {}) => {
			if (!scope.signal.aborted)
				void this.executor.executeSync({
					mode: SyncStartMode.MANUAL_SYNC,
					...selection,
				})
		}
		if (this.plugin.settings.confirmBeforeSync) {
			scope
				.ownModal(
					new SyncConfirmModal(
						this.plugin.app,
						this.plugin.settings,
						this.plugin.localSettings,
						run,
					),
				)
				.open()
		} else run()
	}
}
