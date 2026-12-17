import {
	createAuthSession,
	exchangeAuthToken,
	extractCallbackToken,
	type CallbackInput,
	type WebDavCredentials,
} from '@nutstore/sso-js'
import { join } from 'path-browserify'
import { obsidianFetch } from '~/ai/transport/obsidian-fetch'
import { DEFAULT_NS_SSO_ENDPOINT } from '~/consts'
import { emitSsoReceive } from '~/events/sso-receive'
import { guardAppIO, guardIO } from '~/modules/guard-io'
import type { ModuleScope } from '~/modules/lifecycle'
import { createEncryptedLocalState } from '~/storage/local-crypto'
import { getLocalStateDir } from '~/storage/local-state'
import { isAbortError } from '~/utils/abort'
import { AsyncMutex } from '~/utils/async-lock'
import logger from '~/utils/logger'
import { BaseService } from './service.interface'
import type NutstorePlugin from '..'

const WEBDAV_SSO_APP = 'obsidian'
const PENDING_SSO_FILE = 'webdav-sso-pending.json'

interface PendingWebDavSsoSession {
	verifier: string
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === 'string' && value.trim().length > 0
}

function isPendingWebDavSsoSession(
	value: unknown,
): value is PendingWebDavSsoSession {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		return false
	}
	return isNonEmptyString((value as Record<string, unknown>).verifier)
}

export function normalizeWebDavCredentials(
	value: unknown,
): WebDavCredentials | undefined {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		return undefined
	}
	const record = value as Record<string, unknown>
	if (
		!isNonEmptyString(record.username) ||
		!isNonEmptyString(record.userid) ||
		!isNonEmptyString(record.access_token)
	) {
		return undefined
	}
	return {
		username: record.username,
		userid: record.userid,
		access_token: record.access_token,
	}
}

export default class WebDavSsoService extends BaseService {
	private readonly callbackMutex = new AsyncMutex()

	constructor(private readonly plugin: NutstorePlugin) {
		super()
	}

	async startLogin(scope: ModuleScope): Promise<string> {
		scope.check()
		const session = await scope.wait(
			createAuthSession({
				app: WEBDAV_SSO_APP,
				endpoint: DEFAULT_NS_SSO_ENDPOINT,
			}),
		)
		await this.createPendingState(scope).write({
			verifier: session.verifier,
		})
		scope.check()
		return session.url
	}

	async completeCallback(
		input: CallbackInput,
		scope: ModuleScope,
	): Promise<WebDavCredentials> {
		return this.callbackMutex.runExclusive(async () => {
			scope.check()
			const token = extractCallbackToken(input)
			if (!token) {
				throw new Error('Missing SSO callback token.')
			}

			const pendingState = this.createPendingState(scope)
			const { value: pending } = await pendingState.read()
			if (!pending) {
				throw new Error('Missing pending SSO session verifier.')
			}

			const credentials = await scope.wait(
				exchangeAuthToken({
					token,
					verifier: pending.verifier,
					endpoint: DEFAULT_NS_SSO_ENDPOINT,
					fetcher: this.createFetcher(scope),
					signal: scope.signal,
				}),
			)
			const normalized = normalizeWebDavCredentials(credentials)
			if (!normalized) {
				throw new Error('Invalid SSO exchange response.')
			}

			scope.check()
			this.plugin.localSettings.ssoCredentials = normalized
			await this.plugin.settingsService.saveLocalSettings()

			await this.clearMatchingPendingSession(pending.verifier, scope)
			if (!scope.signal.aborted) {
				emitSsoReceive()
			}
			return normalized
		})
	}

	async logout(scope?: ModuleScope): Promise<void> {
		scope?.check()
		delete this.plugin.localSettings.ssoCredentials
		await this.plugin.settingsService.saveLocalSettings()
		await this.clearPendingSession(scope)
	}

	private createPendingState(scope?: ModuleScope) {
		const app = scope
			? guardAppIO(this.plugin.app, scope.check, scope.track)
			: this.plugin.app
		return createEncryptedLocalState(
			app,
			join(getLocalStateDir(app.vault.configDir), PENDING_SSO_FILE),
			isPendingWebDavSsoSession,
		)
	}

	private createFetcher(scope: ModuleScope): typeof fetch {
		return (input, init) => {
			scope.check()
			return scope
				.wait(obsidianFetch(input, { ...init, signal: scope.signal }))
				.then((response) => guardIO(response, scope.check))
		}
	}

	private async clearMatchingPendingSession(
		verifier: string,
		scope: ModuleScope,
	) {
		if (scope.signal.aborted) return
		try {
			const pendingState = this.createPendingState(scope)
			const { value } = await pendingState.read()
			if (value?.verifier === verifier) {
				await pendingState.clear()
			}
		} catch (error) {
			if (!scope.signal.aborted && !isAbortError(error)) {
				logger.error(error)
			}
		}
	}

	private async clearPendingSession(scope?: ModuleScope) {
		if (scope?.signal.aborted) return
		try {
			await this.createPendingState(scope).clear()
		} catch (error) {
			if (!scope?.signal.aborted && !isAbortError(error)) {
				logger.error(error)
			}
		}
	}
}
