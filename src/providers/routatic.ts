import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFile } from 'child_process';
import type {
	DetectionResult,
	ProviderSnapshot,
	QuotaWindow,
	StatRow,
	UsageProvider,
} from './types';

/**
 * routatic-proxy usage.
 *
 * This reads the proxy's SQLite database directly. The HTTP dashboard
 * (`/api/metrics`, `/api/history`, `/api/perf/models`) is deliberately NOT
 * used: it only answers while the proxy process is running, so usage would
 * vanish from the panel the moment the proxy stopped, and it forced a
 * localhost round trip for data already sitting on disk.
 */

const DEFAULT_DB = path.join(os.homedir(), '.local/share/routatic-proxy/data.db');

export interface RequestRow {
	id: string;
	model: string;
	provider: string;
	scenario: string;
	startTime: string;
	durationMs: number;
	inputTokens: number;
	outputTokens: number;
	streaming: boolean;
	success: boolean;
}

export interface ModelPerf {
	model: string;
	count: number;
	success: number;
	failed: number;
	avgMs: number;
	p50Ms: number;
	p90Ms: number;
	p99Ms: number;
}

/** $/M tokens. */
const MODEL_PRICING: Record<string, { input: number; output: number; cachedRead: number }> = {
	'glm-5.2': { input: 1.4, output: 4.4, cachedRead: 0.26 },
	'glm-5.1': { input: 1.4, output: 4.4, cachedRead: 0.26 },
	'kimi-k3': { input: 3, output: 15, cachedRead: 0.3 },
	'kimi-k2.7-code': { input: 0.95, output: 4, cachedRead: 0.19 },
	'kimi-k2.6': { input: 0.95, output: 4, cachedRead: 0.16 },
	'deepseek-v4-pro': { input: 0.435, output: 0.87, cachedRead: 0.003625 },
	'deepseek-v4-flash': { input: 0.14, output: 0.28, cachedRead: 0.0028 },
	'mimo-v2.5': { input: 0.14, output: 0.28, cachedRead: 0.0028 },
	'mimo-v2.5-pro': { input: 0.435, output: 0.87, cachedRead: 0.003625 },
	'minimax-m3': { input: 0.3, output: 1.2, cachedRead: 0.06 },
	'minimax-m2.7': { input: 0.3, output: 1.2, cachedRead: 0.06 },
	'qwen3.8-max': { input: 2, output: 6, cachedRead: 0.25 },
	'qwen3.7-max': { input: 2.5, output: 7.5, cachedRead: 0.5 },
	'qwen3.7-plus': { input: 0.4, output: 1.6, cachedRead: 0.04 },
	'qwen3.6-plus': { input: 0.5, output: 3, cachedRead: 0.05 },
	hy3: { input: 0.14, output: 0.58, cachedRead: 0.035 },
	'grok-4.5': { input: 2, output: 6, cachedRead: 0.3 },
	'gpt-5.6-luna': { input: 0.2, output: 1.2, cachedRead: 0.02 },
};

/** Share of input tokens assumed to be uncached; the rest bills at cache-read rates. */
const CACHE_FACTOR = 0.15;

function estimateCost(model: string, inputTokens: number, outputTokens: number): number {
	const pricing = MODEL_PRICING[model];
	if (!pricing) {
		return (inputTokens * 1) / 1e6 + (outputTokens * 4) / 1e6;
	}
	const inputCost = (inputTokens / 1e6) * pricing.input * CACHE_FACTOR;
	const outputCost = (outputTokens / 1e6) * pricing.output;
	return inputCost + outputCost;
}

const BINARY_NAMES =
	process.platform === 'win32'
		? ['routatic-proxy.exe', 'oc-go-cc.exe']
		: ['routatic-proxy', 'oc-go-cc'];

export function findRoutaticBinary(): string | null {
	const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
	dirs.push('/usr/local/bin', path.join(os.homedir(), '.local', 'bin'));
	for (const dir of dirs) {
		for (const name of BINARY_NAMES) {
			const candidate = path.join(dir, name);
			try {
				if (fs.statSync(candidate).isFile()) {
					return candidate;
				}
			} catch {
				/* next */
			}
		}
	}
	return null;
}

