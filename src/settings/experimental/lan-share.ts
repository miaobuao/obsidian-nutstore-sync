import { Notice, Platform, Setting } from 'obsidian'
import i18n from '~/i18n'
import BaseSettings from '~/settings/settings.base'

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

export default class LanShareSettings extends BaseSettings {
	readonly name = () => i18n.t('settings.experimental.lanShare.title')
	readonly showGroupHeading = true

	getSearchTerms() {
		return [
			i18n.t('settings.experimental.lanShare.title'),
			i18n.t('settings.experimental.lanShare.enable.name'),
			i18n.t('settings.experimental.lanShare.rootPath.name'),
			i18n.t('settings.experimental.lanShare.mountName.name'),
			i18n.t('settings.experimental.lanShare.port.name'),
		]
	}

	async display() {
		this.containerEl.empty()
		const service = this.plugin.lanShare
		const settings = this.plugin.localSettings.lanService

		if (!Platform.isDesktopApp) {
			new Setting(this.containerEl)
				.setName(i18n.t('settings.experimental.lanShare.title'))
				.setDesc(i18n.t('settings.experimental.lanShare.desktopOnly'))
			return
		}

		new Setting(this.containerEl)
			.setName(i18n.t('settings.experimental.lanShare.enable.name'))
			.setDesc(i18n.t('settings.experimental.lanShare.enable.desc'))
			.addToggle((toggle) =>
				toggle.setValue(settings.enabled).onChange(async (enabled) => {
					toggle.setDisabled(true)
					try {
						if (enabled) {
							if (!(await service.hasValidRoot())) {
								new Notice(
									i18n.t('settings.experimental.lanShare.error.rootMissing'),
								)
								toggle.setValue(false)
								return
							}
							if (!settings.username.trim()) {
								settings.username = 'nutstore'
							}
							if (!settings.password) {
								settings.password = service.generatePassword()
							}
						}
						settings.enabled = enabled
						await this.plugin.settingsService.saveLocalSettings()
						if (service.lastError) {
							new Notice(
								i18n.t('settings.experimental.lanShare.statusFailed', {
									error: service.lastError,
								}),
							)
						}
					} catch (error) {
						new Notice(errorMessage(error))
						toggle.setValue(settings.enabled)
					} finally {
						toggle.setDisabled(false)
					}
					await this.settings.rerenderIfVisible()
				}),
			)

		new Setting(this.containerEl)
			.setName(i18n.t('settings.experimental.lanShare.status.name'))
			.setDesc(service.getStatusText())

		new Setting(this.containerEl)
			.setName(i18n.t('settings.experimental.lanShare.port.name'))
			.setDesc(i18n.t('settings.experimental.lanShare.port.desc'))
			.addText((text) => {
				text.inputEl.type = 'number'
				text.inputEl.min = '1'
				text.inputEl.max = '65535'
				text.setValue(String(settings.port))
				text.onChange(async (value) => {
					const port = Number(value)
					if (!Number.isInteger(port) || port < 1 || port > 65535) {
						return
					}
					if (settings.port === port) return
					settings.port = port
					await this.plugin.settingsService.saveLocalSettings()
					if (service.lastError) {
						new Notice(
							i18n.t('settings.experimental.lanShare.statusFailed', {
								error: service.lastError,
							}),
						)
					}
					await this.settings.rerenderIfVisible()
				})
			})

		const detected = await service.detectRoots()
		if (detected.length > 0) {
			new Setting(this.containerEl)
				.setName(i18n.t('settings.experimental.lanShare.detected.name'))
				.setDesc(i18n.t('settings.experimental.lanShare.detected.desc'))
				.addDropdown((dropdown) => {
					dropdown.addOption(
						'',
						i18n.t('settings.experimental.lanShare.detected.manual'),
					)
					for (const candidate of detected) {
						dropdown.addOption(candidate, candidate)
					}
					dropdown.setValue(
						detected.includes(settings.rootPath) ? settings.rootPath : '',
					)
					dropdown.onChange(async (value) => {
						if (!value) return
						settings.rootPath = value
						await this.plugin.settingsService.saveLocalSettings()
						await this.settings.rerenderIfVisible()
					})
				})
		}

		new Setting(this.containerEl)
			.setName(i18n.t('settings.experimental.lanShare.rootPath.name'))
			.setDesc(i18n.t('settings.experimental.lanShare.rootPath.desc'))
			.addText((text) => {
				text
					.setPlaceholder(
						i18n.t('settings.experimental.lanShare.rootPath.placeholder'),
					)
					.setValue(settings.rootPath)
				text.inputEl.addEventListener('blur', () => {
					void (async () => {
						const value = text.getValue().trim()
						if (value === settings.rootPath) return
						settings.rootPath = value
						await this.plugin.settingsService.saveLocalSettings()
						await this.settings.rerenderIfVisible()
					})()
				})
			})

		new Setting(this.containerEl)
			.setName(i18n.t('settings.experimental.lanShare.mountName.name'))
			.setDesc(
				i18n.t('settings.experimental.lanShare.mountName.desc', {
					name: this.plugin.app.vault.getName(),
				}),
			)
			.addText((text) => {
				text
					.setPlaceholder(
						i18n.t('settings.experimental.lanShare.mountName.placeholder'),
					)
					.setValue(settings.mountName)
				text.inputEl.addEventListener('blur', () => {
					void (async () => {
						const value = text.getValue().trim()
						if (value === settings.mountName) return
						settings.mountName = value
						await this.plugin.settingsService.saveLocalSettings()
						await this.settings.rerenderIfVisible()
					})()
				})
			})

		new Setting(this.containerEl)
			.setName(i18n.t('settings.experimental.lanShare.username.name'))
			.setDesc(i18n.t('settings.experimental.lanShare.username.desc'))
			.addText((text) =>
				text.setValue(settings.username).onChange(async (value) => {
					settings.username = value
					await this.plugin.settingsService.saveLocalSettings()
				}),
			)

		new Setting(this.containerEl)
			.setName(i18n.t('settings.experimental.lanShare.password.name'))
			.setDesc(i18n.t('settings.experimental.lanShare.password.desc'))
			.addText((text) => {
				text.inputEl.type = 'password'
				text.setValue(settings.password)
				text.onChange(async (value) => {
					settings.password = value
					await this.plugin.settingsService.saveLocalSettings()
				})
			})

		const addresses = service.getAddresses()
		new Setting(this.containerEl)
			.setName(i18n.t('settings.experimental.lanShare.baseUrl.name'))
			.setDesc(
				addresses.length > 0
					? addresses.join('，')
					: i18n.t('settings.experimental.lanShare.baseUrl.fallback', {
							port: settings.port,
						}),
			)
	}
}
