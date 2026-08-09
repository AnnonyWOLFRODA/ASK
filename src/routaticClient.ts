import * as http from 'http';
import { exec } from 'child_process';
import * as path from 'path';
import * as os from 'os';
import { OpenCodeUsageData, ModelMapping, CostBucket, HistoryEntry } from './types';

const DEFAULT_BASE_URL = 'http://127.0.0.1:3445';
const DB_PATH = path.join(os.homedir(), '.local/share/routatic-proxy/data.db');

const MODEL_PRICING: Record<string, { input: number; output: number; cachedRead: number }> = {
	'glm-5.2': { input: 1.40, output: 4.40, cachedRead: 0.26 },
	'glm-5.1': { input: 1.40, output: 4.40, cachedRead: 0.26 },
	'kimi-k3': { input: 3.00, output: 15.00, cachedRead: 0.30 },
	'kimi-k2.7-code': { input: 0.95, output: 4.00, cachedRead: 0.19 },
	'kimi-k2.6': { input: 0.95, output: 4.00, cachedRead: 0.16 },
	'deepseek-v4-pro': { input: 0.435, output: 0.87, cachedRead: 0.003625 },
	'deepseek-v4-flash': { input: 0.14, output: 0.28, cachedRead: 0.0028 },
	'mimo-v2.5': { input: 0.14, output: 0.28, cachedRead: 0.0028 },
	'mimo-v2.5-pro': { input: 0.435, output: 0.87, cachedRead: 0.003625 },
	'minimax-m3': { input: 0.30, output: 1.20, cachedRead: 0.06 },
	'minimax-m2.7': { input: 0.30, output: 1.20, cachedRead: 0.06 },
	'qwen3.8-max': { input: 2.00, output: 6.00, cachedRead: 0.25 },
	'qwen3.7-max': { input: 2.50, output: 7.50, cachedRead: 0.50 },
	'qwen3.7-plus': { input: 0.40, output: 1.60, cachedRead: 0.04 },
	'qwen3.6-plus': { input: 0.50, output: 3.00, cachedRead: 0.05 },
	'hy3': { input: 0.14, output: 0.58, cachedRead: 0.035 },
	'grok-4.5': { input: 2.00, output: 6.00, cachedRead: 0.30 },
	'gpt-5.6-luna': { input: 0.20, output: 1.20, cachedRead: 0.02 },
};

const CACHE_FACTOR = 0.15;

function estimateCost(model: string, inputTokens: number, outputTokens: number): number {
	const pricing = MODEL_PRICING[model];
	if (!pricing) {
		return (inputTokens * 1.0 / 1_000_000) + (outputTokens * 4.0 / 1_000_000);
	}
	const inputCost = (inputTokens / 1_000_000) * pricing.input * CACHE_FACTOR;
	const outputCost = (outputTokens / 1_000_000) * pricing.output;
	return inputCost + outputCost;
}

function httpGet(url: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const parsed = new URL(url);
		const req = http.get({
			hostname: parsed.hostname,
			port: parsed.port,
			path: parsed.pathname + parsed.search,
			headers: { 'Connection': 'close' },
		}, (res) => {
			let body = '';
			res.on('data', (chunk: Buffer) => (body += chunk.toString()));
			res.on('end', () => {
				if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
					resolve(body);
				} else {
					reject(new Error(`HTTP ${res.statusCode}: ${body}`));
				}
			});
		});
		req.on('error', reject);
		req.setTimeout(5000, () => {
			req.destroy(new Error('Request timed out'));
		});
	});
}

function readFromDB(): Promise<HistoryEntry[]> {
	return new Promise((resolve, reject) => {
		const query = `SELECT id, model, provider, scenario, start_time, duration_ms, input_tokens, output_tokens, streaming, success FROM requests`;
		exec(`sqlite3 -csv "${DB_PATH}" "${query}"`, { timeout: 5000 }, (err, stdout, stderr) => {
			if (err) {
				reject(new Error(`sqlite3 failed: ${stderr || err.message}`));
				return;
			}
			const lines = stdout.trim().split('\n').filter(l => l.length > 0);
			const entries: HistoryEntry[] = [];
			for (const line of lines) {
				const cols = line.split(',');
				if (cols.length < 10) { continue; }
				entries.push({
					id: parseInt(cols[0], 10) || 0,
					model: cols[1] || 'unknown',
					provider: cols[2] || 'unknown',
					scenario: cols[3] || '',
					startTime: cols[4] || '',
					durationMs: parseInt(cols[5], 10) || 0,
					inputTokens: parseInt(cols[6], 10) || 0,
					outputTokens: parseInt(cols[7], 10) || 0,
					streaming: cols[8] === '1',
					success: cols[9] === '1',
				});
			}
			resolve(entries);
		});
	});
}

