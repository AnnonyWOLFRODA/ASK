import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { selectWindow, type ProviderId } from '../providers/types';
import type { ProviderState } from '../registry';
import type { AgentSession } from './agentCoordinator';
import type { StateStore, StoredFinding } from './stateStore';

export type ModelCompatibility = 'claude' | 'codex' | 'opencode' | 'copilot' | 'antigravity' | 'api';

export interface DiscoveredModelInfo {
	id: string;
	name: string;
	provider: string;
	origin: string;
	availability: 'connected' | 'configured' | 'catalog';
	compatibility: ModelCompatibility[];
	description?: string;
	isDefault?: boolean;
}

export interface DiscoverModelsOptions {
	homeDir?: string;
	claudeDir?: string;
	codexDir?: string;
	providerStates?: ProviderState[];
	routaticModels?: string[];
	configuredMappings?: Array<{ claudeModel: string; openCodeModel: string }>;
	catalogModelIds?: string[];
}

function inferModelProviderMeta(modelId: string): { provider: string; compatibility: ModelCompatibility[] } {
	const lower = modelId.toLowerCase();
	if (lower.includes('claude') || lower.includes('opus') || lower.includes('sonnet') || lower.includes('haiku') || lower.includes('fable')) {
		return { provider: 'Anthropic', compatibility: ['claude'] };
	}
	if (lower.startsWith('gpt-') || lower.includes('codex') || lower.includes('-sol') || lower.includes('-astra') || lower.includes('-terra') || lower.includes('-luna')) {
		return { provider: 'OpenAI / Codex', compatibility: ['codex'] };
	}
	if (lower.includes('gemini')) {
		return { provider: 'Google', compatibility: ['antigravity', 'opencode', 'api'] };
	}
	if (
		lower.includes('deepseek') ||
		lower.includes('kimi') ||
		lower.includes('minimax') ||
		lower.includes('glm') ||
		lower.includes('qwen') ||
		lower.includes('mimo') ||
		lower.includes('grok')
	) {
		return { provider: 'OpenRouter / Routatic', compatibility: ['opencode', 'api'] };
	}
	return { provider: 'Custom / API', compatibility: ['opencode', 'api'] };
}

