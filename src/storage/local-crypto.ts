import { fromUint8Array, toUint8Array } from 'js-base64'
import { join } from 'path-browserify'
import { getIOIdentity } from '~/modules/guard-io'
import { AsyncMutex } from '~/utils/async-lock'
import {
	getLocalStateDir,
	getLocalStatePathScope,
	LocalState,
	type LocalStateHost,
} from './local-state'

const ENVELOPE_FORMAT = 'nutstore-sync-aead'
const ENVELOPE_VERSION = 1
const KEY_LOCATOR_VERSION = 1
const KEY_LOCATOR_FILE = 'key-id.json'
const SECRET_PREFIX = 'nutstore-sync-local-'
const KEY_ID_BYTES = 16
const KEY_BYTES = 32
const IV_BYTES = 12
const TAG_BYTES = 16
const BINARY_MAGIC = new Uint8Array([0x4e, 0x53, 0x41, 0x45])
const KEY_ID_PATTERN = /^[0-9a-f]{32}$/
const encoder = new TextEncoder()
const decoder = new TextDecoder()

type CipherPayloadKind = 'text' | 'binary'

interface KeyLocator {
	version: typeof KEY_LOCATOR_VERSION
	keyId: string
}

interface TextEnvelope {
	format: typeof ENVELOPE_FORMAT
	version: typeof ENVELOPE_VERSION
	keyId: string
	scope: string
	iv: string
	ciphertext: string
}

interface ActiveKey {
	keyId: string
	key: CryptoKey
}

interface CachedKey {
	secret: string
	key: Promise<CryptoKey>
}

const keyLocks = new WeakMap<object, AsyncMutex>()
const ciphers = new WeakMap<object, LocalVaultCipher>()

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isKeyLocator(value: unknown): value is KeyLocator {
	return (
		isRecord(value) &&
		value.version === KEY_LOCATOR_VERSION &&
		typeof value.keyId === 'string' &&
		KEY_ID_PATTERN.test(value.keyId)
	)
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
	const copy = new ArrayBuffer(bytes.byteLength)
	new Uint8Array(copy).set(bytes)
	return copy
}

function bytesToHex(bytes: Uint8Array) {
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join(
		'',
	)
}

function hexToBytes(hex: string) {
	const bytes = new Uint8Array(hex.length / 2)
	for (let index = 0; index < bytes.length; index++) {
		bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16)
	}
	return bytes
}

function randomBytes(length: number) {
	return crypto.getRandomValues(new Uint8Array(length))
}

function validateKeyId(keyId: string) {
	if (!KEY_ID_PATTERN.test(keyId)) {
		throw new Error('Invalid local encryption key id')
	}
	return keyId
}

function secretIdForKey(keyId: string) {
	return `${SECRET_PREFIX}${validateKeyId(keyId)}`
}

function decodeKey(secret: string) {
	const bytes = toUint8Array(secret)
	if (bytes.byteLength !== KEY_BYTES) {
		throw new Error('Invalid local encryption key')
	}
	return bytes
}

function additionalData(scope: string, kind: CipherPayloadKind, keyId: string) {
	return encoder.encode(
		`${ENVELOPE_FORMAT}\n${ENVELOPE_VERSION}\n${kind}\n${keyId}\n${scope}`,
	)
}

function parseTextEnvelope(raw: string): TextEnvelope {
	let parsed: unknown
	try {
		parsed = JSON.parse(raw)
	} catch {
		throw new Error('Invalid encrypted local state')
	}
	if (
		!isRecord(parsed) ||
		parsed.format !== ENVELOPE_FORMAT ||
		parsed.version !== ENVELOPE_VERSION ||
		typeof parsed.keyId !== 'string' ||
		typeof parsed.scope !== 'string' ||
		typeof parsed.iv !== 'string' ||
		typeof parsed.ciphertext !== 'string'
	) {
		throw new Error('Invalid encrypted local state')
	}
	validateKeyId(parsed.keyId)
	return {
		format: ENVELOPE_FORMAT,
		version: ENVELOPE_VERSION,
		keyId: parsed.keyId,
		scope: parsed.scope,
		iv: parsed.iv,
		ciphertext: parsed.ciphertext,
	}
}

