import { toUint8Array } from 'js-base64'

const LEGACY_OAUTH_IV_BYTES = 12
const LEGACY_OAUTH_TAG_BYTES = 16
const LEGACY_OBSIDIAN_SSO_KEY = new Uint8Array([
	0x48, 0x61, 0x58, 0x49, 0x43, 0x4b, 0x59, 0x42, 0x75, 0x74, 0x42, 0x45, 0x61,
	0x38, 0x69, 0x75, 0x71, 0x66, 0x73, 0x38, 0x6b, 0x36, 0x65, 0x51, 0x76, 0x6d,
	0x4a, 0x77, 0x54, 0x41, 0x7a, 0x44,
])
const decoder = new TextDecoder()

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
	const copy = new ArrayBuffer(bytes.byteLength)
	new Uint8Array(copy).set(bytes)
	return copy
}

export async function decryptLegacyOAuthResponse(
	raw: string,
): Promise<unknown> {
	const normalized = raw.replace(/\s+/g, '')
	if (
		normalized.length === 0 ||
		normalized.length % 4 !== 0 ||
		!/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)
	) {
		throw new Error('Invalid legacy SSO response')
	}
	const packed = toUint8Array(normalized)
	if (packed.byteLength < LEGACY_OAUTH_IV_BYTES + LEGACY_OAUTH_TAG_BYTES) {
		throw new Error('Invalid legacy SSO response')
	}
	const key = await crypto.subtle.importKey(
		'raw',
		toArrayBuffer(LEGACY_OBSIDIAN_SSO_KEY),
		{ name: 'AES-GCM' },
		false,
		['decrypt'],
	)
	const plaintext = await crypto.subtle.decrypt(
		{
			name: 'AES-GCM',
			iv: toArrayBuffer(packed.slice(0, LEGACY_OAUTH_IV_BYTES)),
			tagLength: 128,
		},
		key,
		toArrayBuffer(packed.slice(LEGACY_OAUTH_IV_BYTES)),
	)
	try {
		return JSON.parse(decoder.decode(plaintext)) as unknown
	} catch {
		throw new Error('Invalid legacy SSO response')
	}
}
