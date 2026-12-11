import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ProviderId } from '../providers/types';

export type StatusBarMode = '5h' | '7d' | 'both';
export type ColorSource = '5h' | '7d' | 'max';
export type AggregateMode = 'average' | 'max' | 'perProvider';
export type NotificationProfileMode = 'autonomous' | 'balanced' | 'debug';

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
	antigravityPath: string;
	routaticDbPath: string;
	copilotToken: string;
	directApiKeys: DirectApiKeys;
	directApiBudgetUsd: number;
	routaticLimits: { fiveHour: number; weekly: number; monthly: number };
	enabled: Record<ProviderId, boolean>;
	workspaceRoot: string;
	daemonEnabled: boolean;
	daemonHost: string;
	/** Optional explicit list of interfaces to listen on simultaneously (e.g. ['127.0.0.1', '10.8.0.1']). Never implicitly binds 0.0.0.0. */
	daemonBindHosts: string[];
	daemonPort: number;
	daemonToken: string;
	lockLeaseMs: number;
	lockDebounceMinMs: number;
	lockDebounceMaxMs: number;
	notificationProfile: NotificationProfileMode;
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
	/** Additional GitHub repositories (owner/repo) to aggregate in Kanban. */
	githubRepos: string[];
	/** GitHub Projects v2 references (e.g. 'owner/projects/1', 'AnnonyWOLFRODA/1', or project URL) to aggregate. */
	githubProjects: string[];
	/** Whether to auto-discover GitHub repos from `.gitmodules` submodules in the workspace. */
	githubAutoDiscoverSubmodules: boolean;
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
	antigravityPath: '',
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
		antigravity: true,
		routatic: true,
		copilot: true,
		direct: true,
	},
	workspaceRoot: '',
	daemonEnabled: true,
	daemonHost: '127.0.0.1',
	daemonBindHosts: [],
	daemonPort: 4848,
	daemonToken: '',
	lockLeaseMs: 15000,
	lockDebounceMinMs: 300,
	lockDebounceMaxMs: 350,
	notificationProfile: 'balanced',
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
	githubRepos: [],
	githubProjects: [],
	githubAutoDiscoverSubmodules: true,
	linearApiKey: '',
	notionApiKey: '',
	notionDatabaseId: '',
};

/**
 * Resolves the canonical ASK data directory (`~/.ask` or `$ASK_HOME`).
 * Temporary compatibility alias: honors `$COCRUTV_HOME` if `$ASK_HOME` is unset,
 * and transparently reads an unmigrated `~/.cocrutv` directory until `migrateLegacyHomeDir()`
 * copies it safely into `~/.ask`.
 */
export function askHomeDir(): string {
	if (process.env.ASK_HOME && process.env.ASK_HOME.trim()) {
		return process.env.ASK_HOME.trim();
	}
	if (process.env.COCRUTV_HOME && process.env.COCRUTV_HOME.trim()) {
		return process.env.COCRUTV_HOME.trim();
	}
	const canonical = path.join(os.homedir(), '.ask');
	const legacy = path.join(os.homedir(), '.cocrutv');
	if (!fs.existsSync(canonical) && fs.existsSync(legacy)) {
		return legacy;
	}
	return canonical;
}

/** @deprecated Temporary compatibility alias — prefer `askHomeDir()`. */
export function cocrutvHomeDir(): string {
	return askHomeDir();
}

export interface LegacyHomeMigrationResult {
	status: 'migrated' | 'already_migrated' | 'no_legacy_data' | 'dry_run';
	sourceDir: string;
	targetDir: string;
	copiedFiles: string[];
	skippedFiles: string[];
	stoppedLegacyDaemonPid?: number;
	walCheckpointed?: boolean;
	sqliteIntegrityOk?: boolean | 'skipped';
}

function isPidAliveSync(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) {
		return false;
	}
	try {
		process.kill(pid, 0);
	} catch {
		return false;
	}
	// On Linux, a terminated child awaiting waitpid() is a zombie ('Z') and still responds to kill(pid, 0)
	if (process.platform === 'linux') {
		try {
			const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf-8');
			const closeParen = stat.lastIndexOf(')');
			if (closeParen >= 0) {
				const stateChar = stat.slice(closeParen + 2, closeParen + 3);
				if (stateChar === 'Z' || stateChar === 'X') {
					return false;
				}
			}
		} catch {
			return false;
		}
	}
	return true;
}