function getKeyLock(host: LocalStateHost) {
	const identity = getIOIdentity(host.vault.adapter)
	let lock = keyLocks.get(identity)
	if (!lock) {
		lock = new AsyncMutex()
		keyLocks.set(identity, lock)
	}
	return lock
}

export class LocalVaultCipher {
	private readonly locator: LocalState<KeyLocator>
	private activeKeyId?: string
	private readonly keys = new Map<string, CachedKey>()

	constructor(private readonly host: LocalStateHost) {
		this.locator = new LocalState(
			host.vault,
			join(getLocalStateDir(host.vault.configDir), KEY_LOCATOR_FILE),
			isKeyLocator,
		)
	}

	async encryptText(scope: string, plaintext: string) {
		const payload = await this.encryptPayload(
			scope,
			'text',
			toArrayBuffer(encoder.encode(plaintext)),
		)
		const envelope: TextEnvelope = {
			format: ENVELOPE_FORMAT,
			version: ENVELOPE_VERSION,
			keyId: payload.keyId,
			scope,
			iv: fromUint8Array(payload.iv, true),
			ciphertext: fromUint8Array(payload.ciphertext, true),
		}
		return JSON.stringify(envelope)
	}

	async decryptText(scope: string, raw: string) {
		const envelope = parseTextEnvelope(raw)
		if (envelope.scope !== scope) {
			throw new Error('Encrypted local state scope mismatch')
		}
		const plaintext = await this.decryptPayload(
			scope,
			'text',
			envelope.keyId,
			toUint8Array(envelope.iv),
			toUint8Array(envelope.ciphertext),
		)
		return decoder.decode(plaintext)
	}

	async encryptBinary(scope: string, plaintext: ArrayBuffer) {
		const payload = await this.encryptPayload(scope, 'binary', plaintext)
		const keyId = hexToBytes(payload.keyId)
		const headerLength = BINARY_MAGIC.byteLength + 1 + KEY_ID_BYTES + IV_BYTES
		const output = new Uint8Array(headerLength + payload.ciphertext.byteLength)
		output.set(BINARY_MAGIC, 0)
		output[BINARY_MAGIC.byteLength] = ENVELOPE_VERSION
		output.set(keyId, BINARY_MAGIC.byteLength + 1)
		output.set(payload.iv, BINARY_MAGIC.byteLength + 1 + KEY_ID_BYTES)
		output.set(payload.ciphertext, headerLength)
		return toArrayBuffer(output)
	}

	async decryptBinary(scope: string, stored: ArrayBuffer) {
		const bytes = new Uint8Array(stored)
		const headerLength = BINARY_MAGIC.byteLength + 1 + KEY_ID_BYTES + IV_BYTES
		if (
			bytes.byteLength < headerLength + TAG_BYTES ||
			BINARY_MAGIC.some((byte, index) => bytes[index] !== byte) ||
			bytes[BINARY_MAGIC.byteLength] !== ENVELOPE_VERSION
		) {
			throw new Error('Invalid encrypted local state')
		}
		const keyIdOffset = BINARY_MAGIC.byteLength + 1
		const keyId = bytesToHex(
			bytes.slice(keyIdOffset, keyIdOffset + KEY_ID_BYTES),
		)
		const ivOffset = keyIdOffset + KEY_ID_BYTES
		return await this.decryptPayload(
			scope,
			'binary',
			keyId,
			bytes.slice(ivOffset, ivOffset + IV_BYTES),
			bytes.slice(headerLength),
		)
	}

	private async encryptPayload(
		scope: string,
		kind: CipherPayloadKind,
		plaintext: ArrayBuffer,
	) {
		const activeKey = await this.getActiveKey()
		const iv = randomBytes(IV_BYTES)
		const ciphertext = new Uint8Array(
			await crypto.subtle.encrypt(
				{
					name: 'AES-GCM',
					iv,
					additionalData: additionalData(scope, kind, activeKey.keyId),
					tagLength: 128,
				},
				activeKey.key,
				plaintext,
			),
		)
		return { keyId: activeKey.keyId, iv, ciphertext }
	}

