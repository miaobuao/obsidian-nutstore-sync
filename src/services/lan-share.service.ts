import { Platform } from 'obsidian'
import i18n from '~/i18n'
import { LanHelperServer } from '~/lan/helper-server'
import { detectLanNutstoreRoots, resolveLanRootPath } from '~/lan/lan-root'
import { sanitizeLanMountName } from '~/lan/mount-name'
import { getNodeCrypto, getNodeOs } from '~/lan/node-runtime'
import type NutstorePlugin from '~/index'
import logger from '~/utils/logger'

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

export class LanShareService {
	private server: LanHelperServer | null = null
	private runningPort: number | null = null
	private queue: Promise<void> = Promise.resolve()
	lastError: string | null = null

	constructor(private readonly plugin: NutstorePlugin) {}

	get running(): boolean {
		return this.server?.running === true
	}

	async update(): Promise<void> {
		const next = this.queue.then(
			() => this.applyState(),
			() => this.applyState(),
		)
		this.queue = next.catch(() => {})
		await next
	}

	private async stopServer(): Promise<void> {
		const server = this.server
		this.server = null
		this.runningPort = null
		if (server) await server.stop()
	}

	private async applyState(): Promise<void> {
		if (!Platform.isDesktopApp) {
			await this.stopServer()
			this.lastError = null
			return
		}
		const settings = this.plugin.localSettings.lanService
		if (!settings.enabled) {
			await this.stopServer()
			this.lastError = null
			return
		}
		const root = await resolveLanRootPath(settings.rootPath)
		if (!root) {
			await this.stopServer()
			this.lastError = i18n.t(
				'settings.experimental.lanShare.error.rootMissing',
			)
			return
		}
		if (!settings.username || !settings.password) {
			await this.stopServer()
			this.lastError = i18n.t(
				'settings.experimental.lanShare.error.credentialsMissing',
			)
			return
		}
		if (this.server && this.runningPort === settings.port) return
		try {
			if (!this.server) {
				this.server = new LanHelperServer(
					() => this.plugin.localSettings.lanService,
					() => this.getMountName(),
				)
			}
			await this.server.start(settings.port)
			this.runningPort = settings.port
			this.lastError = null
		} catch (error) {
			this.lastError = errorMessage(error)
			this.runningPort = null
			if (this.server) {
				await this.server.stop().catch(() => {})
				this.server = null
			}
			logger.error('[Nutstore LAN Share] failed to start server', error)
		}
	}

	async stop(): Promise<void> {
		await this.update()
	}

	generatePassword(): string {
		return getNodeCrypto().randomBytes(12).toString('base64url')
	}

	getMountName(): string {
		const configured = sanitizeLanMountName(
			this.plugin.localSettings.lanService.mountName,
		)
		if (configured) return configured
		const vaultName = sanitizeLanMountName(this.plugin.app.vault.getName())
		return vaultName || 'vault'
	}

	async detectRoots(): Promise<string[]> {
		if (!Platform.isDesktopApp) return []
		try {
			return await detectLanNutstoreRoots()
		} catch (error) {
			logger.error('[Nutstore LAN Share] failed to detect roots', error)
			return []
		}
	}

	async hasValidRoot(): Promise<boolean> {
		if (!Platform.isDesktopApp) return false
		return (
			(await resolveLanRootPath(
				this.plugin.localSettings.lanService.rootPath,
			)) !== null
		)
	}

	getAddresses(): string[] {
		if (!Platform.isDesktopApp) return []
		try {
			const addresses: string[] = []
			const interfaces = getNodeOs().networkInterfaces()
			const port = this.plugin.localSettings.lanService.port
			for (const items of Object.values(interfaces)) {
				for (const item of items ?? []) {
					if (item.family !== 'IPv4' || item.internal) continue
					addresses.push(`http://${item.address}:${port}/dav`)
				}
			}
			return [...new Set(addresses)]
		} catch {
			return []
		}
	}

	getStatusText(): string {
		if (!Platform.isDesktopApp) {
			return i18n.t('settings.experimental.lanShare.desktopOnly')
		}
		if (this.lastError) {
			return i18n.t('settings.experimental.lanShare.statusFailed', {
				error: this.lastError,
			})
		}
		if (this.running) {
			const addresses = this.getAddresses()
			return addresses.length > 0
				? `${i18n.t('settings.experimental.lanShare.statusRunning')}：${addresses.join('，')}`
				: i18n.t('settings.experimental.lanShare.statusRunning')
		}
		return i18n.t('settings.experimental.lanShare.statusStopped')
	}
}
