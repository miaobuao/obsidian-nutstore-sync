import { afterEach, describe, expect, it, vi } from 'vitest'
import { Platform } from 'obsidian'
import type { WebDAVClient } from 'webdav'
import { fetchRemoteFileBytes } from './chunked-download'

afterEach(() => {
	Platform.isMobileApp = false
	vi.restoreAllMocks()
})

describe('fetchRemoteFileBytes Content-Encoding handling', () => {
	it('ignores compressed Content-Length mismatch on non-identity single GET responses', async () => {
		const payload = new TextEncoder().encode('解压缩内容 Decoded 🌱').buffer
		const webdav = {
			customRequest: vi.fn(async () => ({
				status: 200,
				headers: new Headers({
					etag: '"etag-compressed-1"',
					'content-encoding': 'gzip',
					// Encoded transport length differs from decoded arrayBuffer byteLength.
					'content-length': '5',
				}),
				arrayBuffer: async () => payload,
			})),
		} as unknown as WebDAVClient

		const result = await fetchRemoteFileBytes({
			webdav,
			remotePath: '/笔记/压缩示例 🌱.md',
			expectedEtag: '"etag-compressed-1"',
		})

		expect(result.size).toBe(payload.byteLength)
		expect(new TextDecoder().decode(result.bytes)).toBe('解压缩内容 Decoded 🌱')
	})

	it('rejects non-identity Content-Encoding on 206 byte-range chunk responses', async () => {
		Platform.isMobileApp = true
		const webdav = {
			customRequest: vi.fn(async () => ({
				status: 206,
				headers: new Headers({
					etag: '"etag-chunk-1"',
					'content-encoding': 'gzip',
					'content-range': 'bytes 0-1023/2097152',
				}),
				arrayBuffer: async () => new ArrayBuffer(1024),
			})),
		} as unknown as WebDAVClient

		await expect(
			fetchRemoteFileBytes({
				webdav,
				remotePath: '/笔记/大文件 📦.bin',
				remoteSize: 2 * 1024 * 1024,
				mobileAppDownloadFileChunkSize: '1MB',
			}),
		).rejects.toThrow(/Content-Encoding/i)
	})
})
