import { createClient, WebDAVClient } from 'webdav'
import NutstorePlugin from '../index'
import { getNutstoreDavEndpoint } from '../utils/nutstore-endpoints'
import { createRateLimitedWebDAVClient } from '../utils/rate-limited-client'
import { BaseService } from './service.interface'

export class WebDAVService extends BaseService {
	constructor(private plugin: NutstorePlugin) {
		super()
	}

	async createWebDAVClient(
		check: () => void = () => {},
		connection = this.plugin.getConnectionSnapshot(),
	): Promise<WebDAVClient> {
		const scope = this.plugin.sync.lifecycle.scope
		const davEndpoint = getNutstoreDavEndpoint(connection)
		let client: WebDAVClient
		if (connection.loginMode === 'manual') {
			client = createClient(davEndpoint, {
				username: connection.account,
				password: connection.credential,
			})
		} else {
			const oauth = await this.plugin.getDecryptedOAuthInfo(connection)
			client = createClient(davEndpoint, {
				username: oauth.username,
				password: oauth.access_token,
			})
		}
		scope.check()
		return createRateLimitedWebDAVClient(client, () => {
			scope.check()
			check()
		})
	}

	async checkWebDAVConnection(): Promise<{ error?: Error; success: boolean }> {
		try {
			const client = await this.createWebDAVClient()
			return { success: await client.exists('/') }
		} catch (error) {
			const normalizedError =
				error instanceof Error ? error : new Error(String(error))
			return {
				error: normalizedError,
				success: false,
			}
		}
	}
}