async function fetchFromHTTP(baseUrl: string): Promise<{ metrics: any; history: HistoryEntry[]; perf: any[] }> {
	const [metricsRaw, historyRaw, perfRaw] = await Promise.all([
		httpGet(`${baseUrl}/api/metrics`).catch(() => null),
		httpGet(`${baseUrl}/api/history`).catch(() => null),
		httpGet(`${baseUrl}/api/perf/models?range=24h`).catch(() => null),
	]);

	if (!metricsRaw) {
		throw new Error('Proxy unreachable');
	}

	const metrics = JSON.parse(metricsRaw);
	const history = historyRaw ? JSON.parse(historyRaw) : [];
	const perf = perfRaw ? JSON.parse(perfRaw) : [];

	const allHistory: HistoryEntry[] = (Array.isArray(history) ? history : []).map((h: any) => ({
		id: h.id ?? 0,
		model: h.model ?? 'unknown',
		provider: h.provider ?? 'unknown',
		scenario: h.scenario ?? '',
		startTime: h.start_time ?? h.startTime ?? '',
		durationMs: h.duration_ms ?? h.durationMs ?? 0,
		inputTokens: h.input_tokens ?? h.inputTokens ?? 0,
		outputTokens: h.output_tokens ?? h.outputTokens ?? 0,
		streaming: h.streaming ?? false,
		success: h.success ?? false,
	}));

	const modelPerf = (Array.isArray(perf) ? perf : []).map((p: any) => ({
		model: p.model ?? 'unknown',
		count: p.count ?? 0,
		success: p.success ?? 0,
		failed: p.failed ?? 0,
		avgMs: p.avg_ms ?? 0,
		p50Ms: p.p50_ms ?? 0,
		p90Ms: p.p90_ms ?? 0,
		p99Ms: p.p99_ms ?? 0,
	}));

	return { metrics, history: allHistory, perf: modelPerf };
}

export async function fetchOpenCodeUsage(baseUrl: string = DEFAULT_BASE_URL): Promise<OpenCodeUsageData> {
	let allHistory: HistoryEntry[];
	let modelPerf: any[] = [];
	let metrics: any = { proxy_running: true, requests_received: 0, requests_success: 0, requests_failed: 0, model_counts: {} };

	try {
		allHistory = await readFromDB();
	} catch {
		const httpData = await fetchFromHTTP(baseUrl);
		allHistory = httpData.history;
		modelPerf = httpData.perf;
		metrics = httpData.metrics;
	}

	if (modelPerf.length === 0) {
		try {
			const perfRaw = await httpGet(`${baseUrl}/api/perf/models?range=24h`);
			const perf = JSON.parse(perfRaw);
			modelPerf = (Array.isArray(perf) ? perf : []).map((p: any) => ({
				model: p.model ?? 'unknown',
				count: p.count ?? 0,
				success: p.success ?? 0,
				failed: p.failed ?? 0,
				avgMs: p.avg_ms ?? 0,
				p50Ms: p.p50_ms ?? 0,
				p90Ms: p.p90_ms ?? 0,
				p99Ms: p.p99_ms ?? 0,
			}));
		} catch { /* perf optional */ }
	}

	const recentHistory = allHistory.slice(0, 50);

	let totalInputTokens = 0;
	let totalOutputTokens = 0;
	for (const h of allHistory) {
		totalInputTokens += h.inputTokens;
		totalOutputTokens += h.outputTokens;
	}

	const now = Date.now();
	const fiveHoursMs = 5 * 60 * 60 * 1000;
	const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
	const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;

	let spent5h = 0, spent7d = 0, spent30d = 0;
	let successCount = 0;
	for (const h of allHistory) {
		if (!h.success) { continue; }
		successCount++;
		const ts = new Date(h.startTime).getTime();
		if (isNaN(ts)) { continue; }
		const age = now - ts;
		const cost = estimateCost(h.model, h.inputTokens, h.outputTokens);
		if (age <= fiveHoursMs) { spent5h += cost; }
		if (age <= sevenDaysMs) { spent7d += cost; }
		if (age <= thirtyDaysMs) { spent30d += cost; }
	}

	const fiveHour: CostBucket = {
		spent: spent5h,
		limit: 12,
		percentage: Math.min((spent5h / 12) * 100, 100),
		resetsAt: new Date(now + fiveHoursMs),
		label: '5-Hour Rolling',
	};
	const weekly: CostBucket = {
		spent: spent7d,
		limit: 30,
		percentage: Math.min((spent7d / 30) * 100, 100),
		resetsAt: new Date(now + sevenDaysMs),
		label: 'Weekly',
	};
	const monthly: CostBucket = {
		spent: spent30d,
		limit: 60,
		percentage: Math.min((spent30d / 60) * 100, 100),
		resetsAt: new Date(now + thirtyDaysMs),
		label: 'Monthly',
	};

	return {
		proxyRunning: metrics.proxy_running ?? true,
		totalRequests: allHistory.length,
		totalSuccess: successCount,
		totalFailed: allHistory.length - successCount,
		modelCounts: metrics.model_counts ?? {},
		modelPerf,
		recentHistory,
		totalInputTokens,
		totalOutputTokens,
		fiveHour,
		weekly,
		monthly,
		fetchedAt: new Date(),
	};
}

const DEFAULT_MAPPINGS: ModelMapping[] = [
	{ claudeModel: 'claude-opus-5', openCodeModel: 'kimi-k3', family: 'opus' },
	{ claudeModel: 'claude-sonnet-5', openCodeModel: 'minimax-m3', family: 'sonnet' },
	{ claudeModel: 'claude-haiku-4.5', openCodeModel: 'deepseek-v4-flash', family: 'haiku' },
];

export function getDefaultMappings(): ModelMapping[] {
	return [...DEFAULT_MAPPINGS];
}
