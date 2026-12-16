import { md5 } from '@noble/hashes/legacy.js'
import { fromUint8Array, toUint8Array } from 'js-base64'

/** Nutstore ETag = base64url(md5(sha256(file bytes))), without quotes or padding. */
export function contentEtagFromHash(sha256Base64: string): string {
	return fromUint8Array(md5(toUint8Array(sha256Base64)), true)
}
