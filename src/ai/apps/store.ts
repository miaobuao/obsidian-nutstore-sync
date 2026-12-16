import { uniq } from 'es-toolkit'
import * as z from 'zod/mini'
import type { App } from 'obsidian'
import { dirname } from 'path-browserify'
import {
	PERMISSION_OPERATION_SIGNATURES,
	type PermissionOperationSignature,
} from '~/ai/tools/file-operation'
import { mkdirsVault } from '~/utils/mkdirs-vault'
import logger from '~/utils/logger'
import {
	onLocalPathChanged,
	readLocalText,
	removeLocalPath,
	writeLocalTextAtomic,
} from '~/utils/local-vault-io'
import {
	APP_DATA_FILE,
	APP_LOG_FILE,
	APP_MANIFEST_FILE,
	APP_PERMISSIONS_FILE,
	APP_ROOT_DIR,
	APP_STATE_FILE,
	appDirectoryPath,
	appIdFromPath,
	appPermissionsStatePath,
} from './paths'
import {
	appManifestSchema,
	emptyAppManifest,
	type AppManifest,
} from './manifest'
import type { AppLifecycleQueue, AppRemovalOptions } from './lifecycle'
import {
	appDataFileSchema,
	changeKV,
	validateKV,
	type AppKV,
	type KVChange,
} from './capabilities/kv'

export const appStateSchema = z.object({
	schemaVersion: z.literal(1),
	pinned: z.boolean(),
	createdAt: z.number(),
	updatedAt: z.number(),
})
export type AppState = z.infer<typeof appStateSchema>
export const appPermissionsSchema = z.object({
	schemaVersion: z.literal(1),
	autoApprovedOperations: z.array(z.enum(PERMISSION_OPERATION_SIGNATURES)),
	updatedAt: z.number(),
})
export type AppPermissions = z.infer<typeof appPermissionsSchema>
export interface SavedApp {
	id: string
	manifest: AppManifest
	state: AppState
}
export function newAppState(now = Date.now()): AppState {
	return { schemaVersion: 1, pinned: false, createdAt: now, updatedAt: now }
}

async function readJson(vault: App['vault'], path: string): Promise<unknown> {
	return JSON.parse(await readLocalText(vault, path))
}

async function writeJson(vault: App['vault'], path: string, value: unknown) {
	await mkdirsVault(vault, dirname(path))
	await writeLocalTextAtomic(vault, path, JSON.stringify(value, null, 2))
}

/**
 * Apps are plain vault directories. The store owns host state (`state.json`),
 * App data (`data.json`) and validation; source files are read and assembled by
 * `AppWorkspaces`. One queue per App serializes every host-owned write and the
 * App directory lifecycle.
 */
export class AppStore {
	private readonly listeners = new Set<(appId?: string) => void>()
	private unsubscribeLocalPaths?: () => void

	constructor(
		private readonly app: Pick<App, 'vault' | 'fileManager'>,
		private readonly lifecycle: AppLifecycleQueue,
	) {}

	/** Notify on source/state changes; host data writes never cause a reload. */
	subscribe(listener: (appId?: string) => void) {
		if (!this.unsubscribeLocalPaths) {
			this.unsubscribeLocalPaths = onLocalPathChanged((path) => {
				const appId = appIdFromPath(path)
				if (!appId) return
				const normalized = path.replace(/^\/+/, '')
				const segments = normalized.split('/')
				const rootLength = APP_ROOT_DIR.split('/').length
				if (segments[rootLength] !== appId) return
				const relative = segments
					.slice(rootLength + 1)
					.join('/')
					.toLowerCase()
				// Only the App-root host files are silent; a nested source file
				// that happens to share a host file name still reloads.
				if (
					relative === APP_DATA_FILE ||
					relative === APP_LOG_FILE ||
					relative === APP_PERMISSIONS_FILE
				)
					return
				this.notify(appId)
			})
		}
		this.listeners.add(listener)
		return () => {
			this.listeners.delete(listener)
			if (!this.listeners.size) {
				this.unsubscribeLocalPaths?.()
				this.unsubscribeLocalPaths = undefined
			}
		}
	}

	private notify(appId?: string) {
		for (const listener of this.listeners) listener(appId)
	}