function sleepSync(ms: number): void {
	try {
		const sab = new SharedArrayBuffer(4);
		Atomics.wait(new Int32Array(sab), 0, 0, ms);
	} catch {
		const end = Date.now() + ms;
		while (Date.now() < end) {
			/* busy fallback */
		}
	}
}

/**
 * Stops any legacy background daemon recorded in `<legacyDir>/daemon.json` so that
 * no stale COCRUTV daemon can keep running in parallel or emit duplicate notifications,
 * and ensures SQLite WAL handles are released before migration.
 */
export function stopLegacyDaemonIfRunning(
	legacyDir = path.join(os.homedir(), '.cocrutv'),
	dryRun = false,
): { found: boolean; stoppedPid?: number } {
	const metaPath = path.join(legacyDir, 'daemon.json');
	if (!fs.existsSync(metaPath)) {
		return { found: false };
	}
	try {
		const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8')) as { pid?: number };
		const pid = typeof meta.pid === 'number' ? meta.pid : 0;
		if (!isPidAliveSync(pid)) {
			if (!dryRun) {
				try {
					fs.unlinkSync(metaPath);
				} catch {
					/* ignore */
				}
			}
			return { found: false };
		}
		if (dryRun) {
			return { found: true, stoppedPid: pid };
		}
		try {
			process.kill(pid, 'SIGTERM');
		} catch {
			/* ignore */
		}
		for (let i = 0; i < 20 && isPidAliveSync(pid); i++) {
			sleepSync(100);
		}
		if (isPidAliveSync(pid)) {
			try {
				process.kill(pid, 'SIGKILL');
			} catch {
				/* ignore */
			}
			for (let i = 0; i < 10 && isPidAliveSync(pid); i++) {
				sleepSync(100);
			}
		}
		try {
			fs.unlinkSync(metaPath);
		} catch {
			/* ignore */
		}
		return { found: true, stoppedPid: pid };
	} catch {
		return { found: false };
	}
}

function checkpointSqliteWal(dbFilePath: string): boolean {
	if (!fs.existsSync(dbFilePath)) {
		return false;
	}
	try {
		const sqliteMod = require('node:sqlite') as {
			DatabaseSync?: new (p: string) => { exec(sql: string): void; close(): void };
		};
		if (!sqliteMod?.DatabaseSync) {
			return false;
		}
		const db = new sqliteMod.DatabaseSync(dbFilePath);
		try {
			db.exec('PRAGMA busy_timeout = 5000;');
			db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
		} finally {
			db.close();
		}
		return true;
	} catch {
		return false;
	}
}

function verifySqliteIntegrity(dbFilePath: string): boolean | 'skipped' {
	if (!fs.existsSync(dbFilePath)) {
		return 'skipped';
	}
	try {
		const sqliteMod = require('node:sqlite') as {
			DatabaseSync?: new (p: string) => {
				prepare(sql: string): { get(): Record<string, unknown> | undefined };
				close(): void;
			};
		};
		if (!sqliteMod?.DatabaseSync) {
			return 'skipped';
		}
		const db = new sqliteMod.DatabaseSync(dbFilePath);
		try {
			const row = db.prepare('PRAGMA integrity_check').get();
			const val = row ? String(Object.values(row)[0] ?? '').toLowerCase() : '';
			return val === 'ok';
		} finally {
			db.close();
		}
	} catch {
		return false;
	}
}

