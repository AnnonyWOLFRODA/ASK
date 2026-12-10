import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync, spawn } from 'child_process';
import {
	labelForWindowMinutes,
	type DetectionResult,
	type ProviderSnapshot,
	type QuotaWindow,
	type StatRow,
	type UsageProvider,
} from './types';

/**
 * Codex exposes quota through its app-server JSON-RPC surface, not over plain
 * HTTP: the ChatGPT backend sits behind bot protection that rejects anything
 * that is not the Codex client itself. So we drive the bundled `codex` binary
 * (`codex app-server`) over stdio and ask it two questions:
 *
 *   account/rateLimits/read -> GetAccountRateLimitsResponse (quota windows)
 *   account/usage/read      -> GetAccountTokenUsageResponse (token totals)
 */

const RPC_TIMEOUT_MS = 15000;

interface RateLimitWindow {
	usedPercent: number;
	windowDurationMins: number | null;
	/** Unix seconds. */
	resetsAt: number | null;
}

interface RateLimitSnapshot {
	limitId: string | null;
	limitName: string | null;
	primary: RateLimitWindow | null;
	secondary: RateLimitWindow | null;
	credits: { hasCredits: boolean; unlimited: boolean; balance: string | null } | null;
	spendControlReached: boolean | null;
	planType: string | null;
	rateLimitReachedType: string | null;
}

interface RateLimitsResponse {
	rateLimits: RateLimitSnapshot;
	rateLimitsByLimitId: Record<string, RateLimitSnapshot> | null;
	rateLimitResetCredits: { availableCount: number } | null;
}

interface TokenUsageResponse {
	summary: {
		lifetimeTokens: number | null;
		peakDailyTokens: number | null;
		longestRunningTurnSec: number | null;
		currentStreakDays: number | null;
		longestStreakDays: number | null;
	};
	dailyUsageBuckets: Array<{ startDate: string; tokens: number }> | null;
}

const EXE = process.platform === 'win32' ? '.exe' : '';

