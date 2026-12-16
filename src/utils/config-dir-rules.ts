import { APP_PERMISSIONS_FILE, APP_ROOT_DIR } from '~/ai/apps/paths'
import type NutstorePlugin from '~/index'
import { PLUGIN_LOCAL_STATE_SUFFIX } from '~/storage/local-state'
import GlobMatch, {
	type GlobFilterRule,
	type GlobMatchOptions,
	isVoidGlobMatchOptions,
} from './glob-match'

export type ConfigDirSyncMode = 'none' | 'bookmarks' | 'all'

export interface EffectiveFilterRules {
	rules: GlobFilterRule[]
	configDir: string
	configDirSyncMode: ConfigDirSyncMode
}

export interface ConfigDirFilterRuleInput {
	rules: GlobFilterRule[]
}

export const CONFLICT_STAGING_GLOB = '**/*.nutstore-sync-*.download'

const APP_PERMISSIONS_SYNC_EXCLUSION_GLOB = `**/${APP_ROOT_DIR}/*/${APP_PERMISSIONS_FILE}`

const GLOBAL_SYSTEM_EXCLUSION_GLOBS = [
	APP_PERMISSIONS_SYNC_EXCLUSION_GLOB,
	`${APP_PERMISSIONS_SYNC_EXCLUSION_GLOB}/**`,
] as const

const CONFIG_DIR_SYSTEM_EXCLUSION_SUFFIXES = [
	'plugins/**/node_modules',
	'plugins/**/.git',
	'plugins/**/.pnpm-store',
	PLUGIN_LOCAL_STATE_SUFFIX,
	'plugins/nutstore-sync/data.local.json',
	'plugins/nutstore-sync/cache/ObsidianNutstoreSync.SyncCache.v1',
	'plugins/nutstore-sync/main.js',
	'plugins/nutstore-sync/manifest.json',
	'plugins/nutstore-sync/styles.css',
	'workspace',
	'workspace.json',
	'workspace-mobile.json',
] as const

function makeSystemExclusionRule(
	expr: string,
	type: 'include' | 'exclude' = 'exclude',
): GlobFilterRule {
	return { expr, options: { caseSensitive: false }, type }
}

export function getConfigDirSystemTraversalRules(
	configDir: string,
): GlobMatchOptions[] {
	return [
		...CONFIG_DIR_SYSTEM_EXCLUSION_SUFFIXES.map((suffix) =>
			makeSystemExclusionRule(`${configDir}/${suffix}`),
		),
		...GLOBAL_SYSTEM_EXCLUSION_GLOBS.map((glob) =>
			makeSystemExclusionRule(glob),
		),
	]
}

export function getConfigDirSystemFilterRules(
	configDir: string,
): GlobFilterRule[] {
	return [
		...CONFIG_DIR_SYSTEM_EXCLUSION_SUFFIXES.flatMap((suffix) => [
			makeSystemExclusionRule(`${configDir}/${suffix}`),
			makeSystemExclusionRule(`${configDir}/${suffix}/**`),
		]),
		...GLOBAL_SYSTEM_EXCLUSION_GLOBS.map((glob) =>
			makeSystemExclusionRule(glob),
		),
	]
}

/**
 * Returns the filter rule that last matches the config directory directory
 * node when it is an exclude — the rule that actually prunes the config
 * directory subtree in `all` mode. Returns undefined when no rule prunes it.
 *
 * Used to tell the user exactly which rule prevents "Sync all" from syncing
 * the config directory.
 */
export function getConfigDirPruningRule(
	configDir: string,
	rules: GlobFilterRule[],
): GlobFilterRule | undefined {
	const candidate = `${configDir}/`
	let last: GlobFilterRule | undefined
	for (const rule of rules) {
		if (rule.disabled === true || isVoidGlobMatchOptions(rule)) {
			continue
		}
		if (new GlobMatch(rule.expr, rule.options).test(candidate)) {
			last = rule
		}
	}
	return last?.type === 'exclude' ? last : undefined
}

export function computeEffectiveFilterRulesFromParts(
	configDir: string,
	mode: ConfigDirSyncMode,
	filterRules: ConfigDirFilterRuleInput,
): EffectiveFilterRules {
	const rules: GlobFilterRule[] = [...filterRules.rules]

	if (mode === 'none') {
		rules.push({
			expr: `/${configDir}`,
			options: { caseSensitive: false },
			type: 'exclude',
		})
	} else if (mode === 'bookmarks') {
		// gitignore-style: re-include the config dir itself first so the
		// parent is not pruned. Root-anchor this slashless rule so it does not
		// re-include nested directories with the same name.
		rules.push({
			expr: `/${configDir}`,
			options: { caseSensitive: false },
			type: 'include',
		})
		rules.push({
			expr: `${configDir}/**`,
			options: { caseSensitive: false },
			type: 'exclude',
		})
		rules.push({
			expr: `${configDir}/bookmarks.json`,
			options: { caseSensitive: false },
			type: 'include',
		})
	}
	// mode === 'all': no additional rules — configDir traversed freely

	// System hard-exclusions come last so they always win (highest priority).
	rules.push(
		makeSystemExclusionRule(CONFLICT_STAGING_GLOB),
		...getConfigDirSystemFilterRules(configDir),
	)

	return {
		rules,
		configDir,
		configDirSyncMode: mode,
	}
}

/**
 * Returns true if `path` points to a file or folder inside this plugin's own
 * directory `<configDir>/plugins/nutstore-sync/` (or that directory itself).
 *
 * The plugin must never delete its own files during sync — when the remote
 * vault simply does not have the plugin installed, the local plugin files
 * should be preserved, not removed. Used by mirror deciders to short-circuit
 * self-deletion.
 */
export function isPluginSelfPath(path: string, configDir: string): boolean {
	const normalizedPath = path.replace(/^\/+|\/+$/g, '').toLowerCase()
	const normalizedConfig = configDir.replace(/^\/+|\/+$/g, '').toLowerCase()
	const pluginDir = `${normalizedConfig}/plugins/nutstore-sync`
	return (
		normalizedPath === pluginDir || normalizedPath.startsWith(`${pluginDir}/`)
	)
}

/**
 * Computes the effective exclusion/inclusion filter rules by merging the
 * user's stored rules with the system-managed configDir rules derived from
 * the current configDirSyncMode setting.
 *
 * Does NOT modify plugin.settings — returns a new rule set for use at
 * sync time only.
 */
export function computeEffectiveFilterRules(
	plugin: NutstorePlugin,
): EffectiveFilterRules {
	const configDir = plugin.app.vault.configDir
	const mode: ConfigDirSyncMode = plugin.settings.configDirSyncMode
	return computeEffectiveFilterRulesFromParts(
		configDir,
		mode,
		plugin.settings.filterRules,
	)
}
