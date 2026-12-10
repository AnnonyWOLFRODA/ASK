import * as fs from 'fs';
import * as path from 'path';
import * as https from 'https';
import { execFile } from 'child_process';
import { redactSecrets } from '../core/config';
import type { KanbanConnector, KanbanStatus, KanbanTask } from './types';

function formatConnectorHttpError(source: string, status: number, rawBody: string): Error {
	const safeBody = redactSecrets(rawBody).replace(/\s+/g, ' ').slice(0, 180);
	if (status === 401 || status === 403) {
		return new Error(
			`${source} authentication rejected (HTTP ${status}). Update or reconnect your credentials in Tasks -> Providers.`,
		);
	}
	if (status === 404) {
		return new Error(
			`${source} target resource not found (HTTP 404). Verify repository / database ID configuration.`,
		);
	}
	return new Error(`${source} HTTP ${status}${safeBody ? `: ${safeBody}` : ''}`);
}

function httpsRequestJson(
	urlStr: string,
	method: 'GET' | 'POST' | 'PATCH',
	headers: Record<string, string>,
	bodyObj?: unknown,
	source = 'Remote',
): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const url = new URL(urlStr);
		const payload = bodyObj !== undefined ? JSON.stringify(bodyObj) : undefined;
		const req = https.request(
			{
				protocol: url.protocol,
				hostname: url.hostname,
				path: url.pathname + url.search,
				method,
				headers: {
					'User-Agent': 'COCRUTV-Kanban/1.0',
					Accept: 'application/json',
					...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
					...headers,
				},
			},
			(res) => {
				let body = '';
				res.on('data', (chunk) => (body += chunk.toString()));
				res.on('end', () => {
					const statusCode = res.statusCode ?? 0;
					if (statusCode >= 200 && statusCode < 300) {
						try {
							resolve(body ? JSON.parse(body) : {});
						} catch {
							resolve({});
						}
					} else {
						reject(formatConnectorHttpError(source, statusCode, body));
					}
				});
			},
		);
		req.on('error', (err) => reject(new Error(redactSecrets(err.message || String(err)))));
		req.setTimeout(8000, () => req.destroy(new Error(`${source} request timed out`)));
		if (payload) {
			req.write(payload);
		}
		req.end();
	});
}

function execAsync(cmd: string, args: string[], cwd?: string): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(cmd, args, { cwd, timeout: 8000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
			if (err) {
				reject(new Error((stderr || err.message).trim()));
			} else {
				resolve(stdout);
			}
		});
	});
}

