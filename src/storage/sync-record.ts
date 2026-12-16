import { SyncRecordModel } from '~/model/sync-record.model'
import type { SyncLocalState } from './sync-state'

export class SyncRecord {
	private current?: Map<string, SyncRecordModel>

	constructor(readonly storage: SyncLocalState) {}

	private async load() {
		if (!this.current) {
			await this.storage.prepareBaseline()
			const { records } = await this.storage.baseline.read()
			this.current = records
		}
		return this.current
	}

	async batchDelete(paths: readonly string[]): Promise<void> {
		if (paths.length === 0) {
			return
		}
		const map = await this.getRecords()
		let deleted = false
		for (const path of paths) {
			if (map.delete(path)) {
				deleted = true
			}
		}
		if (deleted) {
			await this.setRecords(map)
		}
	}

	async getRecords(): Promise<Map<string, SyncRecordModel>> {
		return new Map(await this.load())
	}

	async setRecords(records: Map<string, SyncRecordModel>) {
		await this.storage.prepareBaseline()
		await this.storage.baseline.write(records)
		await this.storage.resolveLegacyBaseline()
		this.current = new Map(records)
	}

	async getRecord(path: string): Promise<SyncRecordModel | undefined> {
		if (this.current) {
			return this.current.get(path)
		}
		await this.storage.prepareBaseline()
		return await this.storage.baseline.readRecord(path)
	}
}
