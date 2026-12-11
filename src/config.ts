import * as vscode from 'vscode';
import {
	DEFAULT_CORE_CONFIG,
	loadCoreConfig,
	windowPreference,
	type AggregateMode,
	type ColorSource,
	type CoreConfig,
	type NotificationProfileMode,
	type StatusBarMode,
} from './core/config';
import type { ProviderId } from './providers/types';

export const CONFIG_SECTION = 'ask';
/** Temporary invisible compatibility section for pre-rename VS Code settings. */
export const LEGACY_CONFIG_SECTION = 'claude-usage-monitor';

export type { AggregateMode, ColorSource, NotificationProfileMode, StatusBarMode };
export type ExtensionConfig = CoreConfig;

function readSettingWithLegacyFallback<T>(
	askCfg: vscode.WorkspaceConfiguration,
	legacyCfg: vscode.WorkspaceConfiguration,
	key: string,
	fallback: T,
): T {
	const askInspect = askCfg.inspect<T>(key);
	const askExplicit =
		askInspect?.workspaceFolderValue ??
		askInspect?.workspaceValue ??
		askInspect?.globalValue;
	if (askExplicit !== undefined) {
		return askExplicit;
	}
	const legInspect = legacyCfg.inspect<T>(key);
	const legExplicit =
		legInspect?.workspaceFolderValue ??
		legInspect?.workspaceValue ??
		legInspect?.globalValue;
	if (legExplicit !== undefined) {
		return legExplicit;
	}
	return askCfg.get<T>(key, fallback);
}

export function readConfig(): ExtensionConfig {
	const askCfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
	const legacyCfg = vscode.workspace.getConfiguration(LEGACY_CONFIG_SECTION);
	const workspaceFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
	const base = loadCoreConfig(workspaceFolder);
	const get = <T>(key: string, fallback: T) => readSettingWithLegacyFallback(askCfg, legacyCfg, key, fallback);

	return {
		...base,
		mode: get<StatusBarMode>('statusBar', base.mode),
		colorSource: get<ColorSource>('statusBarColorFrom', base.colorSource),
		aggregate: get<AggregateMode>('statusBarAggregate', base.aggregate),
		warningThreshold: get<number>('warningThreshold', base.warningThreshold),
		errorThreshold: get<number>('errorThreshold', base.errorThreshold),
		clockFormat: get<'auto' | '12h' | '24h'>('clockFormat', base.clockFormat),
		codexPath: get<string>('codexPath', '') || base.codexPath,
		antigravityPath: get<string>('antigravityPath', '') || base.antigravityPath,
		routaticDbPath: get<string>('routaticDbPath', '') || base.routaticDbPath,
		copilotToken: get<string>('copilotToken', '') || base.copilotToken,
		directApiKeys: {
			deepseek: get<string>('directApis.deepseekKey', '') || base.directApiKeys.deepseek,
			kimi: get<string>('directApis.kimiKey', '') || base.directApiKeys.kimi,
			minimax: get<string>('directApis.minimaxKey', '') || base.directApiKeys.minimax,
			glm: get<string>('directApis.glmKey', '') || base.directApiKeys.glm,
			qwen: get<string>('directApis.qwenKey', '') || base.directApiKeys.qwen,
		},
		directApiBudgetUsd: get<number>('directApis.budgetUsd', base.directApiBudgetUsd),
		routaticLimits: {
			fiveHour: get<number>('routaticLimits.fiveHour', DEFAULT_CORE_CONFIG.routaticLimits.fiveHour),
			weekly: get<number>('routaticLimits.weekly', DEFAULT_CORE_CONFIG.routaticLimits.weekly),
			monthly: get<number>('routaticLimits.monthly', DEFAULT_CORE_CONFIG.routaticLimits.monthly),
		},
		enabled: {
			claude: get<boolean>('providers.claude.enabled', true),
			codex: get<boolean>('providers.codex.enabled', true),
			antigravity: get<boolean>('providers.antigravity.enabled', true),
			routatic: get<boolean>('providers.routatic.enabled', true),
			copilot: get<boolean>('providers.copilot.enabled', true),
			direct: get<boolean>('providers.direct.enabled', true),
		},
		daemonEnabled: get<boolean>('daemon.enabled', base.daemonEnabled),
		daemonHost: get<string>('daemon.host', base.daemonHost) || base.daemonHost,
		daemonBindHosts: (() => {
			const configured = get<string[]>('daemon.bindHosts', []);
			return Array.isArray(configured) && configured.length > 0 ? configured.map(String).filter(Boolean) : base.daemonBindHosts;
		})(),
		daemonPort: get<number>('daemon.port', base.daemonPort),
		daemonToken: get<string>('daemon.token', '') || base.daemonToken,
		notificationProfile: get<NotificationProfileMode>('notifications.profile', base.notificationProfile),
		desktopNotifications: get<boolean>('notifications.desktop', base.desktopNotifications),
		minimumNotificationSeverity: get<'info' | 'warning' | 'error' | 'critical'>(
			'notifications.minimumSeverity',
			base.minimumNotificationSeverity,
		),
		notificationCooldownMinutes: get<number>(
			'notifications.cooldownMinutes',
			base.notificationCooldownMinutes,
		),
		quietHoursStart: (() => {
			const v = get<number>('notifications.quietHoursStart', -1);
			return v >= 0 && v <= 23 ? v : base.quietHoursStart;
		})(),
		quietHoursEnd: (() => {
			const v = get<number>('notifications.quietHoursEnd', -1);
			return v >= 0 && v <= 23 ? v : base.quietHoursEnd;
		})(),
		ntfyUrl: get<string>('notifications.ntfyUrl', '') || base.ntfyUrl,
		ntfyTopic: get<string>('notifications.ntfyTopic', '') || base.ntfyTopic,
		ollamaUrl: get<string>('localLlm.ollamaUrl', base.ollamaUrl) || base.ollamaUrl,
		ollamaModel: get<string>('localLlm.model', base.ollamaModel) || base.ollamaModel,
		kanbanFilePath: get<string>('kanban.filePath', '') || base.kanbanFilePath,
		githubRepo: get<string>('kanban.githubRepo', '') || base.githubRepo,
		githubRepos: (() => {
			const configured = get<string[]>('kanban.githubRepos', []);
			return Array.isArray(configured) && configured.length > 0 ? configured.map(String).filter(Boolean) : base.githubRepos;
		})(),
		githubProjects: (() => {
			const configured = get<string[]>('kanban.githubProjects', []);
			return Array.isArray(configured) && configured.length > 0 ? configured.map(String).filter(Boolean) : base.githubProjects;
		})(),
		githubAutoDiscoverSubmodules: get<boolean>(
			'kanban.autoDiscoverSubmodules',
			base.githubAutoDiscoverSubmodules,
		),
		linearApiKey: get<string>('kanban.linearApiKey', '') || base.linearApiKey,
		notionApiKey: get<string>('kanban.notionApiKey', '') || base.notionApiKey,
		notionDatabaseId: get<string>('kanban.notionDatabaseId', '') || base.notionDatabaseId,
	};
}

export { windowPreference };

export async function setProviderEnabled(id: ProviderId, enabled: boolean): Promise<void> {
	await vscode.workspace
		.getConfiguration()
		.update(`${CONFIG_SECTION}.providers.${id}.enabled`, enabled, vscode.ConfigurationTarget.Global);
}