export function codexHome(): string {
	return process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

function fromPathCandidates(): string[] {
	const raw = process.env.PATH;
	if (!raw) {
		return [];
	}
	const out: string[] = [];
	const names = process.platform === 'win32' ? ['codex.exe', 'codex.cmd'] : ['codex'];
	for (const dir of raw.split(path.delimiter)) {
		if (!dir) {
			continue;
		}
		for (const name of names) {
			const candidate = path.join(dir, name);
			try {
				if (fs.statSync(candidate).isFile() && !out.includes(candidate)) {
					out.push(candidate);
				}
			} catch {
				/* next */
			}
		}
	}
	return out;
}

function compareSemverPaths(a: string, b: string): number {
	const extract = (p: string): number[] => {
		const m = p.match(/openai\.chatgpt-(\d+(?:\.\d+)*)/i);
		return m ? m[1].split('.').map((n) => Number(n) || 0) : [0];
	};
	const va = extract(a);
	const vb = extract(b);
	const len = Math.max(va.length, vb.length);
	for (let i = 0; i < len; i++) {
		const diff = (va[i] ?? 0) - (vb[i] ?? 0);
		if (diff !== 0) {
			return diff;
		}
	}
	return a.localeCompare(b);
}

function isRunnableCodexBinary(candidate: string): boolean {
	try {
		const isCmd = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(candidate);
		execFileSync(candidate, ['--version'], {
			timeout: 3000,
			stdio: 'ignore',
			windowsHide: true,
			shell: isCmd,
		});
		return true;
	} catch {
		return false;
	}
}

/**
 * The VS Code / Cursor ChatGPT extension ships the same binary the CLI uses,
 * under `openai.chatgpt-<version>-<target>/bin/<arch>/codex`. On machines where
 * only the extension is installed (or where a PATH shim is broken across Node versions),
 * this binary is reliable and self-contained.
 */
function fromEditorExtensions(): string[] {
	const home = os.homedir();
	const roots = [
		path.join(home, '.antigravity', 'extensions'),
		path.join(home, '.antigravity-server', 'extensions'),
		path.join(home, '.vscode-server', 'extensions'),
		path.join(home, '.vscode', 'extensions'),
		path.join(home, '.vscode-insiders', 'extensions'),
		path.join(home, '.vscode-server-insiders', 'extensions'),
		path.join(home, '.cursor', 'extensions'),
		path.join(home, '.cursor-server', 'extensions'),
		path.join(home, '.windsurf', 'extensions'),
		path.join(home, '.windsurf-server', 'extensions'),
		path.join(home, '.vscodium', 'extensions'),
		path.join(home, '.code-oss', 'extensions'),
		path.join(home, '.possum', 'extensions'),
		path.join(home, '.trae', 'extensions'),
	];
	const found: string[] = [];
	for (const root of roots) {
		let entries: string[];
		try {
			entries = fs.readdirSync(root);
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (!entry.startsWith('openai.chatgpt')) {
				continue;
			}
			const binRoot = path.join(root, entry, 'bin');
			let archDirs: string[];
			try {
				archDirs = fs.readdirSync(binRoot);
			} catch {
				continue;
			}
			for (const arch of archDirs) {
				const candidate = path.join(binRoot, arch, `codex${EXE}`);
				try {
					if (fs.statSync(candidate).isFile()) {
						found.push(candidate);
					}
				} catch {
					/* next */
				}
			}
		}
	}
	found.sort(compareSemverPaths);
	return found.reverse();
}

let cachedBinary: { value: string | null; at: number } | null = null;
const BINARY_CACHE_MS = 60000;

export function resolveCodexBinary(override?: string): string | null {
	if (override && override.trim()) {
		const explicit = override.trim();
		return fs.existsSync(explicit) ? explicit : null;
	}
	if (cachedBinary && Date.now() - cachedBinary.at < BINARY_CACHE_MS) {
		return cachedBinary.value;
	}
	const candidates = [
		...fromPathCandidates(),
		...fromEditorExtensions(),
		path.join(codexHome(), 'bin', `codex${EXE}`),
		`/usr/local/bin/codex${EXE}`,
	].filter((p, idx, arr) => Boolean(p) && arr.indexOf(p) === idx && fs.existsSync(p));

	const runnable = candidates.find((p) => isRunnableCodexBinary(p)) ?? candidates[0] ?? null;
	cachedBinary = { value: runnable, at: Date.now() };
	return runnable;
}

type PendingMap = Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>;

/** One short-lived app-server session; both reads happen on the same process. */
function callCodex(binary: string, extensionVersion: string): Promise<[RateLimitsResponse, TokenUsageResponse | null]> {
	return new Promise((resolve, reject) => {
		const child = spawn(binary, ['app-server'], {
			// Run from the home directory: a workspace with an untrusted
			// `.codex/` folder makes the server emit config warnings we do not
			// care about, and we never start a thread anyway.
			cwd: os.homedir(),
			stdio: ['pipe', 'pipe', 'ignore'],
			env: { ...process.env, RUST_LOG: 'error' },
		});

		const pending: PendingMap = new Map();
		let settled = false;
		let stdoutBuf = '';

		const finish = (err: Error | null, value?: [RateLimitsResponse, TokenUsageResponse | null]) => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			try {
				child.stdin.end();
			} catch {
				/* ignore */
			}
			child.kill();
			if (err) {
				reject(err);
			} else {
				resolve(value!);
			}
		};

		const timer = setTimeout(
			() => finish(new Error('codex app-server timed out')),
			RPC_TIMEOUT_MS,
		);

		child.stdin.on('error', () => {
			/* Ignore EPIPE when child closes stdin before or during write */
		});
		child.on('error', (err) =>
			finish(new Error(`Could not start codex app-server: ${err.message}`)),
		);
		child.on('exit', (code) => {
			if (!settled) {
				finish(new Error(`codex app-server exited early (code ${code ?? 'null'})`));
			}
		});

		const send = (msg: unknown) => {
			try {
				child.stdin.write(JSON.stringify(msg) + '\n');
			} catch (err) {
				finish(err instanceof Error ? err : new Error(String(err)));
			}
		};

		const request = <T>(id: number, method: string): Promise<T> =>
			new Promise<T>((res, rej) => {
				pending.set(id, { resolve: res as (v: unknown) => void, reject: rej });
				send({ jsonrpc: '2.0', id, method, params: null });
			});

		child.stdout.on('data', (chunk: Buffer) => {
			stdoutBuf += chunk.toString();
			let nl: number;
			while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
				const line = stdoutBuf.slice(0, nl).trim();
				stdoutBuf = stdoutBuf.slice(nl + 1);
				if (!line) {
					continue;
				}
				let msg: { id?: number; result?: unknown; error?: { message?: string } };
				try {
					msg = JSON.parse(line);
				} catch {
					continue; // notifications and log noise
				}
				if (typeof msg.id !== 'number') {
					continue;
				}
				const waiter = pending.get(msg.id);
				if (!waiter) {
					continue;
				}
				pending.delete(msg.id);
				if (msg.error) {
					waiter.reject(new Error(msg.error.message ?? 'codex RPC error'));
				} else {
					waiter.resolve(msg.result);
				}
			}
		});

		// initialize carries params, so it does not go through `request`.
		const initDone = new Promise<void>((res, rej) => {
			pending.set(0, { resolve: () => res(), reject: rej });
			send({
				jsonrpc: '2.0',
				id: 0,
				method: 'initialize',
				params: {
					clientInfo: {
						name: 'vscode-usage-tracker',
						title: 'Usage Tracker',
						version: extensionVersion,
					},
					capabilities: null,
				},
			});
		});

		initDone
			.then(async () => {
				send({ jsonrpc: '2.0', method: 'initialized', params: {} });
				const limits = await request<RateLimitsResponse>(2, 'account/rateLimits/read');
				// Token totals are a nice-to-have; quota is the point.
				const usage = await request<TokenUsageResponse>(3, 'account/usage/read').catch(
					() => null,
				);
				finish(null, [limits, usage]);
			})
			.catch((err: Error) => finish(err));
	});
}