export function routaticDbPath(override?: string): string {
	if (override && override.trim()) {
		return override.trim();
	}
	return process.env.ROUTATIC_DB_PATH || DEFAULT_DB;
}

function sqliteJson(dbPath: string, query: string): Promise<unknown[]> {
	return new Promise((resolve, reject) => {
		execFile(
			'sqlite3',
			['-readonly', '-json', dbPath, query],
			{ timeout: 8000, maxBuffer: 32 * 1024 * 1024 },
			(err, stdout, stderr) => {
				if (err) {
					const detail = (stderr || err.message).trim();
					reject(
						new Error(
							/not found|ENOENT/i.test(detail)
								? 'sqlite3 CLI not found on PATH — required to read the routatic database'
								: `sqlite3 failed: ${detail}`,
						),
					);
					return;
				}
				const text = stdout.trim();
				if (!text) {
					resolve([]);
					return;
				}
				try {
					resolve(JSON.parse(text));
				} catch (parseErr) {
					reject(new Error(`Unreadable sqlite3 output: ${String(parseErr)}`));
				}
			},
		);
	});
}

function num(v: unknown): number {
	const n = typeof v === 'number' ? v : parseInt(String(v ?? ''), 10);
	return Number.isFinite(n) ? n : 0;
}

async function readRequests(dbPath: string): Promise<RequestRow[]> {
	const rows = (await sqliteJson(
		dbPath,
		'SELECT id, model, provider, scenario, start_time, duration_ms, input_tokens, output_tokens, streaming, success FROM requests ORDER BY start_time DESC',
	)) as Record<string, unknown>[];

	return rows.map((r) => ({
		// `requests.id` is TEXT (a uuid), not an integer.
		id: String(r.id ?? ''),
		model: String(r.model ?? 'unknown'),
		provider: String(r.provider ?? 'unknown'),
		scenario: String(r.scenario ?? ''),
		startTime: String(r.start_time ?? ''),
		durationMs: num(r.duration_ms),
		inputTokens: num(r.input_tokens),
		outputTokens: num(r.output_tokens),
		streaming: num(r.streaming) === 1,
		success: num(r.success) === 1,
	}));
}

function percentile(sorted: number[], p: number): number {
	if (sorted.length === 0) {
		return 0;
	}
	const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
	return Math.round(sorted[idx]);
}

function computePerf(rows: RequestRow[]): ModelPerf[] {
	const byModel = new Map<string, RequestRow[]>();
	const cutoff = Date.now() - 24 * 60 * 60 * 1000;
	for (const row of rows) {
		const ts = new Date(row.startTime).getTime();
		if (Number.isNaN(ts) || ts < cutoff) {
			continue;
		}
		const list = byModel.get(row.model);
		if (list) {
			list.push(row);
		} else {
			byModel.set(row.model, [row]);
		}
	}
	const out: ModelPerf[] = [];
	for (const [model, list] of byModel) {
		const durations = list.map((r) => r.durationMs).sort((a, b) => a - b);
		const success = list.filter((r) => r.success).length;
		out.push({
			model,
			count: list.length,
			success,
			failed: list.length - success,
			avgMs: Math.round(durations.reduce((a, b) => a + b, 0) / (durations.length || 1)),
			p50Ms: percentile(durations, 50),
			p90Ms: percentile(durations, 90),
			p99Ms: percentile(durations, 99),
		});
	}
	return out.sort((a, b) => b.count - a.count);
}

export interface RoutaticLimits {
	fiveHour: number;
	weekly: number;
	monthly: number;
}

export class RoutaticProvider implements UsageProvider {
	readonly id = 'routatic' as const;
	readonly label = 'OpenCode (routatic)';

	/** Populated on every fetch so the panel can render the model breakdown. */
	lastDetail: { rows: RequestRow[]; perf: ModelPerf[] } | null = null;

	constructor(
		private readonly getDbOverride: () => string | undefined,
		private readonly getLimits: () => RoutaticLimits,
	) {}