	private async decryptPayload(
		scope: string,
		kind: CipherPayloadKind,
		keyId: string,
		iv: Uint8Array,
		ciphertext: Uint8Array,
	) {
		if (iv.byteLength !== IV_BYTES || ciphertext.byteLength < TAG_BYTES) {
			throw new Error('Invalid encrypted local state')
		}
		const key = await this.getKeyById(keyId)
		return await crypto.subtle.decrypt(
			{
				name: 'AES-GCM',
				iv: toArrayBuffer(iv),
				additionalData: additionalData(scope, kind, keyId),
				tagLength: 128,
			},
			key,
			toArrayBuffer(ciphertext),
		)
	}

	private getActiveKey(): Promise<ActiveKey> {
		const activeKeyId = this.activeKeyId
		if (activeKeyId) {
			return this.getKeyById(activeKeyId).then((key) => ({
				keyId: activeKeyId,
				key,
			}))
		}
		return getKeyLock(this.host).runExclusive(async () => {
			if (this.activeKeyId) {
				return {
					keyId: this.activeKeyId,
					key: await this.getKeyById(this.activeKeyId),
				}
			}
			const snapshot = await this.locator.read()
			if (snapshot.damaged) {
				throw new Error('Invalid local encryption key locator')
			}
			if (snapshot.value) {
				const key = await this.getKeyById(snapshot.value.keyId)
				this.activeKeyId = snapshot.value.keyId
				return { keyId: snapshot.value.keyId, key }
			}
			const created = await this.createActiveKey()
			this.activeKeyId = created.keyId
			return created
		})
	}

	private async createActiveKey(): Promise<ActiveKey> {
		const keyId = bytesToHex(randomBytes(KEY_ID_BYTES))
		const rawKey = randomBytes(KEY_BYTES)
		const secret = fromUint8Array(rawKey, true)
		const secretId = secretIdForKey(keyId)
		this.host.secretStorage.setSecret(secretId, secret)
		if (this.host.secretStorage.getSecret(secretId) !== secret) {
			throw new Error('Local encryption key did not persist')
		}
		const key = await this.importKey(rawKey)
		this.keys.set(keyId, { secret, key: Promise.resolve(key) })
		await this.locator.write({ version: KEY_LOCATOR_VERSION, keyId })
		return { keyId, key }
	}

	private async getKeyById(keyId: string) {
		const validatedKeyId = validateKeyId(keyId)
		const stored = this.host.secretStorage.getSecret(
			secretIdForKey(validatedKeyId),
		)
		if (stored === null) {
			this.keys.delete(validatedKeyId)
			throw new Error('Local encryption key is unavailable')
		}
		const cached = this.keys.get(validatedKeyId)
		if (cached?.secret === stored) {
			try {
				return await cached.key
			} catch (error) {
				if (this.keys.get(validatedKeyId) === cached) {
					this.keys.delete(validatedKeyId)
				}
				throw error
			}
		}
		const pending = this.importKey(decodeKey(stored))
		const entry: CachedKey = { secret: stored, key: pending }
		this.keys.set(validatedKeyId, entry)
		try {
			return await pending
		} catch (error) {
			if (this.keys.get(validatedKeyId) === entry) {
				this.keys.delete(validatedKeyId)
			}
			throw error
		}
	}

	private async importKey(rawKey: Uint8Array) {
		return await crypto.subtle.importKey(
			'raw',
			toArrayBuffer(rawKey),
			{ name: 'AES-GCM' },
			false,
			['encrypt', 'decrypt'],
		)
	}
}

export function getLocalVaultCipher(host: LocalStateHost) {
	let cipher = ciphers.get(host)
	if (!cipher) {
		cipher = new LocalVaultCipher(host)
		ciphers.set(host, cipher)
	}
	return cipher
}

export function createEncryptedLocalState<T>(
	host: LocalStateHost,
	path: string,
	accepts: (value: unknown) => value is T,
) {
	const cipher = getLocalVaultCipher(host)
	const scope = getLocalStatePathScope(host.vault.configDir, path)
	return new LocalState(host.vault, path, accepts, {
		encode: (plaintext) => cipher.encryptText(scope, plaintext),
		decode: (stored) => cipher.decryptText(scope, stored),
	})
}