function copyDirRecursiveNonDestructive(
	srcDir: string,
	dstDir: string,
	relPrefix: string,
	copied: string[],
	skipped: string[],
	dryRun: boolean,
	skipWalSidecars: boolean,
): void {
	if (!dryRun) {
		fs.mkdirSync(dstDir, { recursive: true, mode: 0o700 });
	}
	for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
		const name = entry.name;
		// Skip ephemeral runtime tokens, stale daemon PID files, launcher binaries & checkpointed WAL sidecars
		if (
			name === 'daemon-admin.token' ||
			name === 'daemon.json' ||
			name === 'bin' ||
			name === '.migrated-from-cocrutv' ||
			(skipWalSidecars && (name === 'state.db-wal' || name === 'state.db-shm'))
		) {
			skipped.push(relPrefix ? `${relPrefix}/${name}` : name);
			continue;
		}
		const srcPath = path.join(srcDir, name);
		const dstPath = path.join(dstDir, name);
		const rel = relPrefix ? `${relPrefix}/${name}` : name;
		if (entry.isDirectory()) {
			copyDirRecursiveNonDestructive(srcPath, dstPath, rel, copied, skipped, dryRun, false);
		} else if (entry.isFile()) {
			if (fs.existsSync(dstPath)) {
				skipped.push(rel);
				continue;
			}
			if (!dryRun) {
				fs.copyFileSync(srcPath, dstPath);
				try {
					fs.chmodSync(dstPath, 0o600);
				} catch {
					/* non-POSIX */
				}
			}
			copied.push(rel);
		}
	}
}

/**
 * Safe, non-destructive, idempotent migration from legacy `~/.cocrutv` to canonical `~/.ask`.
 * - Stops any active legacy daemon (`daemon.json`) before touching SQLite to avoid dual-daemon races
 *   and duplicate notifications.
 * - Checkpoints SQLite WAL (`PRAGMA wal_checkpoint(TRUNCATE)`) before copying `state.db` and verifies
 *   `PRAGMA integrity_check` on the migrated database.
 * - Preserves ALL databases, policies, missions, quotas, backups, and secrets. Never deletes the legacy
 *   folder so rollback remains trivial.
 */
export function migrateLegacyHomeDir(options: {
	legacyDir?: string;
	targetDir?: string;
	dryRun?: boolean;
} = {}): LegacyHomeMigrationResult {
	const sourceDir = path.resolve(options.legacyDir ?? path.join(os.homedir(), '.cocrutv'));
	const targetDir = path.resolve(options.targetDir ?? path.join(os.homedir(), '.ask'));
	const dryRun = Boolean(options.dryRun);
	const copiedFiles: string[] = [];
	const skippedFiles: string[] = [];

	if (sourceDir === targetDir || !fs.existsSync(sourceDir)) {
		return { status: 'no_legacy_data', sourceDir, targetDir, copiedFiles, skippedFiles };
	}

	// Even if already migrated, ensure no zombie legacy daemon is still running in parallel
	const daemonStop = stopLegacyDaemonIfRunning(sourceDir, dryRun);

	const receiptPath = path.join(targetDir, '.migrated-from-cocrutv');
	if (fs.existsSync(receiptPath)) {
		return {
			status: 'already_migrated',
			sourceDir,
			targetDir,
			copiedFiles,
			skippedFiles,
			stoppedLegacyDaemonPid: daemonStop.stoppedPid,
		};
	}

	const legacyDbPath = path.join(sourceDir, 'state.db');
	const walCheckpointed = !dryRun ? checkpointSqliteWal(legacyDbPath) : false;

	copyDirRecursiveNonDestructive(
		sourceDir,
		targetDir,
		'',
		copiedFiles,
		skippedFiles,
		dryRun,
		walCheckpointed,
	);

	if (dryRun) {
		return {
			status: 'dry_run',
			sourceDir,
			targetDir,
			copiedFiles,
			skippedFiles,
			stoppedLegacyDaemonPid: daemonStop.stoppedPid,
		};
	}

	const targetDbPath = path.join(targetDir, 'state.db');
	const sqliteIntegrityOk = copiedFiles.includes('state.db')
		? verifySqliteIntegrity(targetDbPath)
		: 'skipped';
	if (sqliteIntegrityOk === false) {
		throw new Error(`Migrated SQLite database at ${targetDbPath} failed PRAGMA integrity_check`);
	}

	if (copiedFiles.length === 0 && fs.existsSync(targetDbPath)) {
		return {
			status: 'already_migrated',
			sourceDir,
			targetDir,
			copiedFiles,
			skippedFiles,
			stoppedLegacyDaemonPid: daemonStop.stoppedPid,
			walCheckpointed,
			sqliteIntegrityOk,
		};
	}

	fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
	fs.writeFileSync(
		receiptPath,
		JSON.stringify(
			{
				migratedAt: Date.now(),
				sourceDir,
				targetDir,
				copiedFiles,
				stoppedLegacyDaemonPid: daemonStop.stoppedPid ?? null,
				walCheckpointed,
				sqliteIntegrityOk,
				note: 'Legacy directory was preserved untouched for safe rollback.',
			},
			null,
			2,
		) + '\n',
		{ encoding: 'utf-8', mode: 0o600 },
	);

	return {
		status: 'migrated',
		sourceDir,
		targetDir,
		copiedFiles,
		skippedFiles,
		stoppedLegacyDaemonPid: daemonStop.stoppedPid,
		walCheckpointed,
		sqliteIntegrityOk,
	};
}