	private directory(id: string) {
		return appDirectoryPath(id)
	}

	private file(id: string, name: string) {
		return `${this.directory(id)}/${name}`
	}

	private async hasDirectory(id: string) {
		return this.app.vault.adapter.exists(this.directory(id))
	}

	async exists(id: string) {
		return this.app.vault.adapter.exists(this.file(id, APP_MANIFEST_FILE))
	}

	async readManifest(id: string): Promise<AppManifest> {
		const path = this.file(id, APP_MANIFEST_FILE)
		try {
			return appManifestSchema.parse(await readJson(this.app.vault, path))
		} catch (error) {
			throw new Error(`Invalid App manifest: ${path}`, { cause: error })
		}
	}

	async readState(id: string): Promise<AppState> {
		return this.lifecycle.run(id, () => this.readStateNow(id))
	}

	private async readStateNow(id: string): Promise<AppState> {
		if (!(await this.exists(id))) throw new Error(`App no longer exists: ${id}`)
		const path = this.file(id, APP_STATE_FILE)
		if (!(await this.app.vault.adapter.exists(path))) {
			// Authoring agents may create an App directory from files; first use
			// materializes the host-owned state instead of failing the App.
			const state = newAppState()
			await writeJson(this.app.vault, path, state)
			return state
		}
		try {
			return appStateSchema.parse(await readJson(this.app.vault, path))
		} catch (error) {
			throw new Error(`Invalid App state: ${path}`, { cause: error })
		}
	}

	async read(id: string): Promise<SavedApp> {
		const [manifest, state] = await Promise.all([
			this.readManifest(id),
			this.readState(id),
		])
		return { id, manifest, state }
	}

	async list(): Promise<Array<{ id: string; app?: SavedApp; error?: string }>> {
		if (!(await this.app.vault.adapter.exists(APP_ROOT_DIR))) return []
		const { folders } = await this.app.vault.adapter.list(APP_ROOT_DIR)
		const apps = await Promise.all(
			folders.map(
				async (
					folder,
				): Promise<
					{ id: string; app?: SavedApp; error?: string } | undefined
				> => {
					const id = folder.split('/').pop() ?? ''
					try {
						if (!(await this.exists(id))) return undefined
						return { id, app: await this.read(id) }
					} catch (error) {
						return {
							id,
							error: error instanceof Error ? error.message : String(error),
						}
					}
				},
			),
		)
		return apps.filter(
			(item): item is { id: string; app?: SavedApp; error?: string } =>
				item !== undefined,
		)
	}

	async create(id: string, title: string): Promise<SavedApp> {
		return this.lifecycle.run(id, async () => {
			if (await this.exists(id)) throw new Error(`App already exists: ${id}`)
			const manifest = emptyAppManifest(title)
			const state = newAppState()
			// The manifest is the commit point; write host state first so a
			// partially created App never appears in listings.
			await writeJson(this.app.vault, this.file(id, APP_STATE_FILE), state)
			await writeJson(
				this.app.vault,
				this.file(id, APP_MANIFEST_FILE),
				manifest,
			)
			return { id, manifest, state }
		})
	}

	async setPinned(id: string, pinned: boolean) {
		return this.lifecycle.run(id, async () => {
			const state = await this.readStateNow(id)
			await writeJson(this.app.vault, this.file(id, APP_STATE_FILE), {
				...state,
				pinned,
				updatedAt: Date.now(),
			})
		})
	}

	private permissionsPath(id: string) {
		return appPermissionsStatePath(this.app.vault.configDir, id)
	}

	private emptyPermissions(): AppPermissions {
		return { schemaVersion: 1, autoApprovedOperations: [], updatedAt: 0 }
	}

	async readPermissions(id: string): Promise<AppPermissions> {
		return this.lifecycle.run(id, () => this.readPermissionsNow(id))
	}

