import * as fs from 'fs';
import * as path from 'path';
import * as https from 'https';
import { execFile } from 'child_process';
import { redactSecrets } from '../core/config';
import type { KanbanConnector, KanbanProjectRef, KanbanStatus, KanbanTask } from './types';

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
					'User-Agent': 'ASK-Kanban/1.0',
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

export function parseGitHubRepoUrl(raw: string): string | null {
	const cleaned = (raw || '').trim();
	if (!cleaned) {
		return null;
	}
	if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(cleaned)) {
		return cleaned.replace(/\.git$/i, '');
	}
	const match = cleaned.match(/github[^\s:/]*[:/]([^/\s]+\/[^/\s#?]+?)(?:\.git)?\/?(?:[#?].*)?$/i);
	return match ? match[1] : null;
}

export function parseGitModulesRepos(content: string): string[] {
	const repos: string[] = [];
	for (const line of content.split(/\r?\n/)) {
		const m = line.match(/^\s*url\s*=\s*(.+)\s*$/i);
		if (!m) {
			continue;
		}
		const parsed = parseGitHubRepoUrl(m[1]);
		if (parsed && !repos.includes(parsed)) {
			repos.push(parsed);
		}
	}
	return repos;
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

/**
 * Discovers all GitHub `owner/repo` repositories associated with a workspace:
 * explicit `githubRepo`, `githubRepos[]`, root `.git/config`, and `.gitmodules` submodules.
 */
export function discoverWorkspaceGitHubRepos(
	workspaceRoot: string,
	opts: { configuredRepo?: string; configuredRepos?: string[]; includeSubmodules?: boolean } = {},
): string[] {
	const repos: string[] = [];
	const add = (candidate: string | null | undefined) => {
		const parsed = candidate ? parseGitHubRepoUrl(candidate) : null;
		if (parsed && !repos.some((r) => r.toLowerCase() === parsed.toLowerCase())) {
			repos.push(parsed);
		}
	};

	add(opts.configuredRepo);
	for (const r of opts.configuredRepos ?? []) {
		add(r);
	}
	if (workspaceRoot) {
		add(detectGitHubRepoFromGitConfig(workspaceRoot));
		if (opts.includeSubmodules !== false) {
			try {
				const gitmodulesPath = path.join(workspaceRoot, '.gitmodules');
				if (fs.existsSync(gitmodulesPath)) {
					for (const subRepo of parseGitModulesRepos(fs.readFileSync(gitmodulesPath, 'utf-8'))) {
						add(subRepo);
					}
				}
			} catch {
				/* ignore unreadable .gitmodules */
			}
		}
	}
	return repos;
}

export interface ParsedGitHubProjectSpec {
	owner: string;
	number: number;
	kind?: 'org' | 'user';
	raw: string;
}

export function parseGitHubProjectSpec(spec: string): ParsedGitHubProjectSpec | null {
	const clean = (spec || '').trim();
	if (!clean) {
		return null;
	}
	const urlMatch = clean.match(/github\.com\/(orgs|users)\/([^/\s]+)\/projects\/(\d+)/i);
	if (urlMatch) {
		return {
			owner: urlMatch[2],
			number: Number(urlMatch[3]),
			kind: urlMatch[1].toLowerCase() === 'orgs' ? 'org' : 'user',
			raw: clean,
		};
	}
	const slashProjects = clean.match(/^([^/\s#]+)\/projects\/(\d+)$/i);
	if (slashProjects) {
		return { owner: slashProjects[1], number: Number(slashProjects[2]), raw: clean };
	}
	const compact = clean.match(/^([^/\s#]+)[/#](\d+)$/);
	if (compact) {
		return { owner: compact[1], number: Number(compact[2]), raw: clean };
	}
	return null;
}

export function mapGitHubIssueToStatus(state: string, labels: string[]): KanbanStatus {
	if (state.toLowerCase() === 'closed' || state.toLowerCase() === 'merged') {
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

export function mapGitHubProjectStatusToKanban(
	columnName: string | undefined,
	state = 'open',
	labels: string[] = [],
): KanbanStatus {
	const col = (columnName || '').trim().toLowerCase();
	if (col) {
		if (/(?:done|closed|complete|shipped|merged|resolved|fini|termin)/i.test(col)) {
			return 'done';
		}
		if (/(?:review|qa|verify|audit|valid|test)/i.test(col)) {
			return 'in_review';
		}
		if (/(?:progress|doing|active|wip|en cours|working|dev)/i.test(col)) {
			return 'in_progress';
		}
		if (/(?:todo|backlog|ready|planned|triage|à faire|open)/i.test(col)) {
			return 'todo';
		}
	}
	return mapGitHubIssueToStatus(state, labels);
}

/**
 * Deduplicates GitHub/Kanban tasks appearing across multiple repos and GitHub Projects v2
 * while preserving every project's metadata in `projectRefs[]` and keeping stable IDs.
 */
export function deduplicateKanbanTasks(tasks: KanbanTask[]): KanbanTask[] {
	const byKey = new Map<string, KanbanTask>();
	for (const task of tasks) {
		const key = (task.stableKey || task.url || `${task.source}:${task.repo || ''}:${task.id}`).toLowerCase();
		const existing = byKey.get(key);
		if (!existing) {
			byKey.set(key, {
				...task,
				labels: Array.from(new Set(task.labels ?? [])),
				projectRefs: task.projectRefs ? [...task.projectRefs] : undefined,
			});
			continue;
		}
		// Merge projectRefs without duplicates
		const mergedRefs: KanbanProjectRef[] = [...(existing.projectRefs ?? [])];
		for (const ref of task.projectRefs ?? []) {
			if (!mergedRefs.some((r) => r.projectId === ref.projectId)) {
				mergedRefs.push(ref);
			}
		}
		const mergedLabels = Array.from(new Set([...(existing.labels ?? []), ...(task.labels ?? [])]));
		const hasProjectColumn = (t: KanbanTask) => Boolean(t.projectRefs?.some((r) => Boolean(r.statusColumn)));
		const preferredStatus =
			!hasProjectColumn(existing) && hasProjectColumn(task)
				? task.status
				: task.updatedAt > existing.updatedAt
					? task.status
					: existing.status;

		byKey.set(key, {
			...existing,
			title: existing.title || task.title,
			status: preferredStatus,
			repo: existing.repo || task.repo,
			project: existing.project || task.project,
			url: existing.url || task.url,
			labels: mergedLabels,
			projectRefs: mergedRefs.length > 0 ? mergedRefs : undefined,
			updatedAt: Math.max(existing.updatedAt, task.updatedAt),
		});
	}
	return Array.from(byKey.values());
}

export interface GitHubConnectorExtraOptions {
	getRepos?: () => string[];
	getProjects?: () => string[];
	getAutoDiscoverSubmodules?: () => boolean;
	runExec?: (cmd: string, args: string[], cwd?: string) => Promise<string>;
	runHttpJson?: (
		urlStr: string,
		method: 'GET' | 'POST' | 'PATCH',
		headers: Record<string, string>,
		bodyObj?: unknown,
		source?: string,
	) => Promise<unknown>;
}

export class GitHubKanbanConnector implements KanbanConnector {
	readonly id = 'github' as const;
	readonly label = 'GitHub Projects / Issues';
	private readonly execFn: (cmd: string, args: string[], cwd?: string) => Promise<string>;
	private readonly httpFn: typeof httpsRequestJson;
	private lastDiscoveredProjects: string[] = [];

	constructor(
		private readonly getRepo: () => string,
		private readonly getToken: () => string | null,
		private readonly getWorkspaceRoot: () => string,
		private readonly extra: GitHubConnectorExtraOptions = {},
	) {
		this.execFn = extra.runExec ?? execAsync;
		this.httpFn = extra.runHttpJson ?? httpsRequestJson;
	}

	resolveRepos(): string[] {
		return discoverWorkspaceGitHubRepos(this.getWorkspaceRoot(), {
			configuredRepo: this.getRepo(),
			configuredRepos: this.extra.getRepos?.() ?? [],
			includeSubmodules: this.extra.getAutoDiscoverSubmodules?.() ?? true,
		});
	}

	resolveProjectSpecs(): ParsedGitHubProjectSpec[] {
		const raw = this.extra.getProjects?.() ?? [];
		const out: ParsedGitHubProjectSpec[] = [];
		for (const item of raw) {
			const parsed = parseGitHubProjectSpec(item);
			if (parsed && !out.some((p) => p.owner.toLowerCase() === parsed.owner.toLowerCase() && p.number === parsed.number)) {
				out.push(parsed);
			}
		}
		return out;
	}

	private resolveRepo(): string | null {
		return this.resolveRepos()[0] ?? null;
	}

	getDiagnostics(): {
		configured: boolean;
		authMethod: string;
		guidance: string;
		repo: string | null;
		discoveredRepos: string[];
		discoveredProjects: string[];
	} {
		const repos = this.resolveRepos();
		const repo = repos[0] ?? null;
		const projects = Array.from(
			new Set([
				...this.resolveProjectSpecs().map((p) => `${p.owner}/projects/${p.number}`),
				...this.lastDiscoveredProjects,
			]),
		);
		const hasToken = Boolean(this.getToken()?.trim());
		return {
			configured: repos.length > 0 || projects.length > 0,
			authMethod: hasToken
				? 'Token (SecretStorage / Env) + multi-repo/Projects v2'
				: repos.length > 0 || projects.length > 0
					? 'GitHub CLI (gh auth + gh project)'
					: 'GitHub Token or gh CLI',
			guidance:
				repos.length > 0
					? `Scope: ${repos.length} repo(s) (${repos.join(', ')})` +
						(projects.length > 0 ? `, ${projects.length} project(s)` : '') +
						'. Configure additional repos/projects via ask.kanban.githubRepos / ask.kanban.githubProjects.'
					: 'Configure owner/repo or GitHub Projects (auto-discovers root .git/config and .gitmodules submodules).',
			repo,
			discoveredRepos: repos,
			discoveredProjects: projects,
		};
	}

	async isAvailable(): Promise<boolean> {
		const repos = this.resolveRepos();
		const projects = this.resolveProjectSpecs();
		if (repos.length === 0 && projects.length === 0) {
			return false;
		}
		if (this.getToken()?.trim()) {
			return true;
		}
		try {
			await this.execFn('gh', ['auth', 'status'], this.getWorkspaceRoot());
			return true;
		} catch {
			return false;
		}
	}

	private formatStableTaskId(repo: string, issueNumber: number, multiRepo: boolean): string {
		return multiRepo ? `${repo}#${issueNumber}` : `GH-${issueNumber}`;
	}

	private async fetchRepoIssuesWithCli(repo: string, multiRepo: boolean): Promise<KanbanTask[]> {
		const out = await this.execFn(
			'gh',
			['issue', 'list', '--repo', repo, '--state', 'all', '--limit', '200', '--json', 'number,title,state,labels,url,updatedAt'],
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
				id: this.formatStableTaskId(repo, iss.number, multiRepo),
				stableKey: `github:${repo.toLowerCase()}#${iss.number}`,
				title: iss.title,
				status: mapGitHubIssueToStatus(iss.state, labels),
				source: 'github',
				project: repo,
				repo,
				labels,
				comments: [],
				commits: [],
				url: iss.url,
				updatedAt: iss.updatedAt ? new Date(iss.updatedAt).getTime() : Date.now(),
			};
		});
	}

	private async fetchRepoIssuesWithToken(repo: string, token: string, multiRepo: boolean): Promise<KanbanTask[]> {
		const results: KanbanTask[] = [];
		const maxPages = 5;
		for (let page = 1; page <= maxPages; page++) {
			const raw = (await this.httpFn(
				`https://api.github.com/repos/${repo}/issues?state=all&per_page=100&page=${page}`,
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
			if (!Array.isArray(raw) || raw.length === 0) {
				break;
			}
			for (const iss of raw) {
				if (iss.pull_request) {
					continue;
				}
				const labels = (iss.labels ?? []).map((l) => l.name);
				results.push({
					id: this.formatStableTaskId(repo, iss.number, multiRepo),
					stableKey: `github:${repo.toLowerCase()}#${iss.number}`,
					title: iss.title,
					status: mapGitHubIssueToStatus(iss.state, labels),
					source: 'github',
					project: repo,
					repo,
					labels,
					comments: [],
					commits: [],
					url: iss.html_url,
					updatedAt: iss.updated_at ? new Date(iss.updated_at).getTime() : Date.now(),
				});
			}
			if (raw.length < 100) {
				break;
			}
		}
		return results;
	}

	private async fetchProjectV2ItemsWithCli(
		spec: ParsedGitHubProjectSpec,
		projectTitleHint: string | undefined,
		multiRepo: boolean,
	): Promise<KanbanTask[]> {
		const out = await this.execFn(
			'gh',
			['project', 'item-list', String(spec.number), '--owner', spec.owner, '--limit', '200', '--format', 'json'],
			this.getWorkspaceRoot(),
		);
		const parsed = JSON.parse(out) as {
			items?: Array<{
				id?: string;
				title?: string;
				status?: string;
				labels?: string[];
				repository?: string;
				content?: {
					type?: string;
					number?: number;
					repository?: string;
					title?: string;
					url?: string;
					state?: string;
				};
			}>;
		};
		const projectId = `${spec.owner}/projects/${spec.number}`;
		const projectTitle = projectTitleHint || `${spec.owner} #${spec.number}`;
		const items = Array.isArray(parsed.items) ? parsed.items : [];
		const outTasks: KanbanTask[] = [];
		for (const item of items) {
			const itemRepo = item.content?.repository || item.repository || '';
			const num = item.content?.number;
			const title = (item.title || item.content?.title || '').trim();
			if (!title) {
				continue;
			}
			const labels = Array.isArray(item.labels) ? item.labels.map(String) : [];
			const stableKey =
				itemRepo && typeof num === 'number'
					? `github:${itemRepo.toLowerCase()}#${num}`
					: `github-project:${projectId.toLowerCase()}:${item.id || title}`;
			const id =
				itemRepo && typeof num === 'number'
					? this.formatStableTaskId(itemRepo, num, multiRepo)
					: `GHP-${spec.number}-${(item.id || String(outTasks.length + 1)).slice(-6)}`;
			outTasks.push({
				id,
				stableKey,
				title,
				status: mapGitHubProjectStatusToKanban(item.status, item.content?.state || 'open', labels),
				source: 'github',
				project: projectTitle,
				repo: itemRepo || undefined,
				projectRefs: [
					{
						projectId,
						projectTitle,
						owner: spec.owner,
						projectNumber: spec.number,
						statusColumn: item.status,
						url: item.content?.url,
					},
				],
				labels,
				comments: [],
				commits: [],
				url: item.content?.url,
				updatedAt: Date.now(),
			});
		}
		return outTasks;
	}

	private async fetchProjectV2ItemsWithGraphQL(
		spec: ParsedGitHubProjectSpec,
		token: string,
		multiRepo: boolean,
	): Promise<KanbanTask[]> {
		const ownersToTry: Array<'organization' | 'user'> =
			spec.kind === 'org' ? ['organization'] : spec.kind === 'user' ? ['user'] : ['organization', 'user'];
		const projectId = `${spec.owner}/projects/${spec.number}`;

		for (const rootField of ownersToTry) {
			const tasks: KanbanTask[] = [];
			let cursor: string | null = null;
			let matchedProject = false;
			for (let page = 0; page < 5; page++) {
				const query = `query($owner: String!, $number: Int!, $after: String) {
					${rootField}(login: $owner) {
						projectV2(number: $number) {
							title
							url
							items(first: 100, after: $after) {
								pageInfo { hasNextPage endCursor }
								nodes {
									id
									fieldValueByName(name: "Status") {
										... on ProjectV2ItemFieldSingleSelectValue { name }
									}
									content {
										... on Issue {
											number title state url updatedAt
											repository { nameWithOwner }
											labels(first: 10) { nodes { name } }
										}
										... on DraftIssue {
											title updatedAt
										}
									}
								}
							}
						}
					}
				}`;
				const resp = (await this.httpFn(
					'https://api.github.com/graphql',
					'POST',
					{ Authorization: `Bearer ${token}` },
					{ query, variables: { owner: spec.owner, number: spec.number, after: cursor } },
					'GitHub GraphQL',
				)) as {
					data?: Record<string, {
						projectV2?: {
							title?: string;
							url?: string;
							items?: {
								pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
								nodes?: Array<{
									id?: string;
									fieldValueByName?: { name?: string } | null;
									content?: {
										number?: number;
										title?: string;
										state?: string;
										url?: string;
										updatedAt?: string;
										repository?: { nameWithOwner?: string };
										labels?: { nodes?: Array<{ name?: string }> };
									} | null;
								}>;
							};
						} | null;
					} | null>;
				};
				const proj = resp?.data?.[rootField]?.projectV2;
				if (!proj) {
					break;
				}
				matchedProject = true;
				const projectTitle = proj.title || `${spec.owner} #${spec.number}`;
				for (const node of proj.items?.nodes ?? []) {
					const content = node.content;
					if (!content?.title) {
						continue;
					}
					const itemRepo = content.repository?.nameWithOwner || '';
					const labels = (content.labels?.nodes ?? []).map((l) => String(l.name || '')).filter(Boolean);
					const statusCol = node.fieldValueByName?.name;
					const stableKey =
						itemRepo && typeof content.number === 'number'
							? `github:${itemRepo.toLowerCase()}#${content.number}`
							: `github-project:${projectId.toLowerCase()}:${node.id || content.title}`;
					const id =
						itemRepo && typeof content.number === 'number'
							? this.formatStableTaskId(itemRepo, content.number, multiRepo)
							: `GHP-${spec.number}-${(node.id || String(tasks.length + 1)).slice(-6)}`;
					tasks.push({
						id,
						stableKey,
						title: content.title,
						status: mapGitHubProjectStatusToKanban(statusCol, content.state || 'open', labels),
						source: 'github',
						project: projectTitle,
						repo: itemRepo || undefined,
						projectRefs: [
							{
								projectId,
								projectTitle,
								owner: spec.owner,
								projectNumber: spec.number,
								statusColumn: statusCol,
								url: proj.url || content.url,
							},
						],
						labels,
						comments: [],
						commits: [],
						url: content.url,
						updatedAt: content.updatedAt ? new Date(content.updatedAt).getTime() : Date.now(),
					});
				}
				if (!proj.items?.pageInfo?.hasNextPage || !proj.items.pageInfo.endCursor) {
					break;
				}
				cursor = proj.items.pageInfo.endCursor;
			}
			if (matchedProject) {
				return tasks;
			}
		}
		return [];
	}

	private async discoverProjectsForOwnersWithCli(owners: string[]): Promise<Array<{ spec: ParsedGitHubProjectSpec; title: string }>> {
		const discovered: Array<{ spec: ParsedGitHubProjectSpec; title: string }> = [];
		for (const owner of owners) {
			try {
				const out = await this.execFn(
					'gh',
					['project', 'list', '--owner', owner, '--limit', '20', '--format', 'json'],
					this.getWorkspaceRoot(),
				);
				const parsed = JSON.parse(out) as { projects?: Array<{ number?: number; title?: string; closed?: boolean }> };
				for (const p of parsed.projects ?? []) {
					if (p.closed || typeof p.number !== 'number') {
						continue;
					}
					discovered.push({
						spec: { owner, number: p.number, raw: `${owner}/projects/${p.number}` },
						title: p.title || `${owner} #${p.number}`,
					});
				}
			} catch {
				/* missing read:project scope or no projects for this owner — non-fatal */
			}
		}
		return discovered;
	}

	async fetchTasks(): Promise<KanbanTask[]> {
		const repos = this.resolveRepos();
		const explicitProjects = this.resolveProjectSpecs();
		if (repos.length === 0 && explicitProjects.length === 0) {
			return [];
		}

		const token = this.getToken()?.trim() || '';
		const multiRepo = repos.length > 1 || explicitProjects.length > 0;
		const collected: KanbanTask[] = [];
		const errors: string[] = [];

		// 1. Fetch paginated issues across every discovered/configured repository
		for (const repo of repos) {
			try {
				const repoTasks = token
					? await this.fetchRepoIssuesWithToken(repo, token, multiRepo)
					: await this.fetchRepoIssuesWithCli(repo, multiRepo);
				collected.push(...repoTasks);
			} catch (err) {
				errors.push(`${repo}: ${redactSecrets(err instanceof Error ? err.message : String(err))}`);
			}
		}

		// 2. Fetch configured GitHub Projects v2 (or auto-discovered owner projects when using `gh` CLI)
		const projectTargets: Array<{ spec: ParsedGitHubProjectSpec; title?: string }> = explicitProjects.map((spec) => ({ spec }));
		if (projectTargets.length === 0 && !token && repos.length > 0) {
			const uniqueOwners = Array.from(new Set(repos.map((r) => r.split('/')[0]).filter(Boolean)));
			const discovered = await this.discoverProjectsForOwnersWithCli(uniqueOwners);
			projectTargets.push(...discovered);
		}
		this.lastDiscoveredProjects = projectTargets.map((p) => `${p.spec.owner}/projects/${p.spec.number}`);

		for (const target of projectTargets) {
			try {
				const projTasks = token
					? await this.fetchProjectV2ItemsWithGraphQL(target.spec, token, multiRepo)
					: await this.fetchProjectV2ItemsWithCli(target.spec, target.title, multiRepo);
				collected.push(...projTasks);
			} catch {
				/* non-fatal: keep issues fetched from repos even if a single project lacks read:project scope */
			}
		}

		if (collected.length === 0 && errors.length > 0) {
			throw new Error(`GitHub sync failed: ${errors.join('; ')}`);
		}

		return deduplicateKanbanTasks(collected);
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
		const out = await execAsync('gh', ['issue', 'create', '--repo', repo, '--title', title, '--body', 'Created via ASK'], this.getWorkspaceRoot());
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
		let repo = this.resolveRepo();
		let num = '';
		const scopedMatch = taskId.match(/^([^/\s#]+\/[^/\s#]+)#(\d+)$/);
		if (scopedMatch) {
			repo = scopedMatch[1];
			num = scopedMatch[2];
		} else {
			num = taskId.replace(/^GH-/i, '');
		}
		if (!repo || !/^\d+$/.test(num)) {
			return null;
		}
		const token = this.getToken();
		if (token) {
			if (summaryComment) {
				await this.httpFn(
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
					const currentIssue = (await this.httpFn(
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
			await this.httpFn(
				`https://api.github.com/repos/${repo}/issues/${num}`,
				'PATCH',
				{ Authorization: `Bearer ${token}` },
				{ state: nextState, ...(mergedLabels ? { labels: mergedLabels } : {}) },
			);
		} else {
			if (summaryComment) {
				await this.execFn('gh', ['issue', 'comment', num, '--repo', repo, '--body', summaryComment], this.getWorkspaceRoot());
			}
			if (status === 'done') {
				await this.execFn('gh', ['issue', 'close', num, '--repo', repo], this.getWorkspaceRoot());
			}
		}
		const all = await this.fetchTasks();
		const targetKey = `github:${repo.toLowerCase()}#${num}`;
		return all.find((t) => t.stableKey === targetKey || t.id === taskId || t.id === `GH-${num}`) ?? null;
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
