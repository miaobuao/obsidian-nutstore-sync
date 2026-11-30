// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushUntil } from '@test/harness/async-scheduler'
import { obsidianRuntime } from '@test/obsidian-runtime'
import type { PermissionOperationSignature } from '~/ai/tools/file-operation'
import AIPermissionModal from './AIPermissionModal'
import AppPermissionsModal from './AppPermissionsModal'
import i18n from '~/i18n'

afterEach(async () => {
	obsidianRuntime.reset()
	await i18n.changeLanguage('en')
	document.body.replaceChildren()
})

describe('AppPermissionsModal', () => {
	it.each(['en', 'zh'])(
		'lists, revokes, and clears persisted App permissions in %s',
		async (language) => {
			await i18n.changeLanguage(language)
			let ops: PermissionOperationSignature[] = ['write', 'mkdir']
			const store = {
				readPermissions: vi.fn(async () => ({
					schemaVersion: 1 as const,
					autoApprovedOperations: [...ops],
					updatedAt: 1,
				})),
				revokePermission: vi.fn(
					async (_id: string, op: PermissionOperationSignature) => {
						ops = ops.filter((item) => item !== op)
						return {
							schemaVersion: 1 as const,
							autoApprovedOperations: [...ops],
							updatedAt: 2,
						}
					},
				),
				clearPermissions: vi.fn(async () => {
					ops = []
					return {
						schemaVersion: 1 as const,
						autoApprovedOperations: [],
						updatedAt: 3,
					}
				}),
			}

			const modal = new AppPermissionsModal(
				{} as never,
				store,
				'org.example.notes',
				'中性笔记 Neutral notes 🌿',
			)
			modal.open()

			await flushUntil(() => {
				expect(modal.contentEl.textContent).toContain(
					i18n.t('aiPermission.operations.write'),
				)
				expect(modal.contentEl.textContent).toContain(
					i18n.t('aiPermission.operations.mkdir'),
				)
			})
			expect(modal.titleEl.textContent).toBe(
				`${i18n.t('apps.permissions')} · 中性笔记 Neutral notes 🌿`,
			)

			const revokeButtons = [
				...modal.contentEl.querySelectorAll('button'),
			].filter((btn) => btn.textContent === i18n.t('apps.revokePermission'))
			expect(revokeButtons).toHaveLength(2)
			revokeButtons[0].click()

			await flushUntil(() => {
				expect(store.revokePermission).toHaveBeenCalledWith(
					'org.example.notes',
					'write',
				)
				expect(modal.contentEl.textContent).not.toContain(
					i18n.t('aiPermission.operations.write'),
				)
				expect(modal.contentEl.textContent).toContain(
					i18n.t('aiPermission.operations.mkdir'),
				)
			})

			const clearButton = [...modal.contentEl.querySelectorAll('button')].find(
				(btn) => btn.textContent === i18n.t('apps.clearPermissions'),
			)!
			clearButton.click()

			await flushUntil(() => {
				expect(store.clearPermissions).toHaveBeenCalledWith('org.example.notes')
				expect(modal.contentEl.textContent).toContain(
					i18n.t('apps.noAutoApprovedPermissions'),
				)
			})
			modal.close()
		},
	)

	it('allows clearing permissions when permissions.json is corrupted', async () => {
		let corrupted = true
		const store = {
			readPermissions: vi.fn(async () => {
				if (corrupted) throw new Error('损坏 Corrupted 🌿')
				return {
					schemaVersion: 1 as const,
					autoApprovedOperations: [],
					updatedAt: 1,
				}
			}),
			revokePermission: vi.fn(),
			clearPermissions: vi.fn(async () => {
				corrupted = false
				return {
					schemaVersion: 1 as const,
					autoApprovedOperations: [],
					updatedAt: 2,
				}
			}),
		}

		const modal = new AppPermissionsModal(
			{} as never,
			store,
			'org.example.notes',
			'中性笔记 Neutral notes 🌿',
		)
		modal.open()

		await flushUntil(() => {
			expect(modal.contentEl.textContent).toContain('损坏 Corrupted 🌿')
		})
		const clearButton = modal.contentEl.querySelector('button')!
		clearButton.click()

		await flushUntil(() => {
			expect(store.clearPermissions).toHaveBeenCalledWith('org.example.notes')
			expect(modal.contentEl.textContent).toContain(
				i18n.t('apps.noAutoApprovedPermissions'),
			)
		})
		modal.close()
	})
})

describe('AIPermissionModal app scope wording', () => {
	it.each(['en', 'zh'])(
		'uses persistent App permission wording when scope is app in %s',
		async (language) => {
			await i18n.changeLanguage(language)
			const modal = new AIPermissionModal({} as never, {
				type: 'fs',
				fs: { kind: 'write', path: '/日记/中性记录🌿.md' },
				sessionTitle: '中性日记 Neutral journal 🌿',
				scope: 'app',
			})
			const pending = modal.openAndWait()

			expect(modal.titleEl.textContent).toBe(i18n.t('aiPermission.app.title'))
			expect(modal.contentEl.textContent).toContain(
				i18n.t('aiPermission.app.label', {
					title: '中性日记 Neutral journal 🌿',
				}),
			)
			expect(modal.contentEl.textContent).toContain(
				i18n.t('aiPermission.app.scopeHint'),
			)
			expect(modal.contentEl.textContent).not.toContain(
				i18n.t('aiPermission.sessionScopeHint'),
			)
			const autoApproveButton = [
				...modal.contentEl.querySelectorAll('button'),
			].find((btn) => btn.textContent === i18n.t('aiPermission.alwaysAllow'))!
			autoApproveButton.click()
			await expect(pending).resolves.toBe('auto-approve-operation')
		},
	)
})