	private async readPermissionsNow(id: string): Promise<AppPermissions> {
		if (!(await this.exists(id))) throw new Error(`App no longer exists: ${id}`)
		const adapter = this.app.vault.adapter
		const path = this.permissionsPath(id)
		const local = await adapter.exists(path)
		const source = local ? path : this.file(id, APP_PERMISSIONS_FILE)
		if (!local && !(await adapter.exists(source)))
			return this.emptyPermissions()

		// A read or write failure must leave the source intact for the next attempt.
		const content = await readLocalText(this.app.vault, source)
		let parsed: AppPermissions
		try {
			parsed = appPermissionsSchema.parse(JSON.parse(content))
		} catch (error) {
			if (local)
				throw new Error(`Invalid App permissions: ${path}`, { cause: error })
			logger.warn(`Ignoring invalid legacy App permissions: ${source}`, error)
			await removeLocalPath(this.app, source).catch(() => {})
			return this.emptyPermissions()
		}
		const permissions = {
			...parsed,
			autoApprovedOperations: uniq(parsed.autoApprovedOperations),
		}
		if (!local) {
			await writeJson(this.app.vault, path, permissions)
			await removeLocalPath(this.app, source)
		}
		return permissions
	}

	async grantPermission(
		id: string,
		operation: PermissionOperationSignature,
	): Promise<AppPermissions> {
		return this.lifecycle.run(id, async () => {
			const current = await this.readPermissionsNow(id)
			if (current.autoApprovedOperations.includes(operation)) return current
			const next: AppPermissions = {
				schemaVersion: 1,
				autoApprovedOperations: [...current.autoApprovedOperations, operation],
				updatedAt: Date.now(),
			}
			await writeJson(this.app.vault, this.permissionsPath(id), next)
			return next
		})
	}

	async revokePermission(
		id: string,
		operation: PermissionOperationSignature,
	): Promise<AppPermissions> {
		return this.lifecycle.run(id, async () => {
			const current = await this.readPermissionsNow(id)
			if (!current.autoApprovedOperations.includes(operation)) return current
			const next: AppPermissions = {
				schemaVersion: 1,
				autoApprovedOperations: current.autoApprovedOperations.filter(
					(item) => item !== operation,
				),
				updatedAt: Date.now(),
			}
			await writeJson(this.app.vault, this.permissionsPath(id), next)
			return next
		})
	}

	async clearPermissions(id: string): Promise<AppPermissions> {
		return this.lifecycle.run(id, async () => {
			if (!(await this.exists(id)))
				throw new Error(`App no longer exists: ${id}`)
			const next: AppPermissions = {
				schemaVersion: 1,
				autoApprovedOperations: [],
				updatedAt: Date.now(),
			}
			const adapter = this.app.vault.adapter
			const legacyPath = this.file(id, APP_PERMISSIONS_FILE)
			if (await adapter.exists(legacyPath)) {
				await removeLocalPath(this.app, legacyPath)
			}
			const path = this.permissionsPath(id)
			if (await adapter.exists(path)) {
				await writeJson(this.app.vault, path, next)
			}
			return next
		})
	}

	async readKV(id: string): Promise<AppKV> {
		const path = this.file(id, APP_DATA_FILE)
		if (!(await this.app.vault.adapter.exists(path))) return {}
		try {
			const data = appDataFileSchema.parse(await readJson(this.app.vault, path))
			return validateKV(data.kv)
		} catch (error) {
			throw new Error(`Invalid App data: ${path}`, { cause: error })
		}
	}

	async transact(id: string, changes: KVChange[]) {
		return this.lifecycle.run(id, async () => {
			if (!(await this.exists(id)))
				throw new Error(`App no longer exists: ${id}`)
			const kv = changeKV(await this.readKV(id), changes)
			await writeJson(this.app.vault, this.file(id, APP_DATA_FILE), {
				schemaVersion: 1,
				kv,
			})
		})
	}

	async remove(id: string, options?: AppRemovalOptions) {
		return this.lifecycle.run(id, async () => {
			if (!(await this.hasDirectory(id))) {
				if (options?.force) return
				throw new Error(`ENOENT: App no longer exists: ${id}`)
			}
			await removeLocalPath(this.app, this.directory(id), true)
			const permissionsPath = this.permissionsPath(id)
			if (await this.app.vault.adapter.exists(permissionsPath)) {
				await removeLocalPath(this.app, permissionsPath)
			}
		})
	}

	async settle() {
		await this.lifecycle.settle()
	}
}
