import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import * as vscode from 'vscode';
import { CONFIG_SECTION, LEGACY_CONFIG_SECTION, readConfig, setProviderEnabled } from './config';
import { redactSecrets } from './core/config';
import { CocrutvCore, CocrutvDaemonServer, readDaemonAdminToken } from './core/daemon';
import {
	applyIntegration,
	getDaemonProcessStatus,
	getDefaultBackupRoot,
	listIntegrationBackups,
	planIntegration,
	rollbackIntegration,
	runDoctor,
	startBackgroundDaemon,
} from './core/integrationManager';
import { installOrUpdateAsk, loadKitCatalog, syncKitProfile } from './core/kitManager';
import { buildExampleDevAutonomyMandates } from './core/mandateManager';
import { evaluateNotificationDelivery } from './core/notificationHub';
import {
	globalPolicyConfigPath,
	loadEffectivePolicy,
	projectPolicyConfigPath,
	savePolicyConfig,
	type EffortLevel,
	type ExecutionEngineId,
	type NotificationProfile,
	type OrchestrationProviderId,
} from './core/policyConfig';
import { discoverAvailableModels } from './core/projectGraph';
import type { EngineHealthStatus } from './core/providerAdapters';
import { detectGitHubRepoFromGitConfig } from './kanban/remoteConnectors';
import type { KanbanSource } from './kanban/types';
import { MODEL_PRICING, getDefaultMappings } from './providers/routatic';
import type { ProviderId, ProviderSnapshot } from './providers/types';
import { type CombinedState } from './registry';
import {
	UsagePanel,
	type PanelAvailableModel,
	type PanelProtectionSummary,
	type PanelSupervisionData,
} from './sessionPopover';
import { StatusBarManager } from './statusBar';

const SECRET_LINEAR_KEY = 'ask.secret.linearApiKey';
const SECRET_GITHUB_TOKEN = 'ask.secret.githubToken';
const SECRET_NOTION_KEY = 'ask.secret.notionApiKey';
const LEGACY_SECRET_LINEAR_KEY = 'cocrutv.secret.linearApiKey';
const LEGACY_SECRET_GITHUB_TOKEN = 'cocrutv.secret.githubToken';
const LEGACY_SECRET_NOTION_KEY = 'cocrutv.secret.notionApiKey';

const POLL_INTERVAL_MS = 2 * 60000;
const CACHE_TTL_MS = 115000;
const BACKOFF_STEPS_MS = [4 * 60000, 8 * 60000, 16 * 60000];
const SNAPSHOT_CACHE_KEY = 'ask.snapshots.v4';
const LEGACY_SNAPSHOT_CACHE_KEY = 'usageTracker.snapshots.v3';
const MAPPINGS_KEY = 'ask.modelMappings';
const LEGACY_MAPPINGS_KEY = 'claudeUsage.modelMappings';

interface CachedSnapshots {
	fetchedAt: number;
	providers: Record<string, { snapshot: ProviderSnapshot | null; error: string | null }>;
}

/** JSON round-trips turn Dates into strings; put them back. */
function reviveSnapshot(raw: ProviderSnapshot | null): ProviderSnapshot | null {
	if (!raw) {
		return null;
	}
	raw.fetchedAt = new Date(raw.fetchedAt);
	for (const window of raw.windows ?? []) {
		window.resetsAt = window.resetsAt ? new Date(window.resetsAt) : null;
		if (window.estimatedExhaustionAt) {
			window.estimatedExhaustionAt = new Date(window.estimatedExhaustionAt);
		}
	}
	return raw;
}

function inferModelFamily(modelId: string): string {
	const lower = modelId.toLowerCase();
	if (lower.includes('opus')) {
		return 'opus';
	}
	if (lower.includes('sonnet')) {
		return 'sonnet';
	}
	if (lower.includes('haiku') || lower.includes('flash') || lower.includes('mini') || lower.includes('luna')) {
		return 'haiku';
	}
	return 'custom';
}

function collectAvailableModels(combined: CombinedState): PanelAvailableModel[] {
	const discovered = discoverAvailableModels({
		providerStates: combined.providers,
		configuredMappings: combined.modelMappings,
		catalogModelIds: Object.keys(MODEL_PRICING),
	});
	return discovered.map((m) => ({
		id: m.id,
		name: m.name,
		provider: m.provider,
		origin: m.origin,
		availability: m.availability,
		compatibility: m.compatibility,
		description: m.description,
		isDefault: m.isDefault,
		family: inferModelFamily(m.id),
		connected: m.availability === 'connected',
	}));
}