export function coreConfigPath(homeDir = askHomeDir()): string {
	return path.join(homeDir, 'config.json');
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

function envStr(...keys: string[]): string | undefined {
	for (const key of keys) {
		const v = process.env[key];
		if (v !== undefined && v.trim()) {
			return v.trim();
		}
	}
	return undefined;
}

function envNum(...keys: string[]): number | undefined {
	for (const key of keys) {
		const v = process.env[key];
		if (!v) {
			continue;
		}
		const n = Number(v);
		if (Number.isFinite(n)) {
			return n;
		}
	}
	return undefined;
}

function envBool(...keys: string[]): boolean | undefined {
	for (const key of keys) {
		const v = process.env[key];
		if (v === undefined) {
			continue;
		}
		if (v.toLowerCase() === 'true' || v === '1') {
			return true;
		}
		if (v.toLowerCase() === 'false' || v === '0') {
			return false;
		}
	}
	return undefined;
}

function envList(...keys: string[]): string[] | undefined {
	for (const key of keys) {
		const v = process.env[key];
		if (v !== undefined) {
			return v
				.split(/[,\n;]+/)
				.map((s) => s.trim())
				.filter(Boolean);
		}
	}
	return undefined;
}

export function resolveDaemonBindHosts(
	cfg: Pick<CoreConfig, 'daemonHost' | 'daemonBindHosts'>,
	overrideHost?: string,
	overrideBindHosts?: string[],
): string[] {
	const raw =
		overrideBindHosts && overrideBindHosts.length > 0
			? overrideBindHosts
			: overrideHost && overrideHost.trim()
				? [overrideHost.trim()]
				: cfg.daemonBindHosts && cfg.daemonBindHosts.length > 0
					? cfg.daemonBindHosts
					: [cfg.daemonHost || '127.0.0.1'];
	const deduped: string[] = [];
	for (const item of raw) {
		const trimmed = String(item || '').trim();
		if (trimmed && !deduped.includes(trimmed)) {
			deduped.push(trimmed);
		}
	}
	return deduped.length > 0 ? deduped : ['127.0.0.1'];
}

export function isLoopbackHostAddress(host: string): boolean {
	const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
	return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '::ffff:127.0.0.1';
}

export function isWildcardHostAddress(host: string): boolean {
	const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
	return h === '0.0.0.0' || h === '::' || h === '*';
}

export function loadCoreConfig(workspaceRoot?: string): CoreConfig {
	const fileCfg = readJsonFileSafe(coreConfigPath());
	const effectiveWorkspace =
		workspaceRoot ||
		envStr('ASK_WORKSPACE', 'COCRUTV_WORKSPACE') ||
		fileCfg.workspaceRoot ||
		process.cwd();

	const rawProfile = envStr('ASK_NOTIFICATION_PROFILE') ?? fileCfg.notificationProfile;
	const notificationProfile: NotificationProfileMode =
		rawProfile === 'autonomous' || rawProfile === 'balanced' || rawProfile === 'debug'
			? rawProfile
			: DEFAULT_CORE_CONFIG.notificationProfile;

	return {
		...DEFAULT_CORE_CONFIG,
		...fileCfg,
		workspaceRoot: effectiveWorkspace,
		codexPath: envStr('ASK_CODEX_PATH', 'COCRUTV_CODEX_PATH') ?? fileCfg.codexPath ?? DEFAULT_CORE_CONFIG.codexPath,
		antigravityPath:
			envStr('ASK_ANTIGRAVITY_PATH') ?? fileCfg.antigravityPath ?? DEFAULT_CORE_CONFIG.antigravityPath,
		routaticDbPath:
			envStr('ASK_ROUTATIC_DB_PATH', 'ROUTATIC_DB_PATH', 'COCRUTV_ROUTATIC_DB_PATH') ??
			fileCfg.routaticDbPath ??
			DEFAULT_CORE_CONFIG.routaticDbPath,
		copilotToken:
			envStr('ASK_COPILOT_TOKEN', 'COCRUTV_COPILOT_TOKEN', 'COPILOT_GITHUB_TOKEN', 'COPILOT_TOKEN') ??
			fileCfg.copilotToken ??
			DEFAULT_CORE_CONFIG.copilotToken,
		directApiKeys: {
			deepseek:
				envStr('DEEPSEEK_API_KEY') ??
				fileCfg.directApiKeys?.deepseek ??
				DEFAULT_CORE_CONFIG.directApiKeys.deepseek,
			kimi:
				envStr('KIMI_API_KEY', 'MOONSHOT_API_KEY') ??
				fileCfg.directApiKeys?.kimi ??
				DEFAULT_CORE_CONFIG.directApiKeys.kimi,
			minimax:
				envStr('MINIMAX_API_KEY') ??
				fileCfg.directApiKeys?.minimax ??
				DEFAULT_CORE_CONFIG.directApiKeys.minimax,
			glm:
				envStr('GLM_API_KEY', 'ZHIPUAI_API_KEY') ??
				fileCfg.directApiKeys?.glm ??
				DEFAULT_CORE_CONFIG.directApiKeys.glm,
			qwen:
				envStr('DASHSCOPE_API_KEY', 'QWEN_API_KEY') ??
				fileCfg.directApiKeys?.qwen ??
				DEFAULT_CORE_CONFIG.directApiKeys.qwen,
		},
		directApiBudgetUsd:
			envNum('ASK_DIRECT_BUDGET_USD', 'COCRUTV_DIRECT_BUDGET_USD') ??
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
			envBool('ASK_DAEMON_ENABLED', 'COCRUTV_DAEMON_ENABLED') ??
			fileCfg.daemonEnabled ??
			DEFAULT_CORE_CONFIG.daemonEnabled,
		daemonHost:
			envStr('ASK_DAEMON_HOST', 'COCRUTV_DAEMON_HOST') ??
			fileCfg.daemonHost ??
			DEFAULT_CORE_CONFIG.daemonHost,
		daemonBindHosts:
			envList('ASK_DAEMON_BIND_HOSTS') ??
			(Array.isArray(fileCfg.daemonBindHosts) ? fileCfg.daemonBindHosts.map(String).filter(Boolean) : DEFAULT_CORE_CONFIG.daemonBindHosts),
		daemonPort:
			envNum('ASK_DAEMON_PORT', 'COCRUTV_DAEMON_PORT') ??
			fileCfg.daemonPort ??
			DEFAULT_CORE_CONFIG.daemonPort,
		daemonToken:
			envStr('ASK_DAEMON_TOKEN', 'COCRUTV_DAEMON_TOKEN') ??
			fileCfg.daemonToken ??
			DEFAULT_CORE_CONFIG.daemonToken,
		notificationProfile,
		desktopNotifications:
			envBool('ASK_DESKTOP_NOTIFICATIONS', 'COCRUTV_DESKTOP_NOTIFICATIONS') ??
			fileCfg.desktopNotifications ??
			DEFAULT_CORE_CONFIG.desktopNotifications,
		minimumNotificationSeverity:
			(envStr('ASK_MIN_NOTIFICATION_SEVERITY', 'COCRUTV_MIN_NOTIFICATION_SEVERITY') as
				| CoreConfig['minimumNotificationSeverity']
				| undefined) ??
			fileCfg.minimumNotificationSeverity ??
			DEFAULT_CORE_CONFIG.minimumNotificationSeverity,
		notificationCooldownMinutes:
			envNum('ASK_NOTIFICATION_COOLDOWN_MINUTES', 'COCRUTV_NOTIFICATION_COOLDOWN_MINUTES') ??
			fileCfg.notificationCooldownMinutes ??
			DEFAULT_CORE_CONFIG.notificationCooldownMinutes,
		quietHoursStart:
			envNum('ASK_QUIET_HOURS_START', 'COCRUTV_QUIET_HOURS_START') ??
			fileCfg.quietHoursStart ??
			DEFAULT_CORE_CONFIG.quietHoursStart,
		quietHoursEnd:
			envNum('ASK_QUIET_HOURS_END', 'COCRUTV_QUIET_HOURS_END') ??
			fileCfg.quietHoursEnd ??
			DEFAULT_CORE_CONFIG.quietHoursEnd,
		ntfyUrl:
			envStr('ASK_NTFY_URL', 'COCRUTV_NTFY_URL', 'NTFY_URL') ??
			fileCfg.ntfyUrl ??
			DEFAULT_CORE_CONFIG.ntfyUrl,
		ntfyTopic:
			envStr('ASK_NTFY_TOPIC', 'COCRUTV_NTFY_TOPIC', 'NTFY_TOPIC') ??
			fileCfg.ntfyTopic ??
			DEFAULT_CORE_CONFIG.ntfyTopic,
		ollamaUrl:
			envStr('ASK_OLLAMA_URL', 'COCRUTV_OLLAMA_URL', 'OLLAMA_HOST') ??
			fileCfg.ollamaUrl ??
			DEFAULT_CORE_CONFIG.ollamaUrl,
		ollamaModel:
			envStr('ASK_OLLAMA_MODEL', 'COCRUTV_OLLAMA_MODEL') ??
			fileCfg.ollamaModel ??
			DEFAULT_CORE_CONFIG.ollamaModel,
		kanbanFilePath:
			envStr('ASK_KANBAN_FILE', 'COCRUTV_KANBAN_FILE') ??
			fileCfg.kanbanFilePath ??
			DEFAULT_CORE_CONFIG.kanbanFilePath,
		githubRepo:
			envStr('ASK_GITHUB_REPO', 'COCRUTV_GITHUB_REPO') ??
			fileCfg.githubRepo ??
			DEFAULT_CORE_CONFIG.githubRepo,
		githubRepos:
			envList('ASK_GITHUB_REPOS') ??
			(Array.isArray(fileCfg.githubRepos) ? fileCfg.githubRepos.map(String).filter(Boolean) : DEFAULT_CORE_CONFIG.githubRepos),
		githubProjects:
			envList('ASK_GITHUB_PROJECTS') ??
			(Array.isArray(fileCfg.githubProjects) ? fileCfg.githubProjects.map(String).filter(Boolean) : DEFAULT_CORE_CONFIG.githubProjects),
		githubAutoDiscoverSubmodules:
			envBool('ASK_GITHUB_AUTO_DISCOVER_SUBMODULES') ??
			fileCfg.githubAutoDiscoverSubmodules ??
			DEFAULT_CORE_CONFIG.githubAutoDiscoverSubmodules,
		linearApiKey:
			envStr('ASK_LINEAR_API_KEY', 'LINEAR_API_KEY') ??
			fileCfg.linearApiKey ??
			DEFAULT_CORE_CONFIG.linearApiKey,
		notionApiKey:
			envStr('ASK_NOTION_API_KEY', 'NOTION_API_KEY') ??
			fileCfg.notionApiKey ??
			DEFAULT_CORE_CONFIG.notionApiKey,
		notionDatabaseId:
			envStr('ASK_NOTION_DATABASE_ID', 'NOTION_DATABASE_ID') ??
			fileCfg.notionDatabaseId ??
			DEFAULT_CORE_CONFIG.notionDatabaseId,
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
		.replace(/\bask_[A-Za-z0-9_-]{12,}/g, '[REDACTED]')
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
