import * as path from 'path';
import { redactSecrets, type CoreConfig } from '../core/config';
import type { ProjectGraphStore } from '../core/projectGraph';
import type { ProviderId } from '../providers/types';
import { discoverKanbanFile, LocalKanbanConnector } from './localMarkdown';
import {
	CliKanbanConnector,
	GitHubKanbanConnector,
	LinearKanbanConnector,
	NotionKanbanConnector,
} from './remoteConnectors';
import type { KanbanConnector, KanbanSource, KanbanStatus, KanbanTask } from './types';

export interface ConnectorStatus {
	id: KanbanSource;
	label: string;
	available: boolean;
	configured: boolean;
	authMethod: string;
	guidance: string;
	taskCount: number;
	lastSyncedAt?: number;
	error?: string;
	discoveredRepos?: string[];
	discoveredProjects?: string[];
}

export interface KanbanSecretResolver {
	getLinearApiKey?: () => string;
	getGitHubToken?: () => string | null;
	getNotionApiKey?: () => string;
}

export class KanbanSyncHub {
	readonly local: LocalKanbanConnector;
	private readonly connectors: KanbanConnector[];
	private cachedTasks: KanbanTask[] = [];
	private connectorStatus: ConnectorStatus[] = [];
	private secretResolver: KanbanSecretResolver = {};

	constructor(
		private readonly getConfig: () => CoreConfig,
		private readonly projectGraph?: ProjectGraphStore,
		extraConnectors: KanbanConnector[] = [],
	) {
		this.local = new LocalKanbanConnector(() => {
			const cfg = this.getConfig();
			return discoverKanbanFile(cfg.workspaceRoot || process.cwd(), cfg.kanbanFilePath);
		});

		const gh = new GitHubKanbanConnector(
			() => this.getConfig().githubRepo,
			() => this.secretResolver.getGitHubToken?.() || process.env.GITHUB_TOKEN || process.env.GH_TOKEN || null,
			() => this.getConfig().workspaceRoot || process.cwd(),
			{
				getRepos: () => this.getConfig().githubRepos ?? [],
				getProjects: () => this.getConfig().githubProjects ?? [],
				getAutoDiscoverSubmodules: () => this.getConfig().githubAutoDiscoverSubmodules !== false,
			},
		);
		const linear = new LinearKanbanConnector(
			() => this.secretResolver.getLinearApiKey?.() || this.getConfig().linearApiKey,
		);
		const notion = new NotionKanbanConnector(
			() => this.secretResolver.getNotionApiKey?.() || this.getConfig().notionApiKey,
			() => this.getConfig().notionDatabaseId,
		);
		const cli = new CliKanbanConnector();

		this.connectors = [this.local, gh, linear, notion, cli, ...extraConnectors];
		this.connectorStatus = this.connectors.map((c) => this.buildBaseStatus(c, false, 0));
	}

	/** Configures runtime secret resolvers (e.g. backed by VS Code SecretStorage). */
	setSecretResolver(resolver: KanbanSecretResolver): void {
		this.secretResolver = resolver;
	}

	private buildBaseStatus(
		conn: KanbanConnector,
		available: boolean,
		taskCount: number,
		lastSyncedAt?: number,
		error?: string,
	): ConnectorStatus {
		const diag = conn.getDiagnostics?.() ?? {
			configured: available,
			authMethod: conn.label,
			guidance: '',
		};
		return {
			id: conn.id,
			label: conn.label,
			available,
			configured: diag.configured || available,
			authMethod: diag.authMethod,
			guidance: diag.guidance,
			taskCount,
			lastSyncedAt,
			error: error ? redactSecrets(error) : undefined,
			discoveredRepos: diag.discoveredRepos,
			discoveredProjects: diag.discoveredProjects,
		};
	}

	private enrichConnectorTasks(connTasks: KanbanTask[]): KanbanTask[] {
		const workspaceName = path.basename(this.getConfig().workspaceRoot || process.cwd()) || 'Workspace';
		for (const t of connTasks) {
			if (!t.project) {
				t.project = t.source === 'local' ? workspaceName : t.source;
			}
			if (this.projectGraph) {
				const usage = this.projectGraph.getTaskTokenUsage(t.id);
				if (usage.totalTokens > 0) {
					t.tokensUsed = usage.totalTokens;
				}
			}
		}
		return connTasks;
	}