export function activate(context: vscode.ExtensionContext) {
	const version =
		(context.extension?.packageJSON?.version as string | undefined) ?? '5.1.0';

	function getMappings(): CombinedState['modelMappings'] {
		const fromGlobal =
			context.globalState.get<CombinedState['modelMappings']>(MAPPINGS_KEY) ??
			context.globalState.get<CombinedState['modelMappings']>(LEGACY_MAPPINGS_KEY);
		if (fromGlobal && fromGlobal.length > 0) {
			return fromGlobal;
		}
		const fromConfig =
			vscode.workspace.getConfiguration(CONFIG_SECTION).get<CombinedState['modelMappings']>('modelMappings') ??
			vscode.workspace.getConfiguration(LEGACY_CONFIG_SECTION).get<CombinedState['modelMappings']>('modelMappings');
		if (fromConfig && fromConfig.length > 0) {
			return fromConfig;
		}
		return getDefaultMappings();
	}

	const core = new CocrutvCore({
		version,
		getConfig: readConfig,
		getModelMappings: getMappings,
		copilotTokenResolver: async () => {
			try {
				const session = await vscode.authentication.getSession('github', ['read:user'], {
					createIfNone: false,
				});
				return session?.accessToken ?? null;
			} catch {
				return null;
			}
		},
	});

	const secretCache = {
		linearApiKey: '',
		githubToken: '',
		notionApiKey: '',
	};

	async function syncKanbanSecrets(): Promise<void> {
		try {
			const wsCfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
			let linear =
				(await context.secrets.get(SECRET_LINEAR_KEY)) ??
				(await context.secrets.get(LEGACY_SECRET_LINEAR_KEY)) ??
				'';
			const github =
				(await context.secrets.get(SECRET_GITHUB_TOKEN)) ??
				(await context.secrets.get(LEGACY_SECRET_GITHUB_TOKEN)) ??
				'';
			let notion =
				(await context.secrets.get(SECRET_NOTION_KEY)) ??
				(await context.secrets.get(LEGACY_SECRET_NOTION_KEY)) ??
				'';
			// Idempotently migrate legacy SecretStorage keys to canonical `ask.secret.*` keys
			if (linear && !(await context.secrets.get(SECRET_LINEAR_KEY))) {
				await context.secrets.store(SECRET_LINEAR_KEY, linear);
			}
			if (github && !(await context.secrets.get(SECRET_GITHUB_TOKEN))) {
				await context.secrets.store(SECRET_GITHUB_TOKEN, github);
			}
			if (notion && !(await context.secrets.get(SECRET_NOTION_KEY))) {
				await context.secrets.store(SECRET_NOTION_KEY, notion);
			}

			const linearInspect = wsCfg.inspect<string>('kanban.linearApiKey');
			for (const [target, rawVal] of [
				[vscode.ConfigurationTarget.Global, linearInspect?.globalValue],
				[vscode.ConfigurationTarget.Workspace, linearInspect?.workspaceValue],
			] as const) {
				const trimmed = typeof rawVal === 'string' ? rawVal.trim() : '';
				if (trimmed) {
					if (!linear) {
						await context.secrets.store(SECRET_LINEAR_KEY, trimmed);
						linear = trimmed;
					}
					await wsCfg.update('kanban.linearApiKey', undefined, target);
				}
			}

			const notionInspect = wsCfg.inspect<string>('kanban.notionApiKey');
			for (const [target, rawVal] of [
				[vscode.ConfigurationTarget.Global, notionInspect?.globalValue],
				[vscode.ConfigurationTarget.Workspace, notionInspect?.workspaceValue],
			] as const) {
				const trimmed = typeof rawVal === 'string' ? rawVal.trim() : '';
				if (trimmed) {
					if (!notion) {
						await context.secrets.store(SECRET_NOTION_KEY, trimmed);
						notion = trimmed;
					}
					await wsCfg.update('kanban.notionApiKey', undefined, target);
				}
			}

			secretCache.linearApiKey = linear.trim();
			secretCache.githubToken = github.trim();
			secretCache.notionApiKey = notion.trim();
		} catch {
			// SecretStorage may be restricted in minimal test harnesses; env/config fallback remains active.
		}
	}

	core.kanban.setSecretResolver({
		getLinearApiKey: () => secretCache.linearApiKey,
		getGitHubToken: () => secretCache.githubToken || null,
		getNotionApiKey: () => secretCache.notionApiKey,
	});
	const secretsReady = syncKanbanSecrets();

	let daemon: CocrutvDaemonServer | null = null;
	let daemonUrl: string | null = null;
	let daemonDetached = false;
	let activeDaemonKey = '';
	let cachedEngines: EngineHealthStatus[] = [];

	function getWorkspaceRoot(): string {
		return (
			vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ||
			readConfig().workspaceRoot ||
			process.cwd()
		);
	}

	async function callDetachedDaemon(
		method: 'GET' | 'POST',
		endpoint: string,
		body?: Record<string, unknown>,
	): Promise<{ ok: boolean; status: number; data: Record<string, unknown> } | null> {
		if (!daemonDetached || !daemonUrl) {
			return null;
		}
		const cfg = readConfig();
		const target = new URL(endpoint, daemonUrl);
		const payload = body !== undefined ? JSON.stringify(body) : undefined;
		return new Promise((resolve) => {
			const headers: Record<string, string> = {};
			if (payload !== undefined) {
				headers['Content-Type'] = 'application/json';
				headers['Content-Length'] = String(Buffer.byteLength(payload));
			}
			if (cfg.daemonToken) {
				headers.Authorization = `Bearer ${cfg.daemonToken}`;
			}
			const adminToken = readDaemonAdminToken();
			if (adminToken) {
				headers['X-ASK-Admin-Token'] = adminToken;
			}
			const req = http.request(
				{
					hostname: target.hostname,
					port: target.port,
					path: `${target.pathname}${target.search}`,
					method,
					headers,
					timeout: 6000,
				},
				(res) => {
					let raw = '';
					res.on('data', (chunk) => (raw += chunk.toString()));
					res.on('end', () => {
						let parsed: Record<string, unknown> = {};
						try {
							parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
						} catch {
							parsed = {};
						}
						const status = res.statusCode ?? 0;
						resolve({ ok: status >= 200 && status < 300, status, data: parsed });
					});
				},
			);
			req.on('error', () => resolve(null));
			req.on('timeout', () => {
				req.destroy();
				resolve(null);
			});
			if (payload !== undefined) {
				req.write(payload);
			}
			req.end();
		});
	}

	async function ensureDaemonStarted(configChanged = false): Promise<void> {
		const cfg = readConfig();
		const nextKey = `${cfg.daemonHost}:${(cfg.daemonBindHosts || []).join(',')}:${cfg.daemonPort}:${cfg.daemonToken || ''}`;
		if (!cfg.daemonEnabled) {
			if (daemon) {
				await daemon.stop();
				daemon = null;
			}
			daemonUrl = null;
			daemonDetached = false;
			activeDaemonKey = '';
			applyState();
			return;
		}

		if (daemon && (!configChanged || activeDaemonKey === nextKey)) {
			return;
		}
		if (daemon && configChanged && activeDaemonKey !== nextKey) {
			await daemon.stop();
			daemon = null;
			daemonUrl = null;
		}

		const forceInProcess = process.env.ASK_INPROCESS_DAEMON === '1' || process.env.COCRUTV_INPROCESS_DAEMON === '1';
		if (!forceInProcess) {
			try {
				const existing = await getDaemonProcessStatus(cfg.daemonHost, cfg.daemonPort);
				if (existing.running && existing.healthy && existing.url) {
					daemonUrl = existing.url;
					daemonDetached = true;
					activeDaemonKey = nextKey;
					applyState();
					return;
				}
				const cliScriptPath = path.join(context.extensionPath, 'dist', 'cli.js');
				if (fs.existsSync(cliScriptPath)) {
					const started = await startBackgroundDaemon({
						host: cfg.daemonHost,
						bindHosts: cfg.daemonBindHosts.length > 0 ? cfg.daemonBindHosts : undefined,
						port: cfg.daemonPort,
						token: cfg.daemonToken || undefined,
						cliScriptPath,
					});
					if (started.healthy && started.url) {
						daemonUrl = started.url;
						daemonDetached = true;
						activeDaemonKey = nextKey;
						applyState();
						return;
					}
				}
			} catch (err) {
				console.warn(
					'[ASK Daemon] Detached background daemon unavailable, falling back to in-process:',
					err instanceof Error ? err.message : String(err),
				);
			}
		}

		const candidate = new CocrutvDaemonServer(core, {
			host: cfg.daemonHost,
			bindHosts: cfg.daemonBindHosts.length > 0 ? cfg.daemonBindHosts : undefined,
			port: cfg.daemonPort,
			token: cfg.daemonToken,
		});
		try {
			await candidate.start();
			daemon = candidate;
			daemonUrl = candidate.getUrl();
			daemonDetached = false;
			activeDaemonKey = nextKey;
			applyState();
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			if (msg.includes('EADDRINUSE')) {
				// Another VS Code window or CLI daemon is already serving on this port.
				daemonUrl = `http://${cfg.daemonHost}:${cfg.daemonPort}`;
				daemonDetached = true;
				activeDaemonKey = nextKey;
				applyState();
			} else {
				console.error('[ASK Daemon]', msg);
			}
		}
	}

	const statusBar = new StatusBarManager();
	let cachedProtection: { expiresAt: number; value: PanelProtectionSummary } | null = null;

	function getProtectionSummary(force = false): PanelProtectionSummary {
		const now = Date.now();
		if (!force && cachedProtection && now < cachedProtection.expiresAt) {
			return cachedProtection.value;
		}
		const cfg = readConfig();
		const workspaceRoot =
			vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || cfg.workspaceRoot || process.cwd();
		const cliScriptPath = path.join(context.extensionPath, 'dist', 'cli.js');
		const mcpScriptPath = path.join(context.extensionPath, 'dist', 'mcp-server.js');
		try {
			const wsPlan = planIntegration({ scope: 'workspace', workspaceRoot, cliScriptPath, mcpScriptPath });
			const glPlan = planIntegration({ scope: 'global', workspaceRoot, cliScriptPath, mcpScriptPath });
			const wsConfigured = wsPlan.files.filter((f) => f.existed && !f.changed).length;
			const glConfigured = glPlan.files.filter((f) => f.existed && !f.changed).length;
			const allFiles = [
				...wsPlan.files.map((f) => ({
					label: f.label,
					scope: 'workspace' as const,
					targetPath: f.targetPath,
					configured: f.existed && !f.changed,
				})),
				...glPlan.files.map((f) => ({
					label: f.label,
					scope: 'global' as const,
					targetPath: f.targetPath,
					configured: f.existed && !f.changed,
				})),
			];
			const hooksEnforced = allFiles.some(
				(f) => f.configured && /(?:claude|codex).*hooks|settings/i.test(f.label),
			);
			const mcpConfigured = allFiles.some(
				(f) => f.configured && /mcp|codex config/i.test(f.label),
			);
			const value: PanelProtectionSummary = {
				workspaceConfigured: wsConfigured,
				workspaceTotal: wsPlan.files.length,
				globalConfigured: glConfigured,
				globalTotal: glPlan.files.length,
				hooksEnforced,
				mcpConfigured,
				files: allFiles,
			};
			cachedProtection = { expiresAt: now + 10000, value };
			return value;
		} catch {
			return {
				workspaceConfigured: 0,
				workspaceTotal: 0,
				globalConfigured: 0,
				globalTotal: 0,
				hooksEnforced: false,
				mcpConfigured: false,
				files: [],
			};
		}
	}

	function buildSupervision(): PanelSupervisionData {
		const combined = core.getCombinedState();
		const agents = core.agents.listActiveAgents();
		const historicalPage = core.agents.listHistoricalAgents({ limit: 100, offset: 0 });
		const agentSummary = core.agents.getAgentSummary();
		const locks = core.locks.listActiveLocks();
		const availableModels = collectAvailableModels(combined);
		const workspaceRoot = getWorkspaceRoot();
		const policy = loadEffectivePolicy({ workspaceRoot });
		const profiles = loadKitCatalog(policy.externalKitPackPath || undefined, version);
		const missions = core.orchestrator.listMissions(40);
		const approvals = core.orchestrator.listApprovals(undefined, 80);
		const mandates = core.orchestrator.mandates.listMandates('active');
		return {
			agents,
			historicalAgents: historicalPage.items,
			historicalAgentsTotal: historicalPage.total,
			agentSummary,
			locks,
			kanbanTasks: core.kanban.getCachedTasks(),
			kanbanConnectors: core.kanban.getConnectorStatus(),
			findings: core.graph.queryContext('', undefined, 15),
			recommendation: core.graph.recommendAssistantForTask(
				combined.providers,
				agents,
				availableModels,
			),
			notifications: core.notifications.list(80),
			daemonUrl,
			listeningUrls: daemon ? daemon.getListeningUrls() : daemonUrl ? [daemonUrl] : [],
			daemonDetached,
			protection: getProtectionSummary(),
			availableModels,
			missions,
			approvals,
			mandates,
			peers: core.peers.listPeers(),
			peerMessages: core.peers.listMessages({ limit: 30 }),
			policy,
			profiles,
			engines: cachedEngines,
		};
	}

	function applyState(): void {
		const combined = core.getCombinedState();
		const sup = buildSupervision();
		const activeMissions = (sup.missions ?? []).filter(
			(m) => m.status === 'running' || m.status === 'waiting_approval' || m.status === 'paused',
		).length;
		const pendingMissionApprovals = (sup.approvals ?? []).filter(
			(a) => a.status === 'pending',
		).length;
		statusBar.update(combined, {
			agents: sup.agents,
			locks: sup.locks,
			unreadNotifications: sup.notifications.filter((n) => !n.acked).length,
			daemonUrl: sup.daemonUrl,
			activeMissions,
			pendingMissionApprovals,
		});
		panel.update(combined, sup);
	}

	async function refreshEngines(): Promise<void> {
		try {
			const policy = loadEffectivePolicy({ workspaceRoot: getWorkspaceRoot() });
			cachedEngines = await core.orchestrator.adapters.detectAll(policy);
		} catch {
			/* non-fatal */
		}
	}

	const panel = new UsagePanel(context.extensionUri, {
		onMappingsChanged: async (mappings) => {
			await context.globalState.update(MAPPINGS_KEY, mappings);
			applyState();
		},
		onAgentAction: async (agentId, action) => {
			if (action === 'approve' || action === 'reject') {
				core.agents.respondToApproval(agentId, action === 'approve' ? 'approved' : 'rejected');
			} else if (action === 'stop') {
				core.agents.stopAgent(agentId);
			} else if (action === 'pause') {
				core.agents.pauseAgent(agentId);
			} else if (action === 'mark_read') {
				core.agents.markCompletionRead(agentId);
			}
			applyState();
		},
		onMarkAllAgentsRead: async () => {
			core.agents.markAllCompletionsRead();
			applyState();
		},
		onScanAgents: async () => {
			await core.agents.discoverLocalAgents(readConfig().workspaceRoot);
			applyState();
		},
		onReleaseLock: async (lockPath) => {
			core.locks.forceReleaseLock(lockPath);
			applyState();
		},
		onReleaseAllLocks: async () => {
			const count = core.locks.releaseAllLocks();
			vscode.window.showInformationMessage(`Released ${count} session lock(s).`);
			applyState();
		},
		onCreateTask: async (title) => {
			await core.kanban.createTask(title, 'todo');
			applyState();
		},
		onMoveTask: async (taskId, status) => {
			await core.kanban.updateTaskStatus(taskId, status);
			applyState();
		},
		onSyncKanban: async () => {
			await secretsReady;
			await core.kanban.syncAll();
			applyState();
		},
		onConnectKanbanProvider: async (provider: KanbanSource) => {
			await secretsReady;
			const cfg = readConfig();
			const wsCfg = vscode.workspace.getConfiguration(CONFIG_SECTION);

			if (provider === 'linear') {
				const key = await vscode.window.showInputBox({
					title: 'Connect Linear Board',
					prompt: 'Enter your Linear Personal API Key (lin_api_...). Stored securely in VS Code SecretStorage.',
					password: true,
					ignoreFocusOut: true,
				});
				if (!key || !key.trim()) {
					return;
				}
				await context.secrets.store(SECRET_LINEAR_KEY, key.trim());
				await wsCfg.update('kanban.linearApiKey', undefined, vscode.ConfigurationTarget.Global);
				await syncKanbanSecrets();
				const res = await core.kanban.testConnection('linear');
				applyState();
				if (res.ok) {
					vscode.window.showInformationMessage(`ASK: ${redactSecrets(res.message)}`);
				} else {
					vscode.window.showWarningMessage(`ASK Linear: ${redactSecrets(res.message)}`);
				}
				return;
			}

			if (provider === 'github') {
				const detectedRepo = detectGitHubRepoFromGitConfig(cfg.workspaceRoot) || cfg.githubRepo || '';
				const repoInput = await vscode.window.showInputBox({
					title: 'Connect GitHub Projects / Issues (Step 1/2)',
					prompt: 'Enter target GitHub repository as owner/repo',
					value: detectedRepo,
					placeHolder: 'owner/repo',
					ignoreFocusOut: true,
				});
				if (!repoInput || !repoInput.trim()) {
					return;
				}
				await wsCfg.update('kanban.githubRepo', repoInput.trim(), vscode.ConfigurationTarget.Global);

				const authChoice = await vscode.window.showQuickPick(
					[
						{
							label: 'Use VS Code GitHub Account',
							description: 'Sign in using VS Code built-in GitHub authentication',
							mode: 'oauth',
						},
						{
							label: 'Use Personal Access Token (PAT)',
							description: 'Store a fine-grained token securely in VS Code SecretStorage',
							mode: 'pat',
						},
						{
							label: 'Skip Token / Use Existing Auth',
							description: 'Keep existing token, GH_TOKEN env, or public repo access',
							mode: 'skip',
						},
					],
					{
						title: 'Connect GitHub Projects / Issues (Step 2/2)',
						placeHolder: 'Choose GitHub authentication method',
						ignoreFocusOut: true,
					},
				);
				if (!authChoice) {
					return;
				}
				if (authChoice.mode === 'oauth') {
					try {
						const session = await vscode.authentication.getSession('github', ['repo'], {
							createIfNone: true,
						});
						if (session?.accessToken) {
							await context.secrets.store(SECRET_GITHUB_TOKEN, session.accessToken);
							await syncKanbanSecrets();
						}
					} catch (err) {
						vscode.window.showWarningMessage(
							`ASK GitHub sign-in skipped: ${redactSecrets(err instanceof Error ? err.message : String(err))}`,
						);
					}
				} else if (authChoice.mode === 'pat') {
					const pat = await vscode.window.showInputBox({
						title: 'GitHub Personal Access Token',
						prompt: 'Enter GitHub PAT (stored securely in VS Code SecretStorage)',
						password: true,
						ignoreFocusOut: true,
					});
					if (pat && pat.trim()) {
						await context.secrets.store(SECRET_GITHUB_TOKEN, pat.trim());
						await syncKanbanSecrets();
					}
				}
				const res = await core.kanban.testConnection('github');
				applyState();
				if (res.ok) {
					vscode.window.showInformationMessage(`ASK: ${redactSecrets(res.message)}`);
				} else {
					vscode.window.showWarningMessage(`ASK GitHub: ${redactSecrets(res.message)}`);
				}
				return;
			}

			if (provider === 'notion') {
				const dbInput = await vscode.window.showInputBox({
					title: 'Connect Notion Database (Step 1/2)',
					prompt: 'Enter your Notion Database ID or paste its URL (make sure the database is shared with your integration)',
					value: cfg.notionDatabaseId || '',
					ignoreFocusOut: true,
				});
				if (dbInput === undefined) {
					return;
				}
				const trimmedDb = dbInput.trim();
				const normalizedMatch = trimmedDb.match(/([0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
				const finalDbId = normalizedMatch ? normalizedMatch[1] : trimmedDb;
				if (!finalDbId) {
					vscode.window.showWarningMessage('ASK Notion: A Notion Database ID is required.');
					return;
				}
				await wsCfg.update('kanban.notionDatabaseId', finalDbId, vscode.ConfigurationTarget.Global);

				const token = await vscode.window.showInputBox({
					title: 'Connect Notion Integration (Step 2/2)',
					prompt: secretCache.notionApiKey
						? 'Enter new Notion Internal Integration Secret (ntn_... / secret_...), or leave blank to keep the saved key'
						: 'Enter Notion Internal Integration Secret (ntn_... or secret_...). Stored in VS Code SecretStorage.',
					password: true,
					ignoreFocusOut: true,
				});
				if (token && token.trim()) {
					await context.secrets.store(SECRET_NOTION_KEY, token.trim());
					await wsCfg.update('kanban.notionApiKey', undefined, vscode.ConfigurationTarget.Global);
					await syncKanbanSecrets();
				}
				const res = await core.kanban.testConnection('notion');
				applyState();
				if (res.ok) {
					vscode.window.showInformationMessage(`ASK: ${redactSecrets(res.message)}`);
				} else {
					vscode.window.showWarningMessage(`ASK Notion: ${redactSecrets(res.message)}`);
				}
				return;
			}

			if (provider === 'local') {
				const wsRoot = cfg.workspaceRoot;
				if (!wsRoot || !fs.existsSync(wsRoot)) {
					vscode.window.showWarningMessage('ASK Local Kanban: Open a workspace folder first, or set ask.kanban.filePath.');
					return;
				}
				const targetFile = cfg.kanbanFilePath
					? (path.isAbsolute(cfg.kanbanFilePath) ? cfg.kanbanFilePath : path.join(wsRoot, cfg.kanbanFilePath))
					: path.join(wsRoot, 'kanban.md');
				if (!fs.existsSync(targetFile)) {
					fs.mkdirSync(path.dirname(targetFile), { recursive: true });
					fs.writeFileSync(
						targetFile,
						'# Kanban\n\n## Todo\n- [ ] Review project tasks\n\n## In Progress\n\n## In Review\n\n## Done\n',
						'utf-8',
					);
				}
				const res = await core.kanban.testConnection('local');
				applyState();
				vscode.window.showInformationMessage(`ASK: ${redactSecrets(res.message)}`);
				return;
			}

			if (provider === 'cli') {
				const res = await core.kanban.testConnection('cli');
				applyState();
				if (res.ok) {
					vscode.window.showInformationMessage(`ASK: ${redactSecrets(res.message)}`);
				} else {
					vscode.window.showInformationMessage(`ASK Taskwarrior: ${redactSecrets(res.message)}`);
				}
			}
		},
		onTestKanbanProvider: async (provider: KanbanSource) => {
			await secretsReady;
			const res = await core.kanban.testConnection(provider);
			applyState();
			if (res.ok) {
				vscode.window.showInformationMessage(`ASK: ${redactSecrets(res.message)}`);
			} else {
				vscode.window.showWarningMessage(`ASK (${provider}): ${redactSecrets(res.message)}`);
			}
		},
		onDisconnectKanbanProvider: async (provider: KanbanSource) => {
			const wsCfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
			if (provider === 'linear') {
				await context.secrets.delete(SECRET_LINEAR_KEY);
				await wsCfg.update('kanban.linearApiKey', undefined, vscode.ConfigurationTarget.Global);
			} else if (provider === 'github') {
				await context.secrets.delete(SECRET_GITHUB_TOKEN);
				await wsCfg.update('kanban.githubRepo', '', vscode.ConfigurationTarget.Global);
			} else if (provider === 'notion') {
				await context.secrets.delete(SECRET_NOTION_KEY);
				await wsCfg.update('kanban.notionApiKey', undefined, vscode.ConfigurationTarget.Global);
				await wsCfg.update('kanban.notionDatabaseId', '', vscode.ConfigurationTarget.Global);
			}
			await syncKanbanSecrets();
			await core.kanban.syncAll();
			applyState();
			vscode.window.showInformationMessage(`ASK: Disconnected ${provider} credentials from SecretStorage.`);
		},
		onAckNotification: async (id) => {
			core.notifications.acknowledge(id);
			applyState();
		},
		onAckAllNotifications: async () => {
			core.notifications.acknowledgeAll();
			applyState();
		},
		onIntegrationAction: async (action) => {
			await vscode.commands.executeCommand('ask.configureIntegration', action);
			getProtectionSummary(true);
			applyState();
		},
		onRunDoctor: async () => {
			await vscode.commands.executeCommand('ask.runDoctor');
		},
		onCopyMcpConfig: async () => {
			await vscode.commands.executeCommand('ask.copyMcpConfig');
		},
		onCreateMission: async ({ title, objective, startImmediately }) => {
			const workspaceRoot = getWorkspaceRoot();
			const payload = {
				title: title || undefined,
				objective,
				workspaceRoot,
				start: startImmediately,
			};
			const remote = await callDetachedDaemon('POST', '/api/v1/missions', payload);
			if (!remote || !remote.ok) {
				const mission = core.orchestrator.createMission({
					title: title || undefined,
					objective,
					workspaceRoot,
				});
				if (startImmediately) {
					void core.orchestrator.runMission(mission.id).catch(() => {});
				}
			}
			applyState();
			vscode.window.showInformationMessage(
				startImmediately
					? `ASK: Mission created and started (${daemonDetached ? 'detached daemon' : 'local core'}).`
					: 'ASK: Mission saved as draft.',
			);
		},
		onMissionAction: async (missionId, action) => {
			if (!missionId) {
				return;
			}
			const endpoint = `/api/v1/missions/${encodeURIComponent(missionId)}/${action}`;
			const remote = await callDetachedDaemon('POST', endpoint, {});
			if (!remote || !remote.ok) {
				if (action === 'start' || action === 'resume') {
					void core.orchestrator.runMission(missionId).catch(() => {});
				} else if (action === 'pause') {
					core.orchestrator.pauseMission(missionId);
				} else if (action === 'cancel') {
					core.orchestrator.cancelMission(missionId);
				} else if (action === 'consolidate') {
					const m = core.orchestrator.getMission(missionId);
					if (m) {
						await core.orchestrator.consolidateMission(m);
					}
				}
			}
			applyState();
		},
		onReassignTask: async (missionId, taskId, assignment) => {
			if (!missionId || !taskId) {
				return;
			}
			const endpoint = `/api/v1/missions/${encodeURIComponent(missionId)}/tasks/${encodeURIComponent(taskId)}/reassign`;
			const remote = await callDetachedDaemon('POST', endpoint, {
				provider: assignment.provider,
				engine: assignment.engine,
				model: assignment.model,
				effort: assignment.effort,
			});
			if (!remote || !remote.ok) {
				core.orchestrator.reassignTask(missionId, taskId, {
					provider: assignment.provider as OrchestrationProviderId | undefined,
					engine: assignment.engine as ExecutionEngineId | undefined,
					model: assignment.model,
					effort: assignment.effort as EffortLevel | undefined,
				});
			}
			applyState();
		},
		onCloseMission: async (missionId, reason) => {
			if (!missionId) {
				return;
			}
			const endpoint = `/api/v1/missions/${encodeURIComponent(missionId)}/close`;
			const remote = await callDetachedDaemon('POST', endpoint, { reason, note: `Closed via VS Code (${reason})` });
			if (!remote || !remote.ok) {
				core.orchestrator.closeMission(missionId, {
					reason,
					note: `Closed via VS Code (${reason})`,
					closedBy: 'vscode-human',
				});
			}
			applyState();
		},
		onDecideApproval: async (approvalId, decision, opts) => {
			if (!approvalId) {
				return;
			}
			const endpoint = `/api/v1/approvals/${encodeURIComponent(approvalId)}/decide`;
			const remote = await callDetachedDaemon('POST', endpoint, {
				decision,
				autoResume: decision === 'approved',
				persistAsMandate: Boolean(opts?.persistAsMandate),
			});
			if (!remote || !remote.ok) {
				await core.orchestrator.decideApproval(
					approvalId,
					decision,
					undefined,
					decision === 'approved',
					{ authority: 'human', actorId: 'vscode-human' },
					{ persistAsMandate: Boolean(opts?.persistAsMandate) },
				);
			}
			applyState();
		},
		onGrantDevMandates: async () => {
			const repo = getWorkspaceRoot() || '*';
			const remote = await callDetachedDaemon('POST', '/api/v1/mandates/preset/dev', { repo });
			if (!remote || !remote.ok) {
				const presets = buildExampleDevAutonomyMandates(repo);
				for (const p of presets) {
					core.orchestrator.mandates.grantMandate(p, { authority: 'human', actorId: 'vscode-human' });
				}
			}
			vscode.window.showInformationMessage(
				`ASK: Installed configurable Dev/Preprod autonomy mandates for ${repo} (main/prod/release/secrets remain human-only).`,
			);
			applyState();
		},
		onRevokeMandate: async (mandateId) => {
			if (!mandateId) {
				return;
			}
			const remote = await callDetachedDaemon('POST', `/api/v1/mandates/${encodeURIComponent(mandateId)}/revoke`, {
				reason: 'Revoked via VS Code',
			});
			if (!remote || !remote.ok) {
				core.orchestrator.mandates.revokeMandate(
					mandateId,
					{ authority: 'human', actorId: 'vscode-human' },
					'Revoked via VS Code',
				);
			}
			applyState();
		},
		onGeneratePairingQr: async () => {
			const cfg = readConfig();
			const baseUrl =
				(daemon?.getListeningUrls().find((u) => !u.includes('127.0.0.1') && !u.includes('localhost'))) ||
				daemonUrl ||
				`http://${cfg.daemonHost}:${cfg.daemonPort}`;
			const bundle = core.tokens.generatePairingBundle({
				baseUrl,
				label: 'ASK Android (VS Code paired)',
				scopes: ['read', 'supervise'],
				createdBy: 'vscode-human',
			});
			await vscode.env.clipboard.writeText(bundle.pairingUri);
			vscode.window.showInformationMessage(
				`ASK: Scoped mobile pairing URI (read+supervise, token ${bundle.token.id}) copied to clipboard! Paste it in ASK Android -> Settings.`,
			);
		},
		onSyncProfile: async (profile) => {
			const workspaceRoot = getWorkspaceRoot();
			const policy = loadEffectivePolicy({ workspaceRoot });
			const res = syncKitProfile({
				targetDir: workspaceRoot,
				profile,
				scope: 'project',
				packPath: policy.externalKitPackPath || undefined,
				currentVersion: version,
			});
			if (res.conflicts.length > 0) {
				vscode.window.showWarningMessage(
					`ASK Kit: ${res.conflicts.length} conflict(s) detected for profile '${profile}'. Run 'ask kit sync --profile ${profile} --adopt' in terminal to adopt local changes.`,
				);
			} else {
				savePolicyConfig(projectPolicyConfigPath(workspaceRoot), { activeProfile: profile });
				vscode.window.showInformationMessage(
					`ASK Kit: Synced profile '${profile}' (${res.changes.filter((c) => c.action !== 'unchanged').length} change(s)).`,
				);
			}
			applyState();
		},
		onInstallUpdateAsk: async () => {
			const cliScriptPath = path.join(context.extensionPath, 'dist', 'cli.js');
			const mcpScriptPath = path.join(context.extensionPath, 'dist', 'mcp-server.js');
			const res = installOrUpdateAsk({
				version,
				cliScriptPath,
				mcpScriptPath,
			});
			vscode.window.showInformationMessage(
				`ASK ${res.action} v${res.manifest.version}: launchers ready in ${res.manifest.binDir}`,
			);
			applyState();
		},
	});

	// Surface ONLY eligible human-addressed alerts according to hierarchical policy & active profile (autonomous/balanced/debug).
	const unsubNotif = core.notifications.addSink(async (n) => {
		const cfg = readConfig();
		const pol = loadEffectivePolicy({ workspaceRoot: getWorkspaceRoot() }).notifications;
		const delivery = evaluateNotificationDelivery(n, cfg, pol);
		if (!cfg.desktopNotifications || !delivery.deliverIntrusive || n.payload?.recipient === 'orchestrator' || n.payload?.recipient === 'agent') {
			return;
		}
		if (!core.store.claimIntrusiveDispatch(`vscode:${n.id}`)) {
			return;
		}
		if (
			n.dedupKey &&
			(n.dedupKey.startsWith('quota-exhausted:') || n.dedupKey.startsWith('quota-error:')) &&
			!core.store.claimIntrusiveDispatch(`vscode:${n.dedupKey}`)
		) {
			return;
		}
		if (n.kind === 'mission_completed') {
			const choice = await vscode.window.showInformationMessage(
				`ASK: ${n.title} — ${n.message}`,
				'Open ASK Panel',
			);
			if (choice === 'Open ASK Panel') {
				panel.show(core.getCombinedState(), buildSupervision());
			}
			return;
		}
		if (n.kind === 'intervention_required' && n.payload?.approvalId) {
			const approvalId = String(n.payload.approvalId);
			const choice = await vscode.window.showWarningMessage(
				`ASK Arbitration: ${n.title} — ${n.message}`,
				'Approve & Resume',
				'Reject',
				'Open ASK Panel',
			);
			if (choice === 'Approve & Resume' || choice === 'Reject') {
				const decision = choice === 'Approve & Resume' ? 'approved' : 'rejected';
				const remote = await callDetachedDaemon(
					'POST',
					`/api/v1/approvals/${encodeURIComponent(approvalId)}/decide`,
					{ decision, autoResume: decision === 'approved' },
				);
				if (!remote || !remote.ok) {
					await core.orchestrator.decideApproval(
						approvalId,
						decision,
						undefined,
						decision === 'approved',
					);
				}
				applyState();
			} else if (choice === 'Open ASK Panel') {
				panel.show(core.getCombinedState(), buildSupervision());
			}
			return;
		}
		if (n.kind === 'intervention_required' && n.payload?.agentId) {
			const agentId = String(n.payload.agentId);
			const choice = await vscode.window.showWarningMessage(
				`ASK: ${n.title} — ${n.message}`,
				'Approve',
				'Reject',
				'Open ASK Panel',
			);
			if (choice === 'Approve') {
				core.agents.respondToApproval(agentId, 'approved');
				applyState();
			} else if (choice === 'Reject') {
				core.agents.respondToApproval(agentId, 'rejected');
				applyState();
			} else if (choice === 'Open ASK Panel') {
				panel.show(core.getCombinedState(), buildSupervision());
			}
			return;
		}
		if (n.kind === 'lock_conflict') {
			const choice = await vscode.window.showWarningMessage(
				`ASK Lock Conflict: ${n.title} — ${n.message}`,
				'Open ASK Panel',
			);
			if (choice === 'Open ASK Panel') {
				panel.show(core.getCombinedState(), buildSupervision());
			}
			return;
		}
		if (n.severity === 'critical' || n.severity === 'error') {
			const choice = await vscode.window.showErrorMessage(
				`ASK: ${n.title} — ${n.message}`,
				'Open ASK Panel',
			);
			if (choice === 'Open ASK Panel') {
				panel.show(core.getCombinedState(), buildSupervision());
			}
		}
	});

	const sseListener = () => applyState();
	core.on('sse', sseListener);

	// Watch workspace directories for anti-collision activity
	for (const folder of vscode.workspace.workspaceFolders ?? []) {
		core.agents.watchWorkspace(folder.uri.fsPath);
	}

	let errorCount = 0;
	let timer: NodeJS.Timeout | null = null;
	let windowFocused = true;
	let lastRefreshedAt = 0;

	async function refresh(manual = false): Promise<void> {
		await secretsReady;
		await daemonReady;
		let syncedFromDaemon = false;
		let anyError = false;

		// Mutualize quota collection through the detached daemon when connected so VS Code and the daemon
		// never issue duplicate parallel requests to upstream quota APIs (prevents HTTP 429 storms).
		if (daemonDetached && daemonUrl) {
			const remote = await callDetachedDaemon(
				manual ? 'POST' : 'GET',
				manual ? '/api/v1/refresh' : '/api/v1/status',
			);
			const remoteStatus =
				remote && remote.ok
					? ((manual ? remote.data.status : remote.data) as Record<string, unknown> | undefined)
					: undefined;
			const remoteProviders = Array.isArray(remoteStatus?.providers)
				? (remoteStatus.providers as Array<{
						id: ProviderId;
						snapshot: ProviderSnapshot | null;
						error: string | null;
					}>)
				: null;
			if (remoteProviders) {
				for (const entry of remoteProviders) {
					core.registry.restoreSnapshot(entry.id, reviveSnapshot(entry.snapshot), entry.error);
				}
				anyError = Boolean(manual ? remote?.data.anyError : remoteProviders.some((p) => Boolean(p.error)));
				syncedFromDaemon = true;
			}
		}

		if (syncedFromDaemon) {
			await refreshEngines();
		} else {
			const [localError] = await Promise.all([
				core.refresh({ scanAgents: true, syncKanban: true }),
				refreshEngines(),
			]);
			anyError = localError;
		}
		errorCount = anyError ? errorCount + 1 : 0;
		lastRefreshedAt = Date.now();
		await context.globalState.update(SNAPSHOT_CACHE_KEY, {
			fetchedAt: lastRefreshedAt,
			providers: core.registry.snapshotsForCache(),
		} satisfies CachedSnapshots);
		applyState();
	}

	let lastObservedDataVersion = core.store.getDataVersion();
	const stateSyncTimer = setInterval(() => {
		const v = core.store.getDataVersion();
		if (v !== lastObservedDataVersion) {
			lastObservedDataVersion = v;
			applyState();
		}
	}, 2000);

	function scheduleNext(): void {
		if (!windowFocused) {
			return;
		}
		const delay =
			errorCount === 0
				? POLL_INTERVAL_MS
				: BACKOFF_STEPS_MS[Math.min(errorCount - 1, BACKOFF_STEPS_MS.length - 1)];
		timer = setTimeout(async () => {
			await refresh();
			scheduleNext();
		}, delay);
	}

	const daemonReady = ensureDaemonStarted().catch(() => {});

	// Warm start from cache so the bar has a number before the first poll lands.
	const cached =
		context.globalState.get<CachedSnapshots>(SNAPSHOT_CACHE_KEY) ??
		context.globalState.get<CachedSnapshots>(LEGACY_SNAPSHOT_CACHE_KEY);
	if (cached?.providers) {
		for (const [id, entry] of Object.entries(cached.providers)) {
			core.registry.restoreSnapshot(id as ProviderId, reviveSnapshot(entry.snapshot), entry.error);
		}
		lastRefreshedAt = cached.fetchedAt ?? 0;
		applyState();
		const age = Date.now() - cached.fetchedAt;
		if (age < CACHE_TTL_MS) {
			timer = setTimeout(() => {
				refresh().then(() => scheduleNext());
			}, CACHE_TTL_MS - age);
		} else {
			refresh().then(() => scheduleNext());
		}
	} else {
		statusBar.showInitializing();
		panel.update(core.getCombinedState(), buildSupervision());
		refresh().then(() => scheduleNext());
	}

	const onFocus = vscode.window.onDidChangeWindowState((state) => {
		windowFocused = state.focused;
		if (timer) {
			clearTimeout(timer);
			timer = null;
		}
		if (state.focused) {
			if (Date.now() - lastRefreshedAt >= 30000) {
				refresh().then(() => scheduleNext());
			} else {
				scheduleNext();
			}
		}
	});

	const onConfig = vscode.workspace.onDidChangeConfiguration(async (e) => {
		const affects = (sub: string) =>
			e.affectsConfiguration(`${CONFIG_SECTION}.${sub}`) ||
			e.affectsConfiguration(`${LEGACY_CONFIG_SECTION}.${sub}`);
		if (
			affects('providers') ||
			affects('codexPath') ||
			affects('antigravityPath') ||
			affects('routaticDbPath') ||
			affects('copilotToken') ||
			affects('directApis')
		) {
			core.registry.invalidateDetection();
			await refresh();
		} else if (affects('routaticLimits')) {
			await refresh();
		} else if (affects('kanban')) {
			await core.kanban.syncAll().catch(() => {});
			applyState();
		} else if (affects('daemon')) {
			await ensureDaemonStarted(true);
		} else if (e.affectsConfiguration(CONFIG_SECTION) || e.affectsConfiguration(LEGACY_CONFIG_SECTION)) {
			applyState();
		}
	});

	// Helper registering canonical `ask.<name>` plus an invisible temporary `claude-usage-monitor.<name>` alias
	const registeredCmds: vscode.Disposable[] = [];
	function registerCommandWithLegacyAlias(
		shortName: string,
		callback: (...args: any[]) => unknown,
	): void {
		registeredCmds.push(vscode.commands.registerCommand(`ask.${shortName}`, callback));
		registeredCmds.push(vscode.commands.registerCommand(`claude-usage-monitor.${shortName}`, callback));
	}

	registerCommandWithLegacyAlias('showPopup', () => {
		panel.show(core.getCombinedState(), buildSupervision());
	});

	registerCommandWithLegacyAlias('refresh', async () => {
		if (timer) {
			clearTimeout(timer);
			timer = null;
		}
		core.registry.invalidateDetection();
		await context.globalState.update(SNAPSHOT_CACHE_KEY, undefined);
		await refresh();
		scheduleNext();
	});

	registerCommandWithLegacyAlias('toggleProviders', async () => {
			const cfg = readConfig();
			const states = core.registry.states();
			const picked = await vscode.window.showQuickPick(
				states.map((state) => ({
					label: state.label,
					description: state.detected
						? state.enabled
							? 'connected'
							: 'disabled'
						: 'not detected',
					detail: state.detected ? state.error ?? undefined : state.detectionReason,
					picked: state.enabled && state.detected,
					id: state.id,
				})),
				{ canPickMany: true, placeHolder: 'Providers counted in the status bar total' },
			);
			if (!picked) {
				return;
			}
			const chosen = new Set(picked.map((p) => p.id));
			for (const state of states) {
				const next = chosen.has(state.id);
				if (next !== cfg.enabled[state.id]) {
					await setProviderEnabled(state.id, next);
				}
			}
			core.registry.invalidateDetection();
			await refresh();
		},
	);

	registerCommandWithLegacyAlias('editMappings', async () => {
			const mappings = getMappings();
			type Item = vscode.QuickPickItem & { mapping: (typeof mappings)[number] | null };
			const items: Item[] = mappings.map((m) => ({
				label: `${m.claudeModel} → ${m.openCodeModel}`,
				description: m.family,
				mapping: m,
			}));
			items.push({ label: '$(add) Add new mapping', description: '', mapping: null });

			const picked = await vscode.window.showQuickPick(items, {
				placeHolder: 'Edit model mappings',
			});
			if (!picked) {
				return;
			}

			if (!picked.mapping) {
				const claude = await vscode.window.showInputBox({
					prompt: 'Claude model name',
					placeHolder: 'claude-opus-5',
				});
				if (!claude) {
					return;
				}
				const openCode = await vscode.window.showInputBox({
					prompt: 'OpenCode model name',
					placeHolder: 'kimi-k3',
				});
				if (!openCode) {
					return;
				}
				const family = await vscode.window.showInputBox({
					prompt: 'Family',
					placeHolder: 'opus',
				});
				if (!family) {
					return;
				}
				mappings.push({ claudeModel: claude, openCodeModel: openCode, family });
			} else {
				const action = await vscode.window.showQuickPick(
					[
						{ label: 'Edit', value: 'edit' },
						{ label: 'Delete', value: 'delete' },
					],
					{ placeHolder: picked.label },
				);
				if (!action) {
					return;
				}
				if (action.value === 'delete') {
					const idx = mappings.indexOf(picked.mapping);
					if (idx >= 0) {
						mappings.splice(idx, 1);
					}
				} else {
					const openCode = await vscode.window.showInputBox({
						prompt: `OpenCode model for ${picked.mapping.claudeModel}`,
						value: picked.mapping.openCodeModel,
					});
					if (openCode) {
						picked.mapping.openCodeModel = openCode;
					}
				}
			}

			await context.globalState.update(MAPPINGS_KEY, mappings);
			applyState();
			vscode.window.showInformationMessage('Model mappings updated');
		},
	);

	registerCommandWithLegacyAlias('openSettings', () => {
		vscode.commands.executeCommand('workbench.action.openSettings', CONFIG_SECTION);
	});

	registerCommandWithLegacyAlias('releaseAllLocks', () => {
		const released = core.locks.releaseAllLocks();
		applyState();
		vscode.window.showInformationMessage(`ASK: Released ${released} active lock(s).`);
	});

	registerCommandWithLegacyAlias('syncKanban', async () => {
		const res = await core.kanban.syncAll();
		applyState();
		vscode.window.showInformationMessage(`ASK: Synced ${res.tasks.length} Kanban task(s).`);
	});

	registerCommandWithLegacyAlias('copyMcpConfig', async () => {
		const serverPath = path.join(context.extensionPath, 'dist', 'mcp-server.js');
		const mcpJson = JSON.stringify(
			{
				mcpServers: {
					ask: {
						command: 'node',
						args: [serverPath],
					},
				},
			},
			null,
			2,
		);
		await vscode.env.clipboard.writeText(mcpJson);
		vscode.window.showInformationMessage('ASK MCP server config copied to clipboard.');
	});

	registerCommandWithLegacyAlias('startDaemon', async () => {
		await ensureDaemonStarted();
		vscode.window.showInformationMessage(
			daemonUrl
				? `ASK Core Daemon active at ${daemonUrl}`
				: 'ASK Core Daemon is disabled in settings.',
		);
	});

	registerCommandWithLegacyAlias('runDoctor', async (silent = false) => {
		const workspaceRoot =
			vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || readConfig().workspaceRoot;
		const report = await runDoctor(core, { workspaceRoot });
		if (!silent) {
			const lines = [
				`# ASK Workstation Diagnostics (v${report.cocrutvVersion})`,
				``,
				`- **Node**: ${report.nodeVersion}`,
				`- **ASK Home**: \`${report.cocrutvHome}\``,
				`- **Workspace**: \`${report.workspaceRoot}\``,
				``,
				`## Checks`,
				...report.checks.map(
					(c) => `- **[${c.status.toUpperCase()}] ${c.label}**: ${c.detail}`,
				),
			];
			const doc = await vscode.workspace.openTextDocument({
				content: lines.join('\n'),
				language: 'markdown',
			});
			await vscode.window.showTextDocument(doc, { preview: true, preserveFocus: true });
		}
		return report;
	});

	registerCommandWithLegacyAlias('configureIntegration', async (overrideAction?: string) => {
		const workspaceRoot =
			vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || readConfig().workspaceRoot;
		const cliScriptPath = path.join(context.extensionPath, 'dist', 'cli.js');
		const mcpScriptPath = path.join(context.extensionPath, 'dist', 'mcp-server.js');
		let action = overrideAction;
		if (!action) {
			const picked = await vscode.window.showQuickPick(
				[
					{
						id: 'preview-workspace',
						label: 'Preview Workspace Claude Code & Codex Integration (Dry Run)',
						detail: `Target: ${workspaceRoot}`,
					},
					{
						id: 'preview-global',
						label: 'Preview Global (~/.claude & ~/.codex) Integration (Dry Run)',
						detail: 'Read-only diff preview; global settings are never modified automatically',
					},
					{
						id: 'apply-workspace',
						label: 'Apply Workspace Integration (Creates Automatic Backup)',
						detail: `Updates ${workspaceRoot}/.claude, .mcp.json & .codex non-destructively`,
					},
					{
						id: 'rollback-latest',
						label: 'Rollback Latest Integration Backup',
						detail: `${listIntegrationBackups(getDefaultBackupRoot()).length} backup(s) available`,
					},
				],
				{ placeHolder: 'Choose ASK Claude Code / Codex integration action' },
			);
			action = picked?.id;
		}
		if (!action) {
			return undefined;
		}
		if (action === 'preview-workspace' || action === 'preview-global') {
			const scope = action === 'preview-global' ? 'global' : 'workspace';
			const plan = planIntegration({ scope, workspaceRoot, cliScriptPath, mcpScriptPath });
			const preview = [
				`# ASK Integration Dry-Run Preview (${scope})`,
				``,
				...plan.files.map(
					(f) =>
						`## ${f.label} (\`${f.targetPath}\`) — ${f.changed ? (f.existed ? 'MERGE' : 'CREATE') : 'UNCHANGED'}\n\`\`\`diff\n${f.diffPreview}\n\`\`\``,
				),
				``,
				scope === 'global'
					? `To apply global changes safely from terminal with backup: \`ask integrate --scope global --apply --yes\``
					: `Run \`ask integrate --scope workspace --apply\` or choose "Apply Workspace Integration" to apply.`,
			].join('\n\n');
			const doc = await vscode.workspace.openTextDocument({
				content: preview,
				language: 'markdown',
			});
			await vscode.window.showTextDocument(doc, { preview: true, preserveFocus: true });
			return plan;
		}
		if (action === 'apply-workspace') {
			const plan = planIntegration({
				scope: 'workspace',
				workspaceRoot,
				cliScriptPath,
				mcpScriptPath,
			});
			const res = applyIntegration(plan, getDefaultBackupRoot());
			vscode.window.showInformationMessage(
				res.backupId
					? `ASK: Applied workspace integration (backup ${res.backupId}).`
					: 'ASK: Workspace integration is already up-to-date.',
			);
			return res;
		}
		if (action === 'rollback-latest') {
			const res = rollbackIntegration(getDefaultBackupRoot());
			vscode.window.showInformationMessage(
				`ASK: Rolled back backup ${res.backupId}.`,
			);
			return res;
		}
		return undefined;
	});

	registerCommandWithLegacyAlias(
		'createMission',
		async (overrideInput?: { title?: string; objective: string; start?: boolean }) => {
			let objective = overrideInput?.objective?.trim() || '';
			let title = overrideInput?.title?.trim() || '';
			let start = overrideInput?.start ?? true;
			if (!objective) {
				const entered = await vscode.window.showInputBox({
					title: 'ASK: New Orchestrated Mission',
					prompt: 'Enter the global mission objective (separate subtasks with newlines or semicolons)',
					placeHolder: 'Implement feature X; add unit tests; run audit',
					ignoreFocusOut: true,
				});
				if (!entered || !entered.trim()) {
					return undefined;
				}
				objective = entered.trim();
				const pickedMode = await vscode.window.showQuickPick(
					[
						{ label: 'Create & Start Mission Now', start: true },
						{ label: 'Save as Draft (Inspect DAG first)', start: false },
					],
					{ placeHolder: 'How should ASK run this mission?' },
				);
				if (!pickedMode) {
					return undefined;
				}
				start = pickedMode.start;
			}
			const workspaceRoot = getWorkspaceRoot();
			const remote = await callDetachedDaemon('POST', '/api/v1/missions', {
				title: title || undefined,
				objective,
				workspaceRoot,
				start,
			});
			let mission: unknown;
			if (remote && remote.ok) {
				mission = remote.data.mission;
			} else {
				const created = core.orchestrator.createMission({
					title: title || undefined,
					objective,
					workspaceRoot,
				});
				if (start) {
					void core.orchestrator.runMission(created.id).catch(() => {});
				}
				mission = created;
			}
			applyState();
			panel.show(core.getCombinedState(), buildSupervision());
			return mission;
		},
	);

	registerCommandWithLegacyAlias('selectProfile', async (overrideProfile?: string) => {
			const workspaceRoot = getWorkspaceRoot();
			const policy = loadEffectivePolicy({ workspaceRoot });
			const catalog = loadKitCatalog(policy.externalKitPackPath || undefined, version);
			let profile = overrideProfile;
			if (!profile) {
				const items = Object.entries(catalog.profiles).map(([name, skills]) => ({
					label: name,
					description: name === policy.activeProfile ? '(active)' : `${skills.length} skills`,
					detail: skills.join(', '),
				}));
				const picked = await vscode.window.showQuickPick(items, {
					title: `ASK: Select Project Profile (${catalog.source})`,
					placeHolder: 'Choose a profile to sync into the workspace',
				});
				profile = picked?.label;
			}
			if (!profile) {
				return undefined;
			}
			const res = syncKitProfile({
				targetDir: workspaceRoot,
				profile,
				scope: 'project',
				packPath: policy.externalKitPackPath || undefined,
				currentVersion: version,
			});
			if (res.conflicts.length > 0) {
				vscode.window.showWarningMessage(
					`ASK Kit: ${res.conflicts.length} conflict(s) detected for '${profile}'. Resolve manually or run 'ask kit sync --profile ${profile} --adopt'.`,
				);
			} else {
				savePolicyConfig(projectPolicyConfigPath(workspaceRoot), { activeProfile: profile });
				vscode.window.showInformationMessage(
					`ASK Kit: Profile '${profile}' synced to workspace (${res.changes.filter((c) => c.action !== 'unchanged').length} change(s)).`,
				);
			}
			applyState();
			return res;
		},
	);

	registerCommandWithLegacyAlias(
		'setNotificationProfile',
		async (overrideProfile?: NotificationProfile, scope: 'global' | 'project' = 'global') => {
			let profile = overrideProfile;
			if (!profile) {
				const picked = await vscode.window.showQuickPick(
					[
						{
							label: 'autonomous',
							description: 'Minimal alerts — only indispensable human decisions, unrecoverable blockers, critical events & mission end',
						},
						{
							label: 'balanced',
							description: 'Standard alerts — suppresses internal orchestrator/agent requests & sub-task chatter',
						},
						{
							label: 'debug',
							description: 'Full diagnostic Activity Log (internal agent decisions remain non-intrusive)',
						},
					],
					{ title: 'ASK: Select Notification Profile', placeHolder: 'Choose global or project notification verbosity' },
				);
				profile = picked?.label as NotificationProfile | undefined;
			}
			if (!profile) {
				return undefined;
			}
			const targetPath =
				scope === 'project'
					? projectPolicyConfigPath(getWorkspaceRoot())
					: globalPolicyConfigPath();
			savePolicyConfig(targetPath, { notifications: { profile } });
			if (scope === 'global') {
				await vscode.workspace
					.getConfiguration(CONFIG_SECTION)
					.update('notifications.profile', profile, vscode.ConfigurationTarget.Global);
			}
			applyState();
			vscode.window.showInformationMessage(`ASK: Notification profile set to '${profile}' (${scope}).`);
			return profile;
		},
	);

	context.subscriptions.push(
		{
			dispose: () => {
				if (timer) {
					clearTimeout(timer);
				}
				clearInterval(stateSyncTimer);
				unsubNotif();
				core.off('sse', sseListener);
				// Only stop an in-process daemon. Detached background daemons MUST survive VS Code exit.
				void daemon?.stop();
				core.dispose();
			},
		},
		statusBar,
		panel,
		onFocus,
		onConfig,
		...registeredCmds,
	);

	return {
		core,
		statusBar,
		panel,
		refresh,
		getDaemonUrl: () => daemonUrl,
	};
}

export function deactivate() {}