	async detect(): Promise<DetectionResult> {
		const db = routaticDbPath(this.getDbOverride());
		if (fs.existsSync(db)) {
			return { detected: true };
		}
		// The database only appears after the first proxied request, so a fresh
		// install is still "present" — report it and let the fetch explain.
		if (findRoutaticBinary()) {
			return { detected: true, reason: `routatic-proxy installed, no database yet at ${db}` };
		}
		return { detected: false, reason: `routatic-proxy not installed (no database at ${db})` };
	}

	async fetch(): Promise<ProviderSnapshot> {
		const db = routaticDbPath(this.getDbOverride());
		if (!fs.existsSync(db)) {
			throw new Error(`No routatic database at ${db}`);
		}

		const rows = await readRequests(db);
		const perf = computePerf(rows);
		this.lastDetail = { rows, perf };

		const now = Date.now();
		const spans = {
			fiveHour: 5 * 60 * 60 * 1000,
			weekly: 7 * 24 * 60 * 60 * 1000,
			monthly: 30 * 24 * 60 * 60 * 1000,
		};
		let spent5h = 0;
		let spent7d = 0;
		let spent30d = 0;
		let totalInput = 0;
		let totalOutput = 0;
		let successCount = 0;
		const modelCounts: Record<string, number> = {};

		for (const row of rows) {
			totalInput += row.inputTokens;
			totalOutput += row.outputTokens;
			modelCounts[row.model] = (modelCounts[row.model] ?? 0) + 1;
			if (!row.success) {
				continue;
			}
			successCount++;
			const ts = new Date(row.startTime).getTime();
			if (Number.isNaN(ts)) {
				continue;
			}
			const age = now - ts;
			const cost = estimateCost(row.model, row.inputTokens, row.outputTokens);
			if (age <= spans.fiveHour) {
				spent5h += cost;
			}
			if (age <= spans.weekly) {
				spent7d += cost;
			}
			if (age <= spans.monthly) {
				spent30d += cost;
			}
		}

		const limits = this.getLimits();
		const costWindow = (
			key: string,
			label: string,
			scope: 'short' | 'long',
			spent: number,
			limit: number,
			span: number,
		): QuotaWindow => ({
			key,
			label,
			scope,
			percent: limit > 0 ? Math.min((spent / limit) * 100, 100) : 0,
			resetsAt: new Date(now + span),
			detail: `$${spent.toFixed(2)} / $${limit}`,
		});

		const windows: QuotaWindow[] = [
			costWindow('5h', '5-Hour Rolling', 'short', spent5h, limits.fiveHour, spans.fiveHour),
			costWindow('7d', 'Weekly', 'long', spent7d, limits.weekly, spans.weekly),
			costWindow('30d', 'Monthly', 'long', spent30d, limits.monthly, spans.monthly),
		];

		const stats: StatRow[] = [
			{ label: 'Total requests', value: `${rows.length} (${rows.length - successCount} failed)` },
			{ label: 'Input tokens', value: `${totalInput}` },
			{ label: 'Output tokens', value: `${totalOutput}` },
		];

		const sections = [];
		const topModels = Object.entries(modelCounts).sort((a, b) => b[1] - a[1]);
		if (topModels.length > 0) {
			sections.push({
				title: 'Model breakdown',
				rows: topModels.map(([model, count]) => ({ label: model, value: `${count} req` })),
			});
		}
		if (perf.length > 0) {
			sections.push({
				title: 'Performance (24h)',
				rows: perf.slice(0, 6).map((p) => ({
					label: p.model,
					value: `${p.count} req · p50 ${p.p50Ms}ms · p99 ${p.p99Ms}ms`,
				})),
			});
		}

		return {
			id: this.id,
			label: this.label,
			windows,
			stats,
			sections,
			requests: rows.length,
			tokens: totalInput + totalOutput,
			fetchedAt: new Date(),
		};
	}
}

export const DEFAULT_MAPPINGS = [
	{ claudeModel: 'claude-opus-5', openCodeModel: 'kimi-k3', family: 'opus' },
	{ claudeModel: 'claude-sonnet-5', openCodeModel: 'minimax-m3', family: 'sonnet' },
	{ claudeModel: 'claude-haiku-4.5', openCodeModel: 'deepseek-v4-flash', family: 'haiku' },
];

export function getDefaultMappings() {
	return [...DEFAULT_MAPPINGS];
}
