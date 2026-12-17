import { describe, expect, it } from 'vitest'
import {
	LEGACY_SSO_CREDENTIALS,
	LEGACY_SSO_RESPONSE,
} from '@test/harness/legacy-sso-fixture'
import { decryptLegacyOAuthResponse } from './legacy-sso'

describe('legacy SSO response migration', () => {
	it('decrypts the 1.6.2 obsidian OAuth response format', async () => {
		await expect(
			decryptLegacyOAuthResponse(LEGACY_SSO_RESPONSE),
		).resolves.toEqual(LEGACY_SSO_CREDENTIALS)
		await expect(
			decryptLegacyOAuthResponse(`${LEGACY_SSO_RESPONSE.slice(0, -4)}AAAA`),
		).rejects.toThrow()
	})

	it('rejects malformed or truncated legacy payloads', async () => {
		await expect(decryptLegacyOAuthResponse('')).rejects.toThrow(
			'Invalid legacy SSO response',
		)
		await expect(decryptLegacyOAuthResponse('not base64!')).rejects.toThrow(
			'Invalid legacy SSO response',
		)
		await expect(
			decryptLegacyOAuthResponse('AAECAwQFBgcICQoL'),
		).rejects.toThrow('Invalid legacy SSO response')
	})
})
