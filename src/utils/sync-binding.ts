import { sha256 } from 'ohash'
import { stdRemotePath } from './std-remote-path'

export function getSyncBindingKey(
	remoteAccountId: string,
	remoteEndpoint: string,
	remoteBaseDir: string,
) {
	return sha256(
		JSON.stringify([
			remoteEndpoint,
			remoteAccountId,
			stdRemotePath(remoteBaseDir),
		]),
	)
}
