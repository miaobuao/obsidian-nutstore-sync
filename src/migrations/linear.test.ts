import { expect, it, vi } from 'vitest'
import { runMigration } from './linear'
import { migrateSyncedSettings } from './synced-settings'

type SampleState =
	| { version: 0; title: string }
	| { version: 1; title: string }
	| { version: 2; title: string }

it('resumes from the last successful step when a later migration fails', async () => {
	const title = '示例笔记 🌿'
	let checkpoint: SampleState = { version: 0, title }
	const convert = vi.fn(({ title }: Extract<SampleState, { version: 0 }>) => {
		const next = { version: 1 as const, title }
		checkpoint = next
		return next
	})
	const save = vi.fn(
		async ({ title }: Extract<SampleState, { version: 1 }>) => {
			const next = { version: 2 as const, title }
			checkpoint = next
			return next
		},
	)
	save.mockRejectedValueOnce(new Error('写入失败 🧩'))
	const run = async () =>
		runMigration<SampleState, 2>(checkpoint, 2, { 0: convert, 1: save })

	await expect(run()).rejects.toThrow('写入失败 🧩')
	expect(checkpoint).toEqual({ version: 1, title })
	await expect(run()).resolves.toEqual({ version: 2, title })
	await expect(run()).resolves.toEqual({ version: 2, title })
	expect(convert).toHaveBeenCalledTimes(1)
	expect(save).toHaveBeenCalledTimes(2)
})

it('rejects a transition that skips a version and never runs the next step', () => {
	const next = vi.fn(() => ({ version: 2 as const, title: '示例笔记 🌿' }))
	expect(() =>
		runMigration<SampleState, 2>({ version: 0, title: '版本样例 🧩' }, 2, {
			0: ({ title }) => ({ version: 2 as 1, title }),
			1: next,
		}),
	).toThrow('Migration from version 0 returned version 2')
	expect(next).not.toHaveBeenCalled()
})

it('advances separate filter rules and download chunk size to the current synced settings shape', () => {
	const migrated = migrateSyncedSettings({
		filterRules: {
			exclusionRules: [
				{ expr: '归档 📘/**', options: { caseSensitive: false } },
			],
		},
		downloadChunkSize: '2 MiB',
	})
	expect(migrated).toEqual({
		changed: true,
		legacy: {},
		settings: {
			filterRules: {
				rules: [
					{
						expr: '归档 📘/**',
						options: { caseSensitive: false },
						type: 'exclude',
					},
				],
			},
			mobileAppDownloadFileChunkSize: '2 MiB',
		},
	})
	expect(migrateSyncedSettings(migrated.settings)).toEqual({
		...migrated,
		changed: false,
	})
})

it('extracts the 1.6.2 SSO response from synced settings', () => {
	const response = '示例 SSO 响应 🌱'
	const migrated = migrateSyncedSettings({
		oauthResponseText: response,
		remoteDir: '同步目录 📘',
	})

	expect(migrated).toEqual({
		changed: true,
		legacy: {},
		legacyOAuthResponseText: response,
		settings: { remoteDir: '同步目录 📘' },
	})
	expect(migrateSyncedSettings({ oauthResponseText: '' })).toEqual({
		changed: true,
		legacy: {},
		settings: {},
	})
})

it.each(['loose', 'strict'])(
	'removes legacy sync mode %s without touching other preferences',
	(syncMode) => {
		const otherSettings = { remoteDir: '同步目录 📘', confirmBeforeSync: false }
		expect(migrateSyncedSettings({ syncMode, ...otherSettings })).toEqual({
			changed: true,
			legacy: {},
			settings: otherSettings,
		})
		expect(migrateSyncedSettings(otherSettings).changed).toBe(false)
	},
)
