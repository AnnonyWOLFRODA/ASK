import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ProviderId } from '../providers/types';

export type StatusBarMode = '5h' | '7d' | 'both';
export type ColorSource = '5h' | '7d' | 'max';
export type AggregateMode = 'average' | 'max' | 'perProvider';

export interface DirectApiKeys {
	deepseek: string;
	kimi: string;
	minimax: string;
	glm: string;
	qwen: string;
}

export interface CoreConfig {
	mode: StatusBarMode;
	colorSource: ColorSource;
	aggregate: AggregateMode;
	warningThreshold: number;
	errorThreshold: number;
	clockFormat: 'auto' | '12h' | '24h';
	codexPath: string;
	routaticDbPath: string;
	copilotToken: string;
	directApiKeys: DirectApiKeys;
	directApiBudgetUsd: number;
	routaticLimits: { fiveHour: number; weekly: number; monthly: number };
	enabled: Record<ProviderId, boolean>;
	workspaceRoot: string;
	daemonEnabled: boolean;
	daemonHost: string;
	daemonPort: number;
	daemonToken: string;
	lockLeaseMs: number;
	lockDebounceMinMs: number;
	lockDebounceMaxMs: number;
	desktopNotifications: boolean;
	minimumNotificationSeverity: 'info' | 'warning' | 'error' | 'critical';
	notificationCooldownMinutes: number;
	quietHoursStart: number | null;
	quietHoursEnd: number | null;
	ntfyUrl: string;
	ntfyTopic: string;
	ollamaUrl: string;
	ollamaModel: string;
	kanbanFilePath: string;
	githubRepo: string;
	linearApiKey: string;
	notionApiKey: string;
	notionDatabaseId: string;
}

export const DEFAULT_CORE_CONFIG: CoreConfig = {
	mode: '5h',
	colorSource: 'max',
	aggregate: 'average',
	warningThreshold: 60,
	errorThreshold: 80,
	clockFormat: 'auto',
	codexPath: '',
	routaticDbPath: '',
	copilotToken: '',
	directApiKeys: {
		deepseek: '',
		kimi: '',
		minimax: '',
		glm: '',
		qwen: '',
	},
	directApiBudgetUsd: 20,
	routaticLimits: { fiveHour: 12, weekly: 30, monthly: 60 },
	enabled: {
		claude: true,
		codex: true,
		routatic: true,
		copilot: true,
		direct: true,
	},
	workspaceRoot: '',
	daemonEnabled: true,
	daemonHost: '127.0.0.1',
	daemonPort: 4848,
	daemonToken: '',
	lockLeaseMs: 15000,
	lockDebounceMinMs: 300,
	lockDebounceMaxMs: 350,
	desktopNotifications: true,
	minimumNotificationSeverity: 'warning',
	notificationCooldownMinutes: 15,
	quietHoursStart: null,
	quietHoursEnd: null,
	ntfyUrl: '',
	ntfyTopic: '',
	ollamaUrl: 'http://127.0.0.1:11434',
	ollamaModel: 'qwen2.5-coder:7b',
	kanbanFilePath: '',
	githubRepo: '',
	linearApiKey: '',
	notionApiKey: '',
	notionDatabaseId: '',
};

export function cocrutvHomeDir(): string {
	return process.env.COCRUTV_HOME || path.join(os.homedir(), '.cocrutv');
}

export function coreConfigPath(): string {
	return path.join(cocrutvHomeDir(), 'config.json');
}

function readJsonFileSafe(filePath: string): Partial<CoreConfig> {
	try {
		if (!fs.existsSync(filePath)) {
			return {};
		}
		const raw = fs.readFileSync(filePath, 'utf-8');
		const parsed = JSON.parse(raw);
		return typeof parsed === 'object' && parsed !== null ? parsed : {};
	} catch {
		return {};
	}
}

function envStr(key: string): string | undefined {
	const v = process.env[key];
	return v !== undefined && v.trim() ? v.trim() : undefined;
}

function envNum(key: string): number | undefined {
	const v = process.env[key];
	if (!v) {
		return undefined;
	}
	const n = Number(v);
	return Number.isFinite(n) ? n : undefined;
}

function envBool(key: string): boolean | undefined {
	const v = process.env[key];
	if (v === undefined) {
		return undefined;
	}
	if (v.toLowerCase() === 'true' || v === '1') {
		return true;
	}
	if (v.toLowerCase() === 'false' || v === '0') {
		return false;
	}
	return undefined;
}