function readCodexConfiguredModel(codexDir: string): string | null {
	try {
		const cfgPath = path.join(codexDir, 'config.toml');
		if (!fs.existsSync(cfgPath)) {
			return null;
		}
		const raw = fs.readFileSync(cfgPath, 'utf-8');
		const topSection = raw.split(/\r?\n\[/)[0] || '';
		const match = topSection.match(/^\s*model\s*=\s*["']([^"']+)["']/m);
		return match ? match[1].trim() : null;
	} catch {
		return null;
	}
}

function readClaudeConfiguredModel(claudeDir: string): string | null {
	try {
		const settingsPath = path.join(claudeDir, 'settings.json');
		if (!fs.existsSync(settingsPath)) {
			return null;
		}
		const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf-8')) as { model?: unknown };
		return typeof parsed.model === 'string' && parsed.model.trim() ? parsed.model.trim() : null;
	} catch {
		return null;
	}
}

/**
 * Discovers real connected CLI/DB models separately from known catalog models.
 * Reads Codex CLI's `~/.codex/models_cache.json` + `config.toml` and Claude Code's
 * `~/.claude/cache/model-catalog/*.json` + `settings.json` instead of assuming
 * web product names are valid CLI identifiers.
 */
export function discoverAvailableModels(options: DiscoverModelsOptions = {}): DiscoveredModelInfo[] {
	const homeDir = options.homeDir ?? os.homedir();
	const claudeDir = options.claudeDir ?? path.join(homeDir, '.claude');
	const codexDir = options.codexDir ?? path.join(homeDir, '.codex');
	const states = options.providerStates ?? [];
	const activeSet = new Set(states.filter((p) => p.active).map((p) => p.id));
	const detectedSet = new Set(states.filter((p) => p.detected).map((p) => p.id));

	const byId = new Map<string, DiscoveredModelInfo>();

	const upsert = (entry: DiscoveredModelInfo) => {
		const id = entry.id.trim();
		if (!id) {
			return;
		}
		const prev = byId.get(id);
		if (!prev) {
			byId.set(id, { ...entry, id });
			return;
		}
		const availRank = { connected: 3, configured: 2, catalog: 1 } as const;
		const compat = Array.from(new Set([...prev.compatibility, ...entry.compatibility]));
		if (availRank[entry.availability] > availRank[prev.availability]) {
			byId.set(id, {
				...entry,
				id,
				compatibility: compat,
				isDefault: Boolean(prev.isDefault || entry.isDefault),
			});
		} else {
			byId.set(id, {
				...prev,
				compatibility: compat,
				isDefault: Boolean(prev.isDefault || entry.isDefault),
				description: prev.description || entry.description,
			});
		}
	};

	// 1. Codex CLI local model cache (~/.codex/models_cache.json & config.toml)
	const codexDefaultModel = readCodexConfiguredModel(codexDir);
	const codexAvailable = activeSet.has('codex') || detectedSet.has('codex');
	try {
		const cachePath = path.join(codexDir, 'models_cache.json');
		if (fs.existsSync(cachePath)) {
			const raw = JSON.parse(fs.readFileSync(cachePath, 'utf-8')) as {
				models?: Array<{
					slug?: string;
					display_name?: string;
					description?: string;
					visibility?: string;
				}>;
			};
			for (const m of raw.models ?? []) {
				const slug = String(m.slug || '').trim();
				if (!slug) {
					continue;
				}
				const isConfiguredDefault = codexDefaultModel !== null && slug === codexDefaultModel;
				if (m.visibility !== 'list' && !isConfiguredDefault) {
					continue;
				}
				upsert({
					id: slug,
					name: String(m.display_name || slug),
					provider: 'OpenAI / Codex',
					origin: 'Codex CLI (models_cache.json)',
					availability: codexAvailable ? 'connected' : 'catalog',
					compatibility: ['codex'],
					description: m.description ? String(m.description) : undefined,
					isDefault: isConfiguredDefault,
				});
			}
		} else if (codexDefaultModel) {
			upsert({
				id: codexDefaultModel,
				name: codexDefaultModel,
				provider: 'OpenAI / Codex',
				origin: 'Codex CLI (config.toml)',
				availability: codexAvailable ? 'connected' : 'catalog',
				compatibility: ['codex'],
				isDefault: true,
			});
		}
	} catch {
		/* ignore malformed models_cache.json */
	}

	// 2. Claude Code local model catalog (~/.claude/cache/model-catalog/*.json & settings.json)
	const claudeSettingModel = readClaudeConfiguredModel(claudeDir);
	const claudeAvailable = activeSet.has('claude') || detectedSet.has('claude');
	try {
		const catDir = path.join(claudeDir, 'cache', 'model-catalog');
		if (fs.existsSync(catDir)) {
			const jsonFiles = fs
				.readdirSync(catDir)
				.filter((f) => f.endsWith('.json'))
				.sort()
				.reverse();
			if (jsonFiles.length > 0) {
				const parsed = JSON.parse(fs.readFileSync(path.join(catDir, jsonFiles[0]), 'utf-8')) as {
					catalog?: {
						config?: {
							models?: Array<{
								id?: string;
								name?: string;
								description?: string;
								section?: string;
							}>;
						};
					};
				};
				const models = parsed.catalog?.config?.models ?? [];
				for (const m of models) {
					const id = String(m.id || '').trim();
					if (!id) {
						continue;
					}
					const isMain = m.section === 'main';
					const matchesSetting =
						Boolean(claudeSettingModel) &&
						(id === claudeSettingModel ||
							(isMain && id.toLowerCase().includes(claudeSettingModel!.toLowerCase())));
					upsert({
						id,
						name: String(m.name || id),
						provider: 'Anthropic',
						origin: 'Claude Code Catalog (~/.claude)',
						availability: claudeAvailable && (isMain || matchesSetting) ? 'connected' : 'catalog',
						compatibility: ['claude'],
						description: [m.section === 'overflow' ? 'Overflow tier' : 'Primary tier', m.description]
							.filter(Boolean)
							.join(' · '),
						isDefault: matchesSetting,
					});
				}
			}
		}
	} catch {
		/* ignore malformed claude model catalog */
	}

	// 3. Active OpenCode / Routatic / Copilot / Direct snapshot sections
	for (const p of states) {
		for (const sec of p.snapshot?.sections ?? []) {
			if (!/model|performance/i.test(sec.title)) {
				continue;
			}
			for (const row of sec.rows) {
				const meta = inferModelProviderMeta(row.label);
				const compat: ModelCompatibility[] =
					p.id === 'copilot'
						? ['copilot']
						: p.id === 'routatic'
							? ['opencode', 'api']
							: p.id === 'codex'
								? ['codex']
								: p.id === 'claude'
									? ['claude']
									: meta.compatibility;
				upsert({
					id: row.label,
					name: row.label,
					provider: meta.provider,
					origin: `${p.label} Active Telemetry`,
					availability: p.active ? 'connected' : 'catalog',
					compatibility: compat,
					description: row.value ? String(row.value) : undefined,
				});
			}
		}
	}
	for (const rm of options.routaticModels ?? []) {
		const meta = inferModelProviderMeta(rm);
		upsert({
			id: rm,
			name: rm,
			provider: meta.provider,
			origin: 'OpenCode / Routatic Active DB',
			availability: activeSet.has('routatic') ? 'connected' : 'catalog',
			compatibility: ['opencode', 'api'],
		});
	}

	// 4. Configured Model Mappings
	for (const m of options.configuredMappings ?? []) {
		if (m.claudeModel) {
			const meta = inferModelProviderMeta(m.claudeModel);
			upsert({
				id: m.claudeModel,
				name: m.claudeModel,
				provider: meta.provider,
				origin: 'Configured Model Mapping',
				availability: 'configured',
				compatibility: ['claude'],
			});
		}
		if (m.openCodeModel) {
			const meta = inferModelProviderMeta(m.openCodeModel);
			upsert({
				id: m.openCodeModel,
				name: m.openCodeModel,
				provider: meta.provider,
				origin: 'Configured Model Mapping',
				availability: 'configured',
				compatibility: ['opencode', 'api'],
			});
		}
	}

	// 5. Known Pricing Catalog fallback
	for (const cid of options.catalogModelIds ?? []) {
		const meta = inferModelProviderMeta(cid);
		upsert({
			id: cid,
			name: cid,
			provider: meta.provider,
			origin: 'Known Pricing Catalog',
			availability: 'catalog',
			compatibility: meta.compatibility,
		});
	}

	const rank = { connected: 0, configured: 1, catalog: 2 } as const;
	return Array.from(byId.values()).sort((a, b) => {
		if (rank[a.availability] !== rank[b.availability]) {
			return rank[a.availability] - rank[b.availability];
		}
		if (Boolean(a.isDefault) !== Boolean(b.isDefault)) {
			return a.isDefault ? -1 : 1;
		}
		return a.id.localeCompare(b.id);
	});
}

export type SharedFinding = StoredFinding;

export interface TaskWorkLink {
	id: string;
	taskId: string;
	agentId: string;
	provider: ProviderId | 'unknown';
	workspace: string;
	commitSha?: string;
	filesModified: string[];
	testsPassed?: boolean;
	failedTestName?: string;
	tokensUsed: number;
	estimatedCostUsd: number;
	summary: string;
	createdAt: number;
}

export interface AssistantRecommendation {
	recommendedProvider: ProviderId | null;
	label: string;
	reason: string;
	availablePercentRemaining: number;
	alternatives: Array<{ id: ProviderId; label: string; remainingPercent: number }>;
}

/**
 * Relational Project Context Graph linking:
 * Project -> Workspace -> Session -> Agent -> Lock / Task -> Commit / TestResult / QuotaUsage.
 */
export class ProjectGraphStore {
	private memFindings: SharedFinding[] = [];
	private memLinks: TaskWorkLink[] = [];

	constructor(private readonly store?: StateStore) {
		this.hydrate();
	}

	private hydrate(): void {
		if (!this.store) {
			return;
		}
		const events = this.store.listGraphEvents(300);
		for (const ev of events) {
			if (ev.kind === 'task_work_link') {
				this.memLinks.push(ev.payload as unknown as TaskWorkLink);
			}
		}
	}

	private readLinks(): TaskWorkLink[] {
		if (this.store) {
			return this.store
				.listGraphEvents(300)
				.filter((ev) => ev.kind === 'task_work_link')
				.map((ev) => ev.payload as unknown as TaskWorkLink);
		}
		return this.memLinks;
	}

	addFinding(input: Omit<SharedFinding, 'id' | 'createdAt'> & { id?: string; createdAt?: number }): SharedFinding {
		const finding: SharedFinding = {
			id: input.id ?? randomUUID(),
			workspace: input.workspace,
			agentId: input.agentId,
			taskId: input.taskId,
			title: input.title,
			summary: input.summary,
			files: input.files,
			createdAt: input.createdAt ?? Date.now(),
		};
		if (this.store) {
			this.store.addFinding(finding);
		} else {
			this.memFindings.unshift(finding);
		}
		return finding;
	}

	queryContext(query: string, workspace?: string, limit = 20): SharedFinding[] {
		const all = this.store ? this.store.listFindings(200) : this.memFindings;
		const q = query.trim().toLowerCase();
		return all
			.filter((f) => {
				if (workspace) {
					const a = path.resolve(f.workspace);
					const b = path.resolve(workspace);
					if (process.platform === 'win32' ? a.toLowerCase() !== b.toLowerCase() : a !== b) {
						return false;
					}
				}
				if (!q) {
					return true;
				}
				return (
					f.title.toLowerCase().includes(q) ||
					f.summary.toLowerCase().includes(q) ||
					(f.taskId?.toLowerCase().includes(q) ?? false) ||
					f.files.some((file) => file.toLowerCase().includes(q))
				);
			})
			.slice(0, limit);
	}

	recordTaskWork(input: Omit<TaskWorkLink, 'id' | 'createdAt'>): TaskWorkLink {
		const link: TaskWorkLink = {
			...input,
			id: randomUUID(),
			createdAt: Date.now(),
		};
		this.memLinks.unshift(link);
		if (this.store) {
			this.store.addGraphEvent({
				id: link.id,
				kind: 'task_work_link',
				payload: link as unknown as Record<string, unknown>,
				createdAt: link.createdAt,
			});
		}
		return link;
	}

	listTaskWorkLinks(taskId?: string): TaskWorkLink[] {
		const links = this.readLinks();
		const filtered = taskId ? links.filter((l) => l.taskId === taskId) : links;
		return [...filtered].sort((a, b) => b.createdAt - a.createdAt);
	}

	/** Answers: "Which agent introduced this test regression?" */
	findRegressionAuthor(testOrFileQuery: string): TaskWorkLink | null {
		const q = testOrFileQuery.trim().toLowerCase();
		if (!q) {
			return null;
		}
		const ordered = [...this.readLinks()].sort((a, b) => b.createdAt - a.createdAt);
		return (
			ordered.find(
				(l) =>
					l.testsPassed === false &&
					((l.failedTestName && l.failedTestName.toLowerCase().includes(q)) ||
						l.filesModified.some((f) => f.toLowerCase().includes(q)) ||
						l.summary.toLowerCase().includes(q)),
			) ??
			ordered.find((l) => l.filesModified.some((f) => f.toLowerCase().includes(q))) ??
			null
		);
	}

	/** Answers: "How many tokens and USD were required to close issue #X?" */
	getTaskTokenUsage(taskId: string): {
		taskId: string;
		totalTokens: number;
		totalCostUsd: number;
		sessions: number;
		agents: string[];
	} {
		const links = this.readLinks().filter((l) => l.taskId === taskId);
		const agents = new Set<string>();
		let totalTokens = 0;
		let totalCostUsd = 0;
		for (const l of links) {
			totalTokens += l.tokensUsed;
			totalCostUsd += l.estimatedCostUsd;
			agents.add(l.agentId);
		}
		return {
			taskId,
			totalTokens,
			totalCostUsd: Math.round(totalCostUsd * 10000) / 10000,
			sessions: links.length,
			agents: Array.from(agents),
		};
	}

	/** Answers: "Which assistant currently has headroom and verified capabilities to take the next ticket?" */
	recommendAssistantForTask(
		states: ProviderState[],
		activeAgents: AgentSession[] = [],
		discoveredModels: DiscoveredModelInfo[] = [],
	): AssistantRecommendation {
		const busyCounts = new Map<string, number>();
		for (const a of activeAgents) {
			if (a.status === 'thinking' || a.status === 'executing_tool' || a.status === 'waiting_approval') {
				busyCounts.set(a.provider, (busyCounts.get(a.provider) ?? 0) + 1);
			}
		}

		const providerCompat = (id: ProviderId): ModelCompatibility =>
			id === 'routatic' ? 'opencode' : id === 'direct' ? 'api' : id;

		const candidates: Array<{
			id: ProviderId;
			label: string;
			remainingPercent: number;
			busy: boolean;
			score: number;
			willExhaustEarly: boolean;
			defaultModel?: string;
		}> = [];

		for (const s of states) {
			if (!s.active || !s.snapshot) {
				continue;
			}
			const w = selectWindow(s.snapshot.windows, 'max');
			const used = w ? w.percent : 0;
			const remaining = Math.max(0, Math.round((100 - used) * 10) / 10);
			if (remaining <= 0) {
				continue;
			}
			const busyCount = busyCounts.get(s.id) ?? 0;
			const busy = busyCount > 0;
			const compat = providerCompat(s.id);
			const connectedModels = discoveredModels.filter(
				(m) => m.availability === 'connected' && m.compatibility.includes(compat),
			);
			const defaultModel =
				connectedModels.find((m) => m.isDefault)?.id ?? connectedModels[0]?.id;

			let score = remaining;
			if (w?.willExhaustBeforeReset) {
				score -= 35;
			}
			if (s.error) {
				score -= 30;
			}
			score -= busyCount * 15;
			if (connectedModels.length > 0) {
				score += 10;
			}

			candidates.push({
				id: s.id,
				label: s.label,
				remainingPercent: remaining,
				busy,
				score,
				willExhaustEarly: Boolean(w?.willExhaustBeforeReset),
				defaultModel,
			});
		}

		if (candidates.length === 0) {
			const hasExhausted = states.some((s) => s.active && s.snapshot);
			return {
				recommendedProvider: null,
				label: 'None',
				reason: hasExhausted
					? 'All active providers are currently at 0% remaining quota — wait for a window reset or use a local model.'
					: 'No active AI providers connected with quota data',
				availablePercentRemaining: 0,
				alternatives: [],
			};
		}

		candidates.sort((a, b) => b.score - a.score || b.remainingPercent - a.remainingPercent);

		const best = candidates[0];
		const modelNote = best.defaultModel ? ` · model: ${best.defaultModel}` : '';
		const forecastNote = best.willExhaustEarly ? ' (forecast warns early exhaustion)' : '';
		return {
			recommendedProvider: best.id,
			label: best.label,
			reason: `${best.label} has ${best.remainingPercent}% quota remaining${best.busy ? ' (currently busy)' : ' and is idle'}${modelNote}${forecastNote}`,
			availablePercentRemaining: best.remainingPercent,
			alternatives: candidates.slice(1).map((c) => ({
				id: c.id,
				label: c.label,
				remainingPercent: c.remainingPercent,
			})),
		};
	}

	getSummary(
		states: ProviderState[] = [],
		activeAgents: AgentSession[] = [],
		discoveredModels: DiscoveredModelInfo[] = [],
	) {
		const links = this.readLinks();
		return {
			findingsCount: this.queryContext('', undefined, 200).length,
			recentFindings: this.queryContext('', undefined, 10),
			linksCount: links.length,
			recentLinks: links.slice(0, 15),
			recommendation: this.recommendAssistantForTask(states, activeAgents, discoveredModels),
		};
	}
}
