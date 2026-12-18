import { md5 } from '@noble/hashes/legacy.js'
import { fromUint8Array, toUint8Array } from 'js-base64'

/** Nutstore ETag = base64url(md5(sha256(file bytes))), without quotes or padding. */
export function contentEtagFromHash(sha256Base64: string): string {
	return fromUint8Array(md5(toUint8Array(sha256Base64)), true)
}

/** Can this validator represent the Nutstore content proof? */
export function looksLikeContentEtag(etag: string): boolean {
	const raw =
		etag.startsWith('"') && etag.endsWith('"') ? etag.slice(1, -1) : etag
	return /^[A-Za-z0-9_-]{21}[AQgw]$/.test(raw)
}

/** Quoting is immaterial to content proof, never to conditional HTTP headers. */
export function matchesContentEtag(
	etag: string,
	sha256Base64: string,
): boolean {
	const contentEtag = contentEtagFromHash(sha256Base64)
	return etag === contentEtag || etag === `"${contentEtag}"`
}
