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
export const MODEL_PRICING: Record<string, { input: number; output: number; cachedRead: number }> = {
	'glm-5.2': { input: 1.4, output: 4.4, cachedRead: 0.26 },
	'glm-5.1': { input: 1.4, output: 4.4, cachedRead: 0.26 },
	'glm-4': { input: 1.0, output: 3.0, cachedRead: 0.2 },
	'kimi-k3': { input: 3, output: 15, cachedRead: 0.3 },
	'kimi-k2.7-code': { input: 0.95, output: 4, cachedRead: 0.19 },
	'kimi-k2.6': { input: 0.95, output: 4, cachedRead: 0.16 },
	'deepseek-v4-pro': { input: 0.435, output: 0.87, cachedRead: 0.003625 },
	'deepseek-v4-flash': { input: 0.14, output: 0.28, cachedRead: 0.0028 },
	'deepseek-v3': { input: 0.14, output: 0.28, cachedRead: 0.014 },
	'deepseek-r1': { input: 0.55, output: 2.19, cachedRead: 0.14 },
	'mimo-v2.5': { input: 0.14, output: 0.28, cachedRead: 0.0028 },
	'mimo-v2.5-pro': { input: 0.435, output: 0.87, cachedRead: 0.003625 },
	'minimax-m3': { input: 0.3, output: 1.2, cachedRead: 0.06 },
	'minimax-m2.7': { input: 0.3, output: 1.2, cachedRead: 0.06 },
	'qwen3.8-max': { input: 2, output: 6, cachedRead: 0.25 },
	'qwen3.7-max': { input: 2.5, output: 7.5, cachedRead: 0.5 },
	'qwen3.7-plus': { input: 0.4, output: 1.6, cachedRead: 0.04 },
	'qwen3.6-plus': { input: 0.5, output: 3, cachedRead: 0.05 },
	'qwen-2.5-coder-32b': { input: 0.2, output: 0.6, cachedRead: 0.05 },
	hy3: { input: 0.14, output: 0.58, cachedRead: 0.035 },
	'grok-4.5': { input: 2, output: 6, cachedRead: 0.3 },
	'gpt-5.6-luna': { input: 0.2, output: 1.2, cachedRead: 0.02 },
	'gpt-4o': { input: 2.5, output: 10, cachedRead: 1.25 },
	'gpt-4o-mini': { input: 0.15, output: 0.6, cachedRead: 0.075 },
	'o3-mini': { input: 1.1, output: 4.4, cachedRead: 0.55 },
	'claude-3-7-sonnet': { input: 3, output: 15, cachedRead: 0.3 },
	'claude-3-5-sonnet': { input: 3, output: 15, cachedRead: 0.3 },
	'claude-3-5-haiku': { input: 0.8, output: 4, cachedRead: 0.08 },
	'claude-3-opus': { input: 15, output: 75, cachedRead: 1.5 },
	'claude-sonnet-5': { input: 3, output: 15, cachedRead: 0.3 },
	'claude-opus-5': { input: 15, output: 75, cachedRead: 1.5 },
	'claude-haiku-4.5': { input: 0.8, output: 4, cachedRead: 0.08 },
	'gemini-2.0-flash': { input: 0.1, output: 0.4, cachedRead: 0.025 },
	'gemini-1.5-pro': { input: 1.25, output: 5, cachedRead: 0.3125 },
};

export function normalizeModelName(raw: string): string {
	let name = String(raw ?? '').trim().toLowerCase();
	if (name.includes('/')) {
		name = name.split('/').pop()!;
	}
	if (name.includes(':')) {
		name = name.split(':')[0]!;
	}
	return name;
}

/** Share of input tokens assumed to be uncached; the rest bills at cache-read rates. */
const CACHE_FACTOR = 0.15;

