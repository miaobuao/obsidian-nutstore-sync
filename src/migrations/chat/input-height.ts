import { runMigration } from '../linear'

const LEGACY_INPUT_HEIGHT_STORAGE_KEY =
	'nutstore-sync.chatbox.desktop-input-height'

type InputHeightState =
	{ version: 0; height: string } | { version: 1; height: string }

export function migrateChatboxInputHeight(storage: Storage, targetKey: string) {
	const legacy = storage.getItem(LEGACY_INPUT_HEIGHT_STORAGE_KEY)
	if (!legacy || !Number.isFinite(Number(legacy))) return undefined

	try {
		return runMigration<InputHeightState, 1>(
			{ version: 0, height: legacy },
			1,
			{
				0: ({ height }) => {
					storage.setItem(targetKey, height)
					return { version: 1, height }
				},
			},
		).height
	} catch {
		// The old value remains available when migration cannot write.
	}
	return legacy
}
