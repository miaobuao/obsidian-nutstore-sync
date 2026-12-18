import i18n from '~/i18n'
import { is503Error } from './is-503-error'
import { extractHttpStatus } from './nutstore-dav-error'

/** A task error keeps its original reason unless a known retry applies. */
export function describeSyncError(error: Error): string {
	return is503Error(error)
		? i18n.t('sync.error.requestsTooFrequent')
		: error.message
}

/** A run-level rejection is not enough to infer quota, plan, or account status. */
export function describeSyncRunError(error: Error): string {
	return extractHttpStatus(error) === 403
		? i18n.t('sync.remoteRejected')
		: describeSyncError(error)
}