export function estimateCost(model: string, inputTokens: number, outputTokens: number): number {
	const normalized = normalizeModelName(model);
	const pricing = MODEL_PRICING[normalized] ?? MODEL_PRICING[model];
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

export function defaultRoutaticDbCandidates(): string[] {
	const home = os.homedir();
	const candidates: string[] = [];
	if (process.env.ROUTATIC_DB_PATH) {
		candidates.push(process.env.ROUTATIC_DB_PATH);
	}
	if (process.platform === 'win32') {
		const localAppData = process.env.LOCALAPPDATA;
		const appData = process.env.APPDATA;
		if (localAppData) {
			candidates.push(path.join(localAppData, 'routatic-proxy', 'data.db'));
		}
		if (appData) {
			candidates.push(path.join(appData, 'routatic-proxy', 'data.db'));
		}
	} else if (process.platform === 'darwin') {
		candidates.push(path.join(home, 'Library', 'Application Support', 'routatic-proxy', 'data.db'));
	}
	const xdgData = process.env.XDG_DATA_HOME;
	if (xdgData) {
		candidates.push(path.join(xdgData, 'routatic-proxy', 'data.db'));
	}
	candidates.push(path.join(home, '.local', 'share', 'routatic-proxy', 'data.db'));
	candidates.push(path.join(home, '.routatic-proxy', 'data.db'));
	return candidates;
}

export function routaticDbPath(override?: string): string {
	if (override && override.trim()) {
		return override.trim();
	}
	const candidates = defaultRoutaticDbCandidates();
	for (const candidate of candidates) {
		if (fs.existsSync(candidate)) {
			return candidate;
		}
	}
	return candidates[0] ?? DEFAULT_DB;
}

function queryWithNodeSqlite(dbPath: string, query: string): unknown[] | null {
	try {
		// Use dynamic require so this loads in environments where node:sqlite is present (Node 22+)
		const sqlite = require('node:sqlite');
		if (!sqlite?.DatabaseSync) {
			return null;
		}
		const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
		try {
			const stmt = db.prepare(query);
			return stmt.all() as unknown[];
		} finally {
			db.close();
		}
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		if (msg.includes('Cannot find module') || msg.includes('node:sqlite')) {
			return null;
		}
		throw err;
	}
}

function queryWithPython(dbPath: string, query: string): Promise<unknown[] | null> {
	return new Promise((resolve) => {
		const pyCode =
			'import sqlite3, json, sys\n' +
			'try:\n' +
			'    con = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True)\n' +
			'    con.row_factory = sqlite3.Row\n' +
			'    cur = con.cursor()\n' +
			'    cur.execute(sys.argv[2])\n' +
			'    rows = [dict(r) for r in cur.fetchall()]\n' +
			'    print(json.dumps(rows))\n' +
			'except Exception:\n' +
			'    sys.exit(1)\n';
		execFile('python', ['-c', pyCode, dbPath, query], { timeout: 8000, maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => {
			if (err || !stdout.trim()) {
				resolve(null);
			} else {
				try {
					resolve(JSON.parse(stdout.trim()));
				} catch {
					resolve(null);
				}
			}
		});
	});
}

export async function sqliteJson(dbPath: string, query: string): Promise<unknown[]> {
	// 1. Prefer Node.js 22+ built-in DatabaseSync (fastest, in-process, zero external binary dependency)
	const nodeResult = queryWithNodeSqlite(dbPath, query);
	if (nodeResult !== null) {
		return nodeResult;
	}

	// 2. Try sqlite3 CLI
	try {
		const cliResult = await new Promise<unknown[]>((resolve, reject) => {
			execFile(
				'sqlite3',
				['-readonly', '-json', dbPath, query],
				{ timeout: 8000, maxBuffer: 32 * 1024 * 1024 },
				(err, stdout, stderr) => {
					if (err) {
						const detail = (stderr || err.message).trim();
						reject(new Error(detail));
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
		return cliResult;
	} catch (cliErr) {
		// 3. Fall back to Python's built-in sqlite3 module if available
		const pyResult = await queryWithPython(dbPath, query);
		if (pyResult !== null) {
			return pyResult;
		}

		const detail = cliErr instanceof Error ? cliErr.message : String(cliErr);
		throw new Error(
			/not found|ENOENT/i.test(detail)
				? 'SQLite support requires Node.js 22+ (DatabaseSync), sqlite3 CLI on PATH, or Python'
				: `SQLite query failed: ${detail}`,
		);
	}
}

function num(v: unknown): number {
	const n = typeof v === 'number' ? v : parseInt(String(v ?? ''), 10);
	return Number.isFinite(n) ? n : 0;
}

export async function readRequests(dbPath: string): Promise<RequestRow[]> {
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

export function percentile(sorted: number[], p: number): number {
	if (sorted.length === 0) {
		return 0;
	}
	const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
	return Math.round(sorted[idx]);
}

export function computePerf(rows: RequestRow[]): ModelPerf[] {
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
		): QuotaWindow => ({
			key,
			label,
			scope,
			percent: limit > 0 ? Math.min((spent / limit) * 100, 100) : 0,
			// Rolling local spend window does not have a vendor-defined reset timestamp.
			resetsAt: null,
			detail: `$${spent.toFixed(2)} / $${limit} (est.)`,
			confidence: 'estimated',
		});

		const windows: QuotaWindow[] = [
			costWindow('5h', '5-Hour Rolling', 'short', spent5h, limits.fiveHour),
			costWindow('7d', 'Weekly', 'long', spent7d, limits.weekly),
			costWindow('30d', 'Monthly', 'long', spent30d, limits.monthly),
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
			quotaStatus: 'estimated',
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