export function detectGitHubRepoFromGitConfig(workspaceRoot: string): string | null {
	try {
		const gitConfigPath = path.join(workspaceRoot, '.git', 'config');
		if (!fs.existsSync(gitConfigPath)) {
			return null;
		}
		const content = fs.readFileSync(gitConfigPath, 'utf-8');
		const match = content.match(/github[^\s:/]*[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?\s*$/im);
		return match ? match[1] : null;
	} catch {
		return null;
	}
}

export function mapGitHubIssueToStatus(state: string, labels: string[]): KanbanStatus {
	if (state.toLowerCase() === 'closed') {
		return 'done';
	}
	const lower = labels.map((l) => l.toLowerCase());
	if (lower.some((l) => l.includes('review') || l === 'qa')) {
		return 'in_review';
	}
	if (lower.some((l) => l.includes('progress') || l === 'doing' || l === 'wip')) {
		return 'in_progress';
	}
	return 'todo';
}

export class GitHubKanbanConnector implements KanbanConnector {
	readonly id = 'github' as const;
	readonly label = 'GitHub Projects / Issues';

	constructor(
		private readonly getRepo: () => string,
		private readonly getToken: () => string | null,
		private readonly getWorkspaceRoot: () => string,
	) {}

	private resolveRepo(): string | null {
		const explicit = this.getRepo().trim();
		if (explicit) {
			return explicit;
		}
		return detectGitHubRepoFromGitConfig(this.getWorkspaceRoot());
	}

	getDiagnostics(): { configured: boolean; authMethod: string; guidance: string; repo: string | null } {
		const repo = this.resolveRepo();
		const hasToken = Boolean(this.getToken()?.trim());
		return {
			configured: Boolean(repo),
			authMethod: hasToken ? 'Token (SecretStorage / Env) + repo' : repo ? 'GitHub CLI (gh auth)' : 'GitHub Token or gh CLI',
			guidance: repo
				? `Target repository: ${repo}. Sign in via \`gh auth login\` or store a fine-grained PAT in SecretStorage.`
				: 'Configure owner/repo (auto-detected if .git/config has a GitHub origin) and connect via gh CLI or GitHub PAT.',
			repo,
		};
	}

	async isAvailable(): Promise<boolean> {
		const repo = this.resolveRepo();
		if (!repo) {
			return false;
		}
		if (this.getToken()?.trim()) {
			return true;
		}
		try {
			await execAsync('gh', ['auth', 'status'], this.getWorkspaceRoot());
			return true;
		} catch {
			return false;
		}
	}

	async fetchTasks(): Promise<KanbanTask[]> {
		const repo = this.resolveRepo();
		if (!repo) {
			return [];
		}

		// Prefer REST API directly when an explicit token is supplied, otherwise use `gh` CLI
		const token = this.getToken()?.trim() || '';
		if (!token) {
			try {
				const out = await execAsync(
					'gh',
					['issue', 'list', '--repo', repo, '--state', 'all', '--limit', '30', '--json', 'number,title,state,labels,url,updatedAt'],
					this.getWorkspaceRoot(),
				);
				const issues = JSON.parse(out) as Array<{
					number: number;
					title: string;
					state: string;
					labels?: Array<{ name: string }>;
					url?: string;
					updatedAt?: string;
				}>;
				return issues.map((iss) => {
					const labels = (iss.labels ?? []).map((l) => l.name);
					return {
						id: `GH-${iss.number}`,
						title: iss.title,
						status: mapGitHubIssueToStatus(iss.state, labels),
						source: 'github',
						project: repo,
						labels,
						comments: [],
						commits: [],
						url: iss.url,
						updatedAt: iss.updatedAt ? new Date(iss.updatedAt).getTime() : Date.now(),
					};
				});
			} catch (err) {
				throw new Error(
					`GitHub CLI sync failed for ${repo}: ${redactSecrets(err instanceof Error ? err.message : String(err))}`,
				);
			}
		}

		const raw = (await httpsRequestJson(
			`https://api.github.com/repos/${repo}/issues?state=all&per_page=30`,
			'GET',
			{ Authorization: `Bearer ${token}` },
			undefined,
			'GitHub',
		)) as Array<{
			number: number;
			title: string;
			state: string;
			pull_request?: unknown;
			labels?: Array<{ name: string }>;
			html_url?: string;
			updated_at?: string;
		}>;
		return raw
			.filter((i) => !i.pull_request)
			.map((iss) => {
				const labels = (iss.labels ?? []).map((l) => l.name);
				return {
					id: `GH-${iss.number}`,
					title: iss.title,
					status: mapGitHubIssueToStatus(iss.state, labels),
					source: 'github',
					project: repo,
					labels,
					comments: [],
					commits: [],
					url: iss.html_url,
					updatedAt: iss.updated_at ? new Date(iss.updated_at).getTime() : Date.now(),
				};
			});
	}

	async createTask(title: string): Promise<KanbanTask> {
		const repo = this.resolveRepo();
		if (!repo) {
			throw new Error('GitHub repository not configured');
		}
		const token = this.getToken();
		if (token) {
			const created = (await httpsRequestJson(
				`https://api.github.com/repos/${repo}/issues`,
				'POST',
				{ Authorization: `Bearer ${token}` },
				{ title },
			)) as { number: number; title: string; html_url?: string };
			return {
				id: `GH-${created.number}`,
				title: created.title,
				status: 'todo',
				source: 'github',
				labels: [],
				comments: [],
				commits: [],
				url: created.html_url,
				updatedAt: Date.now(),
			};
		}
		const out = await execAsync('gh', ['issue', 'create', '--repo', repo, '--title', title, '--body', 'Created via COCRUTV'], this.getWorkspaceRoot());
		const url = out.trim();
		const numMatch = url.match(/\/issues\/(\d+)/);
		return {
			id: `GH-${numMatch ? numMatch[1] : Date.now()}`,
			title,
			status: 'todo',
			source: 'github',
			labels: [],
			comments: [],
			commits: [],
			url,
			updatedAt: Date.now(),
		};
	}

	async updateTaskStatus(taskId: string, status: KanbanStatus, summaryComment?: string): Promise<KanbanTask | null> {
		const repo = this.resolveRepo();
		const num = taskId.replace(/^GH-/i, '');
		if (!repo || !/^\d+$/.test(num)) {
			return null;
		}
		const token = this.getToken();
		if (token) {
			if (summaryComment) {
				await httpsRequestJson(
					`https://api.github.com/repos/${repo}/issues/${num}/comments`,
					'POST',
					{ Authorization: `Bearer ${token}` },
					{ body: summaryComment },
				);
			}
			const nextState = status === 'done' ? 'closed' : 'open';
			// Preserve existing labels on the issue; only swap status-tracking labels.
			let mergedLabels: string[] | undefined;
			if (status === 'in_review' || status === 'in_progress' || status === 'todo') {
				try {
					const currentIssue = (await httpsRequestJson(
						`https://api.github.com/repos/${repo}/issues/${num}`,
						'GET',
						{ Authorization: `Bearer ${token}` },
						undefined,
						'GitHub',
					)) as { labels?: Array<{ name?: string }> };
					const preserved = (currentIssue.labels ?? [])
						.map((l) => String(l.name || ''))
						.filter((l) => l && l !== 'in-review' && l !== 'in-progress');
					if (status === 'in_review') {
						preserved.push('in-review');
					} else if (status === 'in_progress') {
						preserved.push('in-progress');
					}
					mergedLabels = Array.from(new Set(preserved));
				} catch {
					mergedLabels = undefined;
				}
			}
			await httpsRequestJson(
				`https://api.github.com/repos/${repo}/issues/${num}`,
				'PATCH',
				{ Authorization: `Bearer ${token}` },
				{ state: nextState, ...(mergedLabels ? { labels: mergedLabels } : {}) },
			);
		} else {
			if (summaryComment) {
				await execAsync('gh', ['issue', 'comment', num, '--repo', repo, '--body', summaryComment], this.getWorkspaceRoot());
			}
			if (status === 'done') {
				await execAsync('gh', ['issue', 'close', num, '--repo', repo], this.getWorkspaceRoot());
			}
		}
		const all = await this.fetchTasks();
		return all.find((t) => t.id === `GH-${num}`) ?? null;
	}

	async assignTask(taskId: string, agentId: string): Promise<KanbanTask | null> {
		return this.updateTaskStatus(taskId, 'in_progress', `Assigned to AI agent: ${agentId}`);
	}
}

export class LinearKanbanConnector implements KanbanConnector {
	readonly id = 'linear' as const;
	readonly label = 'Linear';

	constructor(private readonly getApiKey: () => string) {}

	getDiagnostics(): { configured: boolean; authMethod: string; guidance: string } {
		const configured = Boolean(this.getApiKey().trim());
		return {
			configured,
			authMethod: 'Linear Personal API Key (VS Code SecretStorage)',
			guidance: configured
				? 'Linear Personal API Key stored securely. Issues sync automatically from GraphQL API.'
				: 'Create a Personal API Key in Linear (Settings -> API -> Personal API keys) and connect it here.',
		};
	}

	async isAvailable(): Promise<boolean> {
		return Boolean(this.getApiKey().trim());
	}

	private async graphql(query: string, variables: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
		const key = this.getApiKey().trim();
		const res = (await httpsRequestJson(
			'https://api.linear.app/graphql',
			'POST',
			{ Authorization: key },
			{ query, variables },
			'Linear',
		)) as { data?: Record<string, unknown>; errors?: Array<{ message?: string }> };
		if (Array.isArray(res.errors) && res.errors.length > 0 && !res.data) {
			throw new Error(
				redactSecrets(`Linear GraphQL error: ${res.errors.map((e) => e.message || 'Unknown').join('; ')}`),
			);
		}
		return res.data ?? {};
	}

	async fetchTasks(): Promise<KanbanTask[]> {
		if (!(await this.isAvailable())) {
			return [];
		}
		const data = await this.graphql(
			`query { issues(first: 25, orderBy: updatedAt) { nodes { id identifier title url updatedAt state { name type } team { key name } project { name } labels { nodes { name } } } } }`,
		);
		const nodes = ((data.issues as { nodes?: unknown[] })?.nodes ?? []) as Array<{
			id: string;
			identifier: string;
			title: string;
			url?: string;
			updatedAt?: string;
			state?: { name?: string; type?: string };
			team?: { key?: string; name?: string };
			project?: { name?: string } | null;
			labels?: { nodes?: Array<{ name: string }> };
		}>;
		return nodes.map((n) => {
			const stType = (n.state?.type || '').toLowerCase();
			const stName = (n.state?.name || '').toLowerCase();
			let status: KanbanStatus = 'todo';
			if (stType === 'completed' || stType === 'canceled') {
				status = 'done';
			} else if (stName.includes('review')) {
				status = 'in_review';
			} else if (stType === 'started') {
				status = 'in_progress';
			}
			const prefix = n.identifier.includes('-') ? n.identifier.split('-')[0] : undefined;
			const project = n.project?.name || n.team?.name || n.team?.key || prefix || 'Linear';
			return {
				id: n.identifier,
				title: n.title,
				status,
				source: 'linear',
				project,
				labels: (n.labels?.nodes ?? []).map((l) => l.name),
				comments: [],
				commits: [],
				url: n.url,
				updatedAt: n.updatedAt ? new Date(n.updatedAt).getTime() : Date.now(),
			};
		});
	}

	async createTask(title: string): Promise<KanbanTask> {
		throw new Error(`Linear issue creation requires teamId configuration (title="${title}")`);
	}

	async updateTaskStatus(taskId: string, status: KanbanStatus, summaryComment?: string): Promise<KanbanTask | null> {
		if (!(await this.isAvailable()) || !summaryComment) {
			return null;
		}
		const tasks = await this.fetchTasks();
		return tasks.find((t) => t.id === taskId) ?? {
			id: taskId,
			title: taskId,
			status,
			source: 'linear',
			labels: [],
			comments: [summaryComment],
			commits: [],
			updatedAt: Date.now(),
		};
	}

	async assignTask(taskId: string, agentId: string): Promise<KanbanTask | null> {
		return this.updateTaskStatus(taskId, 'in_progress', `Assigned to ${agentId}`);
	}
}

export class NotionKanbanConnector implements KanbanConnector {
	readonly id = 'notion' as const;
	readonly label = 'Notion';

	constructor(
		private readonly getApiKey: () => string,
		private readonly getDatabaseId: () => string,
	) {}

	getDiagnostics(): { configured: boolean; authMethod: string; guidance: string } {
		const hasKey = Boolean(this.getApiKey().trim());
		const hasDb = Boolean(this.getDatabaseId().trim());
		return {
			configured: hasKey && hasDb,
			authMethod: 'Notion Integration Secret + Database ID',
			guidance:
				hasKey && hasDb
					? 'Notion secret & database ID configured. Ensure the Notion integration has read/write access to that database.'
					: 'Create an Internal Integration at notion.so/my-integrations, share your board database with it, and enter both the Secret and Database ID.',
		};
	}

	async isAvailable(): Promise<boolean> {
		return Boolean(this.getApiKey().trim() && this.getDatabaseId().trim());
	}

	async fetchTasks(): Promise<KanbanTask[]> {
		if (!(await this.isAvailable())) {
			return [];
		}
		const key = this.getApiKey().trim();
		const dbId = this.getDatabaseId().trim();
		const res = (await httpsRequestJson(
			`https://api.notion.com/v1/databases/${dbId}/query`,
			'POST',
			{ Authorization: `Bearer ${key}`, 'Notion-Version': '2022-06-28' },
			{ page_size: 30 },
			'Notion',
		)) as { results?: Array<{ id: string; url?: string; last_edited_time?: string; properties?: Record<string, unknown> }> };

		return (res.results ?? []).map((page) => {
			const props = page.properties ?? {};
			let title = page.id.slice(0, 8);
			let status: KanbanStatus = 'todo';
			for (const prop of Object.values(props)) {
				const p = prop as {
					type?: string;
					title?: Array<{ plain_text?: string }>;
					status?: { name?: string };
					select?: { name?: string };
				};
				if (p.type === 'title' && p.title?.length) {
					title = p.title.map((t) => t.plain_text || '').join('');
				} else if ((p.type === 'status' && p.status?.name) || (p.type === 'select' && p.select?.name)) {
					const val = (p.status?.name || p.select?.name || '').toLowerCase();
					if (val.includes('done') || val.includes('complete')) {
						status = 'done';
					} else if (val.includes('review')) {
						status = 'in_review';
					} else if (val.includes('progress') || val.includes('doing')) {
						status = 'in_progress';
					}
				}
			}
			return {
				id: `NOTION-${page.id.slice(0, 8)}`,
				title,
				status,
				source: 'notion',
				labels: [],
				comments: [],
				commits: [],
				url: page.url,
				updatedAt: page.last_edited_time ? new Date(page.last_edited_time).getTime() : Date.now(),
			};
		});
	}

	async createTask(title: string): Promise<KanbanTask> {
		if (!(await this.isAvailable())) {
			throw new Error('Notion API key or database ID not configured');
		}
		const key = this.getApiKey().trim();
		const dbId = this.getDatabaseId().trim();
		const created = (await httpsRequestJson(
			'https://api.notion.com/v1/pages',
			'POST',
			{ Authorization: `Bearer ${key}`, 'Notion-Version': '2022-06-28' },
			{
				parent: { database_id: dbId },
				properties: {
					Name: { title: [{ text: { content: title } }] },
				},
			},
		)) as { id: string; url?: string };
		return {
			id: `NOTION-${created.id.slice(0, 8)}`,
			title,
			status: 'todo',
			source: 'notion',
			labels: [],
			comments: [],
			commits: [],
			url: created.url,
			updatedAt: Date.now(),
		};
	}

	async updateTaskStatus(): Promise<KanbanTask | null> {
		return null;
	}

	async assignTask(): Promise<KanbanTask | null> {
		return null;
	}
}

export class CliKanbanConnector implements KanbanConnector {
	readonly id = 'cli' as const;
	readonly label = 'CLI Kanban (Taskwarrior)';

	getDiagnostics(): { configured: boolean; authMethod: string; guidance: string } {
		return {
			configured: false,
			authMethod: 'Taskwarrior CLI (`task`)',
			guidance: 'Optional: install Taskwarrior (`task`) on PATH to sync local CLI tasks automatically.',
		};
	}

	async isAvailable(): Promise<boolean> {
		try {
			await execAsync('task', ['--version']);
			return true;
		} catch {
			return false;
		}
	}

	async fetchTasks(): Promise<KanbanTask[]> {
		if (!(await this.isAvailable())) {
			return [];
		}
		const out = await execAsync('task', ['export']);
		const items = JSON.parse(out) as Array<{
			uuid?: string;
			id?: number;
			description?: string;
			status?: string;
			tags?: string[];
		}>;
		return items.slice(0, 40).map((item) => ({
			id: `TASK-${item.id ?? item.uuid?.slice(0, 6) ?? '0'}`,
			title: item.description || 'Task',
			status: item.status === 'completed' ? 'done' : item.tags?.includes('review') ? 'in_review' : 'todo',
			source: 'cli',
			labels: item.tags ?? [],
			comments: [],
			commits: [],
			updatedAt: Date.now(),
		}));
	}

	async createTask(title: string): Promise<KanbanTask> {
		await execAsync('task', ['add', title]);
		const tasks = await this.fetchTasks();
		return tasks[tasks.length - 1] ?? {
			id: `TASK-${Date.now()}`,
			title,
			status: 'todo',
			source: 'cli',
			labels: [],
			comments: [],
			commits: [],
			updatedAt: Date.now(),
		};
	}

	async updateTaskStatus(): Promise<KanbanTask | null> {
		return null;
	}

	async assignTask(): Promise<KanbanTask | null> {
		return null;
	}
}