	async syncAll(): Promise<{
		tasks: KanbanTask[];
		connectors: ConnectorStatus[];
	}> {
		const tasks: KanbanTask[] = [];
		const statuses: ConnectorStatus[] = [];
		const orderIndex = new Map(this.connectors.map((c, idx) => [c.id, idx]));

		await Promise.all(
			this.connectors.map(async (conn) => {
				const now = Date.now();
				try {
					const available = await conn.isAvailable();
					if (!available) {
						statuses.push(this.buildBaseStatus(conn, false, 0));
						return;
					}
					const connTasks = this.enrichConnectorTasks(await conn.fetchTasks());
					tasks.push(...connTasks);
					statuses.push(this.buildBaseStatus(conn, true, connTasks.length, now));
				} catch (err) {
					const safeErr = redactSecrets(err instanceof Error ? err.message : String(err));
					statuses.push(this.buildBaseStatus(conn, false, 0, now, safeErr));
				}
			}),
		);

		statuses.sort((a, b) => (orderIndex.get(a.id) ?? 99) - (orderIndex.get(b.id) ?? 99));
		this.cachedTasks = tasks;
		this.connectorStatus = statuses;
		return { tasks, connectors: statuses };
	}

	/** Tests and syncs a single connector on demand with actionable feedback. */
	async testConnection(source: KanbanSource): Promise<{ ok: boolean; message: string; taskCount: number }> {
		const conn = this.connectors.find((c) => c.id === source);
		if (!conn) {
			return { ok: false, message: `Unknown Kanban connector: ${source}`, taskCount: 0 };
		}
		const diag = conn.getDiagnostics?.();
		const now = Date.now();
		try {
			const available = await conn.isAvailable();
			if (!available) {
				const msg = diag?.guidance || `${conn.label} is not configured yet.`;
				this.upsertStatus(this.buildBaseStatus(conn, false, 0, now));
				return { ok: false, message: msg, taskCount: 0 };
			}
			const connTasks = this.enrichConnectorTasks(await conn.fetchTasks());
			this.cachedTasks = [
				...this.cachedTasks.filter((t) => t.source !== source),
				...connTasks,
			];
			this.upsertStatus(this.buildBaseStatus(conn, true, connTasks.length, now));
			return {
				ok: true,
				message: `Connected to ${conn.label}: imported ${connTasks.length} task(s).`,
				taskCount: connTasks.length,
			};
		} catch (err) {
			const safeErr = redactSecrets(err instanceof Error ? err.message : String(err));
			this.upsertStatus(this.buildBaseStatus(conn, false, 0, now, safeErr));
			return { ok: false, message: safeErr, taskCount: 0 };
		}
	}

	private upsertStatus(next: ConnectorStatus): void {
		const idx = this.connectorStatus.findIndex((s) => s.id === next.id);
		if (idx >= 0) {
			this.connectorStatus[idx] = next;
		} else {
			this.connectorStatus.push(next);
		}
	}

	getCachedTasks(): KanbanTask[] {
		return this.cachedTasks;
	}

	getConnectorStatus(): ConnectorStatus[] {
		return this.connectorStatus;
	}

	async createTask(title: string, status: KanbanStatus = 'todo', idHint?: string): Promise<KanbanTask> {
		// Create locally in kanban.md by default for immediate zero-friction tracking
		const created = await this.local.createTask(title, status, idHint);
		await this.syncAll();
		return created;
	}

	async updateTaskStatus(
		taskId: string,
		status: KanbanStatus,
		summaryComment?: string,
	): Promise<KanbanTask | null> {
		for (const conn of this.connectors) {
			if (await conn.isAvailable()) {
				const updated = await conn.updateTaskStatus(taskId, status, summaryComment);
				if (updated) {
					await this.syncAll();
					return updated;
				}
			}
		}
		return null;
	}

	async assignTask(taskId: string, agentId: string): Promise<KanbanTask | null> {
		for (const conn of this.connectors) {
			if (await conn.isAvailable()) {
				const updated = await conn.assignTask(taskId, agentId);
				if (updated) {
					await this.syncAll();
					return updated;
				}
			}
		}
		return null;
	}

	async onAgentTaskCompleted(
		taskId: string,
		agentId: string,
		provider: ProviderId | 'unknown',
		testsPassed: boolean,
		summary: string,
		filesModified: string[] = [],
		tokensUsed = 0,
		failedTestName?: string,
	): Promise<KanbanTask | null> {
		if (this.projectGraph) {
			this.projectGraph.recordTaskWork({
				taskId,
				agentId,
				provider,
				workspace: this.getConfig().workspaceRoot || process.cwd(),
				filesModified,
				testsPassed,
				failedTestName,
				tokensUsed,
				estimatedCostUsd: (tokensUsed / 1e6) * 5,
				summary,
			});
		}

		const nextStatus: KanbanStatus = testsPassed ? 'in_review' : 'in_progress';
		const comment = `[${agentId}] Tests: ${testsPassed ? 'PASS' : 'FAIL'} · Files: ${filesModified.length} · ${summary}`;
		return this.updateTaskStatus(taskId, nextStatus, comment);
	}
}