export function loadCoreConfig(workspaceRoot?: string): CoreConfig {
	const fileCfg = readJsonFileSafe(coreConfigPath());
	const effectiveWorkspace =
		workspaceRoot ||
		envStr('COCRUTV_WORKSPACE') ||
		fileCfg.workspaceRoot ||
		process.cwd();

	return {
		...DEFAULT_CORE_CONFIG,
		...fileCfg,
		workspaceRoot: effectiveWorkspace,
		codexPath: envStr('COCRUTV_CODEX_PATH') ?? fileCfg.codexPath ?? DEFAULT_CORE_CONFIG.codexPath,
		routaticDbPath:
			envStr('ROUTATIC_DB_PATH') ??
			envStr('COCRUTV_ROUTATIC_DB_PATH') ??
			fileCfg.routaticDbPath ??
			DEFAULT_CORE_CONFIG.routaticDbPath,
		copilotToken:
			envStr('COCRUTV_COPILOT_TOKEN') ??
			envStr('COPILOT_GITHUB_TOKEN') ??
			envStr('COPILOT_TOKEN') ??
			fileCfg.copilotToken ??
			DEFAULT_CORE_CONFIG.copilotToken,
		directApiKeys: {
			deepseek:
				envStr('DEEPSEEK_API_KEY') ??
				fileCfg.directApiKeys?.deepseek ??
				DEFAULT_CORE_CONFIG.directApiKeys.deepseek,
			kimi:
				envStr('KIMI_API_KEY') ??
				envStr('MOONSHOT_API_KEY') ??
				fileCfg.directApiKeys?.kimi ??
				DEFAULT_CORE_CONFIG.directApiKeys.kimi,
			minimax:
				envStr('MINIMAX_API_KEY') ??
				fileCfg.directApiKeys?.minimax ??
				DEFAULT_CORE_CONFIG.directApiKeys.minimax,
			glm:
				envStr('GLM_API_KEY') ??
				envStr('ZHIPUAI_API_KEY') ??
				fileCfg.directApiKeys?.glm ??
				DEFAULT_CORE_CONFIG.directApiKeys.glm,
			qwen:
				envStr('DASHSCOPE_API_KEY') ??
				envStr('QWEN_API_KEY') ??
				fileCfg.directApiKeys?.qwen ??
				DEFAULT_CORE_CONFIG.directApiKeys.qwen,
		},
		directApiBudgetUsd:
			envNum('COCRUTV_DIRECT_BUDGET_USD') ??
			fileCfg.directApiBudgetUsd ??
			DEFAULT_CORE_CONFIG.directApiBudgetUsd,
		routaticLimits: {
			...DEFAULT_CORE_CONFIG.routaticLimits,
			...(fileCfg.routaticLimits ?? {}),
		},
		enabled: {
			...DEFAULT_CORE_CONFIG.enabled,
			...(fileCfg.enabled ?? {}),
		},
		daemonEnabled:
			envBool('COCRUTV_DAEMON_ENABLED') ??
			fileCfg.daemonEnabled ??
			DEFAULT_CORE_CONFIG.daemonEnabled,
		daemonHost:
			envStr('COCRUTV_DAEMON_HOST') ??
			fileCfg.daemonHost ??
			DEFAULT_CORE_CONFIG.daemonHost,
		daemonPort:
			envNum('COCRUTV_DAEMON_PORT') ??
			fileCfg.daemonPort ??
			DEFAULT_CORE_CONFIG.daemonPort,
		daemonToken:
			envStr('COCRUTV_DAEMON_TOKEN') ??
			fileCfg.daemonToken ??
			DEFAULT_CORE_CONFIG.daemonToken,
		desktopNotifications:
			envBool('COCRUTV_DESKTOP_NOTIFICATIONS') ??
			fileCfg.desktopNotifications ??
			DEFAULT_CORE_CONFIG.desktopNotifications,
		minimumNotificationSeverity:
			(envStr('COCRUTV_MIN_NOTIFICATION_SEVERITY') as CoreConfig['minimumNotificationSeverity'] | undefined) ??
			fileCfg.minimumNotificationSeverity ??
			DEFAULT_CORE_CONFIG.minimumNotificationSeverity,
		notificationCooldownMinutes:
			envNum('COCRUTV_NOTIFICATION_COOLDOWN_MINUTES') ??
			fileCfg.notificationCooldownMinutes ??
			DEFAULT_CORE_CONFIG.notificationCooldownMinutes,
		quietHoursStart:
			envNum('COCRUTV_QUIET_HOURS_START') ?? fileCfg.quietHoursStart ?? DEFAULT_CORE_CONFIG.quietHoursStart,
		quietHoursEnd:
			envNum('COCRUTV_QUIET_HOURS_END') ?? fileCfg.quietHoursEnd ?? DEFAULT_CORE_CONFIG.quietHoursEnd,
		ntfyUrl: envStr('COCRUTV_NTFY_URL') ?? envStr('NTFY_URL') ?? fileCfg.ntfyUrl ?? DEFAULT_CORE_CONFIG.ntfyUrl,
		ntfyTopic:
			envStr('COCRUTV_NTFY_TOPIC') ?? envStr('NTFY_TOPIC') ?? fileCfg.ntfyTopic ?? DEFAULT_CORE_CONFIG.ntfyTopic,
		ollamaUrl:
			envStr('COCRUTV_OLLAMA_URL') ?? envStr('OLLAMA_HOST') ?? fileCfg.ollamaUrl ?? DEFAULT_CORE_CONFIG.ollamaUrl,
		ollamaModel:
			envStr('COCRUTV_OLLAMA_MODEL') ?? fileCfg.ollamaModel ?? DEFAULT_CORE_CONFIG.ollamaModel,
		kanbanFilePath:
			envStr('COCRUTV_KANBAN_FILE') ?? fileCfg.kanbanFilePath ?? DEFAULT_CORE_CONFIG.kanbanFilePath,
		githubRepo:
			envStr('COCRUTV_GITHUB_REPO') ?? fileCfg.githubRepo ?? DEFAULT_CORE_CONFIG.githubRepo,
		linearApiKey:
			envStr('LINEAR_API_KEY') ?? fileCfg.linearApiKey ?? DEFAULT_CORE_CONFIG.linearApiKey,
		notionApiKey:
			envStr('NOTION_API_KEY') ?? fileCfg.notionApiKey ?? DEFAULT_CORE_CONFIG.notionApiKey,
		notionDatabaseId:
			envStr('NOTION_DATABASE_ID') ?? fileCfg.notionDatabaseId ?? DEFAULT_CORE_CONFIG.notionDatabaseId,
	};
}