export function formatTokens(n: number): string {
	if (n >= 1e9) {
		return `${(n / 1e9).toFixed(2)}B`;
	}
	if (n >= 1e6) {
		return `${(n / 1e6).toFixed(1)}M`;
	}
	if (n >= 1e3) {
		return `${(n / 1e3).toFixed(1)}K`;
	}
	return `${n}`;
}

export function toCodexWindow(
	raw: RateLimitWindow | null,
	keyPrefix: string,
	fallbackLabel: string,
	secondary = false,
): QuotaWindow | null {
	if (!raw || typeof raw.usedPercent !== 'number') {
		return null;
	}
	const named = labelForWindowMinutes(raw.windowDurationMins);
	return {
		key: `${keyPrefix}-${raw.windowDurationMins ?? 'na'}`,
		label: raw.windowDurationMins ? named.label : fallbackLabel,
		scope: named.scope,
		percent: raw.usedPercent,
		resetsAt: raw.resetsAt ? new Date(raw.resetsAt * 1000) : null,
		secondary,
	};
}

export class CodexProvider implements UsageProvider {
	readonly id = 'codex' as const;
	readonly label = 'Codex';

	constructor(
		private readonly getBinaryOverride: () => string | undefined,
		private readonly extensionVersion: string,
	) {}

	async detect(): Promise<DetectionResult> {
		const binary = resolveCodexBinary(this.getBinaryOverride());
		if (!binary) {
			return {
				detected: false,
				reason: 'codex binary not found (install the Codex CLI or the ChatGPT editor extension)',
			};
		}
		if (!fs.existsSync(path.join(codexHome(), 'auth.json'))) {
			return { detected: false, reason: `Not logged in — no ${path.join(codexHome(), 'auth.json')}` };
		}
		return { detected: true };
	}

	async fetch(): Promise<ProviderSnapshot> {
		const binary = resolveCodexBinary(this.getBinaryOverride());
		if (!binary) {
			throw new Error('codex binary not found');
		}

		const [limits, usage] = await callCodex(binary, this.extensionVersion);
		const snap = limits.rateLimits ?? ({} as RateLimitSnapshot);

		const windows: QuotaWindow[] = [];
		const primary = toCodexWindow(snap.primary, 'primary', 'Primary');
		const secondary = toCodexWindow(snap.secondary, 'secondary', 'Secondary');
		if (primary) {
			windows.push(primary);
		}
		if (secondary) {
			windows.push(secondary);
		}

		// Extra metered buckets (workspace credits, per-limit ids) are informative
		// only — they must not move the status bar number.
		const mainId = snap.limitId;
		for (const [limitId, bucket] of Object.entries(limits.rateLimitsByLimitId ?? {})) {
			if (limitId === mainId || !bucket) {
				continue;
			}
			const extra = toCodexWindow(bucket.primary, `${limitId}-primary`, limitId, true);
			if (extra) {
				windows.push({ ...extra, label: `${bucket.limitName ?? limitId}` });
			}
		}

		const stats: StatRow[] = [];
		if (snap.credits) {
			const credits = snap.credits.unlimited
				? 'unlimited'
				: snap.credits.balance !== null
					? snap.credits.balance
					: snap.credits.hasCredits
						? 'available'
						: 'none';
			stats.push({ label: 'Credits', value: credits });
		}
		if (limits.rateLimitResetCredits && limits.rateLimitResetCredits.availableCount > 0) {
			stats.push({
				label: 'Reset credits',
				value: `${limits.rateLimitResetCredits.availableCount}`,
			});
		}
		if (snap.spendControlReached) {
			stats.push({ label: 'Spend control', value: 'reached' });
		}
		if (snap.rateLimitReachedType) {
			stats.push({ label: 'Limit state', value: snap.rateLimitReachedType.replace(/_/g, ' ') });
		}

		let lifetimeTokens = 0;
		if (usage) {
			const s = usage.summary ?? {};
			if (s.lifetimeTokens) {
				lifetimeTokens = Number(s.lifetimeTokens);
				stats.push({ label: 'Lifetime tokens', value: formatTokens(lifetimeTokens) });
			}
			const today = (usage.dailyUsageBuckets ?? []).slice(-1)[0];
			if (today) {
				stats.push({ label: `Tokens ${today.startDate}`, value: formatTokens(Number(today.tokens)) });
			}
			if (s.peakDailyTokens) {
				stats.push({ label: 'Peak daily', value: formatTokens(Number(s.peakDailyTokens)) });
			}
			if (s.currentStreakDays) {
				stats.push({
					label: 'Streak',
					value: `${s.currentStreakDays}d (best ${s.longestStreakDays ?? s.currentStreakDays}d)`,
				});
			}
		}

		return {
			id: this.id,
			label: this.label,
			windows: windows.map((w) => ({ ...w, confidence: 'verified' as const })),
			stats,
			plan: snap.planType
				? snap.planType.charAt(0).toUpperCase() + snap.planType.slice(1)
				: null,
			quotaStatus: windows.length > 0 ? 'verified' : 'unknown',
			tokens: lifetimeTokens,
			fetchedAt: new Date(),
		};
	}
}
