import { MemoryVault } from '@test/harness/memory-vault'
import {
	asSecretStorage,
	MemorySecretStorage,
} from '@test/harness/memory-secret-storage'
import { describe, expect, it } from 'vitest'
import { getLocalVaultCipher } from './local-crypto'
import { getLocalStateDir } from './local-state'

describe('local vault cipher', () => {
	it('round-trips text and binary with a per-vault key and rejects cross-scope or tampered payloads', async () => {
		const memory = new MemoryVault({
			name: '中性仓库 🌱',
			configDir: '.配置 ⚙️',
		})
		const cipher = getLocalVaultCipher(memory.app)
		const text = '{"title":"示例标题 🌿","emoji":"📘"}'
		const encryptedText = await cipher.encryptText('settings.json', text)
		expect(encryptedText).toContain('"format":"nutstore-sync-aead"')
		expect(encryptedText).not.toContain('示例标题')
		expect(await cipher.decryptText('settings.json', encryptedText)).toBe(text)
		await expect(
			cipher.decryptText('webdav-sso-pending.json', encryptedText),
		).rejects.toThrow('scope mismatch')

		const binary = new TextEncoder().encode('二进制示例 🧩🌱').buffer
		const encryptedBinary = await cipher.encryptBinary(
			'bindings/甲/bases/乙',
			binary,
		)
		expect(new TextDecoder().decode(encryptedBinary)).not.toContain(
			'二进制示例',
		)
		expect(
			new Uint8Array(
				await cipher.decryptBinary('bindings/甲/bases/乙', encryptedBinary),
			),
		).toEqual(new Uint8Array(binary))
		await expect(
			cipher.decryptBinary('bindings/甲/bases/丙', encryptedBinary),
		).rejects.toThrow()

		const tampered = encryptedBinary.slice(0)
		const bytes = new Uint8Array(tampered)
		bytes[bytes.length - 1] ^= 0xff
		await expect(
			cipher.decryptBinary('bindings/甲/bases/乙', tampered),
		).rejects.toThrow()
	})

	it('keeps vault keys independent when multiple vaults share SecretStorage', async () => {
		const sharedSecrets = new MemorySecretStorage()
		const shared = asSecretStorage(sharedSecrets)
		const vaultA = new MemoryVault({
			name: '甲仓库 🌱',
			configDir: '.obsidian',
		})
		const vaultB = new MemoryVault({
			name: '乙仓库 🌿',
			configDir: '.obsidian',
		})
		const cipherA = getLocalVaultCipher({
			vault: vaultA.vault,
			secretStorage: shared,
		})
		const cipherB = getLocalVaultCipher({
			vault: vaultB.vault,
			secretStorage: shared,
		})
		const plaintext = '共享存储下的隔离内容 🌱📘'
		const encryptedA = await cipherA.encryptText('settings.json', plaintext)
		const encryptedB = await cipherB.encryptText('settings.json', plaintext)

		expect(sharedSecrets.values.size).toBe(2)
		expect(JSON.parse(encryptedA).keyId).not.toBe(JSON.parse(encryptedB).keyId)
		expect(await cipherA.decryptText('settings.json', encryptedA)).toBe(
			plaintext,
		)
		expect(await cipherB.decryptText('settings.json', encryptedB)).toBe(
			plaintext,
		)

		await cipherB.encryptText('settings.json', '覆盖后的内容 🌿')
		expect(sharedSecrets.values.size).toBe(2)
		expect(await cipherA.decryptText('settings.json', encryptedA)).toBe(
			plaintext,
		)
	})

	it('decrypts existing envelopes without the locator and fails closed when the key is lost', async () => {
		const memory = new MemoryVault({
			name: '定位器仓库 🧩',
			configDir: '.obsidian',
		})
		const plaintext = '定位器丢失后仍可解密 📘'
		const cipher = getLocalVaultCipher(memory.app)
		const encrypted = await cipher.encryptText('settings.json', plaintext)
		const locatorPath = `${getLocalStateDir(memory.vault.configDir)}/key-id.json`
		await memory.adapter.remove(locatorPath)

		const withoutLocator = getLocalVaultCipher({
			vault: memory.vault,
			secretStorage: memory.secretStorage,
		})
		expect(await withoutLocator.decryptText('settings.json', encrypted)).toBe(
			plaintext,
		)

		memory.secrets.values.clear()
		await expect(
			withoutLocator.decryptText('settings.json', encrypted),
		).rejects.toThrow('unavailable')
		await expect(
			cipher.encryptText('settings.json', '新内容 🌿'),
		).rejects.toThrow('unavailable')
		const keyless = getLocalVaultCipher({
			vault: memory.vault,
			secretStorage: memory.secretStorage,
		})
		await expect(
			keyless.decryptText('settings.json', encrypted),
		).rejects.toThrow('unavailable')
	})

	it('refuses to replace a damaged key locator with a new key', async () => {
		const memory = new MemoryVault({ configDir: '.obsidian' })
		const locatorPath = `${getLocalStateDir(memory.vault.configDir)}/key-id.json`
		await memory.adapter.write(locatorPath, '{damaged')
		const cipher = getLocalVaultCipher(memory.app)

		await expect(
			cipher.encryptText('settings.json', '待加密内容 🌱'),
		).rejects.toThrow('key locator')
		expect(memory.secrets.values.size).toBe(0)
	})

	it('fails closed instead of creating a replacement key when the locator is present and its key is gone', async () => {
		const memory = new MemoryVault({ configDir: '.obsidian' })
		const cipher = getLocalVaultCipher(memory.app)
		await cipher.encryptText('settings.json', '原本的内容 🌱')
		const locatorPath = `${getLocalStateDir(memory.vault.configDir)}/key-id.json`
		const locator = memory.readTextDirect(locatorPath)
		memory.secrets.values.clear()

		const fresh = getLocalVaultCipher({
			vault: memory.vault,
			secretStorage: memory.secretStorage,
		})
		await expect(
			fresh.encryptText('settings.json', '不应覆盖的内容 📘'),
		).rejects.toThrow('unavailable')
		expect(memory.readTextDirect(locatorPath)).toBe(locator)
		expect(memory.secrets.values.size).toBe(0)
	})
})