export function redactSecrets(input: string): string {
	if (!input) {
		return input;
	}
	return input
		.replace(/\bsk-[A-Za-z0-9_-]{12,}/g, '[REDACTED]')
		.replace(/\blin_api_[A-Za-z0-9_-]{8,}/g, '[REDACTED]')
		.replace(/\b(?:ntn|secret)_[A-Za-z0-9_-]{12,}/g, '[REDACTED]')
		.replace(/\bgh[pousr]_[A-Za-z0-9_]{12,}/g, '[REDACTED]')
		.replace(/\bgithub_pat_[A-Za-z0-9_]{12,}/g, '[REDACTED]')
		.replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
		.replace(
			/(\b(?:api[_-]?key|token|secret|password|authorization|authToken|peerToken)\b\s*[=:"']+\s*)[A-Za-z0-9._~+/-]{8,}/gi,
			'$1[REDACTED]',
		);
}

export function saveCoreConfig(partial: Partial<CoreConfig>, configFile = coreConfigPath()): CoreConfig {
	const dir = path.dirname(configFile);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const current = readJsonFileSafe(configFile);
	const merged: Partial<CoreConfig> = {
		...current,
		...partial,
		directApiKeys: {
			...DEFAULT_CORE_CONFIG.directApiKeys,
			...(current.directApiKeys ?? {}),
			...(partial.directApiKeys ?? {}),
		},
		routaticLimits: {
			...DEFAULT_CORE_CONFIG.routaticLimits,
			...(current.routaticLimits ?? {}),
			...(partial.routaticLimits ?? {}),
		},
		enabled: {
			...DEFAULT_CORE_CONFIG.enabled,
			...(current.enabled ?? {}),
			...(partial.enabled ?? {}),
		},
	};
	fs.writeFileSync(configFile, JSON.stringify(merged, null, 2), { encoding: 'utf-8', mode: 0o600 });
	try {
		fs.chmodSync(configFile, 0o600);
	} catch {
		/* best effort on non-POSIX filesystems */
	}
	return { ...DEFAULT_CORE_CONFIG, ...merged } as CoreConfig;
}

/** Maps the user-facing window preference onto `selectWindow`'s vocabulary. */
export function windowPreference(source: ColorSource): 'short' | 'long' | 'max' {
	if (source === '5h') {
		return 'short';
	}
	if (source === '7d') {
		return 'long';
	}
	return 'max';
}
