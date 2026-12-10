import * as vscode from 'vscode';
import {
	DEFAULT_CORE_CONFIG,
	loadCoreConfig,
	windowPreference,
	type AggregateMode,
	type ColorSource,
	type CoreConfig,
	type StatusBarMode,
} from './core/config';
import type { ProviderId } from './providers/types';

export const CONFIG_SECTION = 'claude-usage-monitor';

export type { AggregateMode, ColorSource, StatusBarMode };
export type ExtensionConfig = CoreConfig;

export function readConfig(): ExtensionConfig {
	const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
	const workspaceFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
	const base = loadCoreConfig(workspaceFolder);

	return {
		...base,
		mode: cfg.get<StatusBarMode>('statusBar', base.mode),
		colorSource: cfg.get<ColorSource>('statusBarColorFrom', base.colorSource),
		aggregate: cfg.get<AggregateMode>('statusBarAggregate', base.aggregate),
		warningThreshold: cfg.get<number>('warningThreshold', base.warningThreshold),
		errorThreshold: cfg.get<number>('errorThreshold', base.errorThreshold),
		clockFormat: cfg.get<'auto' | '12h' | '24h'>('clockFormat', base.clockFormat),
		codexPath: cfg.get<string>('codexPath', '') || base.codexPath,
		routaticDbPath: cfg.get<string>('routaticDbPath', '') || base.routaticDbPath,
		copilotToken: cfg.get<string>('copilotToken', '') || base.copilotToken,
		directApiKeys: {
			deepseek: cfg.get<string>('directApis.deepseekKey', '') || base.directApiKeys.deepseek,
			kimi: cfg.get<string>('directApis.kimiKey', '') || base.directApiKeys.kimi,
			minimax: cfg.get<string>('directApis.minimaxKey', '') || base.directApiKeys.minimax,
			glm: cfg.get<string>('directApis.glmKey', '') || base.directApiKeys.glm,
			qwen: cfg.get<string>('directApis.qwenKey', '') || base.directApiKeys.qwen,
		},
		directApiBudgetUsd: cfg.get<number>('directApis.budgetUsd', base.directApiBudgetUsd),
		routaticLimits: {
			fiveHour: cfg.get<number>('routaticLimits.fiveHour', DEFAULT_CORE_CONFIG.routaticLimits.fiveHour),
			weekly: cfg.get<number>('routaticLimits.weekly', DEFAULT_CORE_CONFIG.routaticLimits.weekly),
			monthly: cfg.get<number>('routaticLimits.monthly', DEFAULT_CORE_CONFIG.routaticLimits.monthly),
		},
		enabled: {
			claude: cfg.get<boolean>('providers.claude.enabled', true),
			codex: cfg.get<boolean>('providers.codex.enabled', true),
			routatic: cfg.get<boolean>('providers.routatic.enabled', true),
			copilot: cfg.get<boolean>('providers.copilot.enabled', true),
			direct: cfg.get<boolean>('providers.direct.enabled', true),
		},
		daemonEnabled: cfg.get<boolean>('daemon.enabled', base.daemonEnabled),
		daemonHost: cfg.get<string>('daemon.host', base.daemonHost) || base.daemonHost,
		daemonPort: cfg.get<number>('daemon.port', base.daemonPort),
		daemonToken: cfg.get<string>('daemon.token', '') || base.daemonToken,
		desktopNotifications: cfg.get<boolean>('notifications.desktop', base.desktopNotifications),
		minimumNotificationSeverity: cfg.get<'info' | 'warning' | 'error' | 'critical'>(
			'notifications.minimumSeverity',
			base.minimumNotificationSeverity,
		),
		notificationCooldownMinutes: cfg.get<number>(
			'notifications.cooldownMinutes',
			base.notificationCooldownMinutes,
		),
		quietHoursStart: (() => {
			const v = cfg.get<number>('notifications.quietHoursStart', -1);
			return v >= 0 && v <= 23 ? v : base.quietHoursStart;
		})(),
		quietHoursEnd: (() => {
			const v = cfg.get<number>('notifications.quietHoursEnd', -1);
			return v >= 0 && v <= 23 ? v : base.quietHoursEnd;
		})(),
		ntfyUrl: cfg.get<string>('notifications.ntfyUrl', '') || base.ntfyUrl,
		ntfyTopic: cfg.get<string>('notifications.ntfyTopic', '') || base.ntfyTopic,
		ollamaUrl: cfg.get<string>('localLlm.ollamaUrl', base.ollamaUrl) || base.ollamaUrl,
		ollamaModel: cfg.get<string>('localLlm.model', base.ollamaModel) || base.ollamaModel,
		kanbanFilePath: cfg.get<string>('kanban.filePath', '') || base.kanbanFilePath,
		githubRepo: cfg.get<string>('kanban.githubRepo', '') || base.githubRepo,
		linearApiKey: cfg.get<string>('kanban.linearApiKey', '') || base.linearApiKey,
		notionApiKey: cfg.get<string>('kanban.notionApiKey', '') || base.notionApiKey,
		notionDatabaseId: cfg.get<string>('kanban.notionDatabaseId', '') || base.notionDatabaseId,
	};
}

export { windowPreference };

export async function setProviderEnabled(id: ProviderId, enabled: boolean): Promise<void> {
	await vscode.workspace
		.getConfiguration()
		.update(`${CONFIG_SECTION}.providers.${id}.enabled`, enabled, vscode.ConfigurationTarget.Global);
}
