import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as https from 'https';
import { redactSecrets } from '../core/config';
import type { DetectionResult, ProviderSnapshot, QuotaWindow, StatRow, UsageProvider } from './types';

const USER_API_URL = 'https://api.github.com/copilot_internal/user';
const TOKEN_API_URL = 'https://api.github.com/copilot_internal/v2/token';

const COPILOT_HEADERS: Record<string, string> = {
	'Editor-Version': 'vscode/1.104.0',
	'Editor-Plugin-Version': 'copilot-chat/0.26.7',
	'User-Agent': 'GitHubCopilotChat/0.26.7',
	Accept: 'application/json',
	'X-Github-Api-Version': '2022-11-28',
};

export interface CopilotQuotaSnapshot {
	entitlement?: number;
	remaining?: number;
	percent_remaining?: number;
	unlimited?: boolean;
	overage_permitted?: boolean;
}

export interface CopilotUserResponse {
	copilot_plan?: string;
	quota_reset_date_utc?: string;
	quota_snapshots?: {
		premium_interactions?: CopilotQuotaSnapshot;
		chat?: CopilotQuotaSnapshot;
		completions?: CopilotQuotaSnapshot;
		[key: string]: CopilotQuotaSnapshot | undefined;
	};
	[key: string]: unknown;
}

export interface CopilotTokenExchangeResponse {
	token?: string;
	expires_at?: number;
	sku?: string;
	chat_enabled?: boolean;
	[key: string]: unknown;
}

function httpsGet(url: string, headers: Record<string, string>): Promise<string> {
	return new Promise((resolve, reject) => {
		const parsed = new URL(url);
		const req = https.get(
			{
				protocol: parsed.protocol,
				hostname: parsed.hostname,
				path: parsed.pathname + parsed.search,
				headers,
			},
			(res) => {
				let body = '';
				res.on('data', (chunk) => (body += chunk.toString()));
				res.on('end', () => {
					if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
						resolve(body);
					} else {
						reject(new Error(`HTTP ${res.statusCode}: ${body}`));
					}
				});
			},
		);
		req.on('error', reject);
		req.setTimeout(9000, () => req.destroy(new Error('Request timed out')));
	});
}

export function readTokenFromHostsJson(): string | null {
	const candidates = [
		process.env.APPDATA ? path.join(process.env.APPDATA, 'github-copilot', 'hosts.json') : null,
		path.join(os.homedir(), '.config', 'github-copilot', 'hosts.json'),
		path.join(os.homedir(), 'Library', 'Application Support', 'github-copilot', 'hosts.json'),
	].filter((p): p is string => Boolean(p));

	for (const candidate of candidates) {
		try {
			if (fs.existsSync(candidate)) {
				const content = JSON.parse(fs.readFileSync(candidate, 'utf-8'));
				for (const host of Object.keys(content)) {
					const token = content[host]?.oauth_token;
					if (typeof token === 'string' && token.trim()) {
						return token.trim();
					}
				}
			}
		} catch {
			/* next */
		}
	}
	return null;
}

export function readTokenFromHostsYml(): string | null {
	const candidates = [
		process.env.APPDATA ? path.join(process.env.APPDATA, 'GitHub CLI', 'hosts.yml') : null,
		path.join(os.homedir(), '.config', 'gh', 'hosts.yml'),
	].filter((p): p is string => Boolean(p));

	for (const candidate of candidates) {
		try {
			if (fs.existsSync(candidate)) {
				const content = fs.readFileSync(candidate, 'utf-8');
				const match = content.match(/oauth_token:\s*["']?([^\s"']+)["']?/);
				if (match && match[1]) {
					return match[1].trim();
				}
			}
		} catch {
			/* next */
		}
	}
	return null;
}

export function readTokenFromEnv(): string | null {
	const val =
		process.env.COPILOT_GITHUB_TOKEN ||
		process.env.COPILOT_TOKEN ||
		process.env.GH_TOKEN ||
		process.env.GITHUB_TOKEN;
	return val && val.trim() ? val.trim() : null;
}

export function explainCopilotError(err: unknown): string {
	const msg = redactSecrets(err instanceof Error ? err.message : String(err));
	if (msg.includes('HTTP 401')) {
		return 'HTTP 401 — Unauthorized: GitHub authentication failed or token expired. Fix: Sign in to GitHub in VS Code, run "gh auth login", or check your configured token in settings.';
	}
	if (msg.includes('HTTP 403')) {
		return 'HTTP 403 — Forbidden: This GitHub account does not have an active GitHub Copilot subscription. Fix: Verify your subscription at github.com/settings/copilot.';
	}
	if (msg.includes('HTTP 404')) {
		return 'HTTP 404 — Endpoint not found. Copilot internal quota APIs may be disabled or routed via an enterprise tenant.';
	}
	if (msg.includes('HTTP 429')) {
		return 'HTTP 429 — Rate limited by the GitHub API. The extension retries automatically with backoff.';
	}
	if (msg.includes('timed out') || msg.includes('ECONNREFUSED') || msg.includes('ENOTFOUND')) {
		return `Network error: ${msg}. Fix: Check your connection and run "Usage: Refresh".`;
	}
	return msg;
}

export function parseCopilotUser(raw: CopilotUserResponse): ProviderSnapshot {
	const planRaw = raw.copilot_plan;
	const plan = planRaw
		? planRaw.charAt(0).toUpperCase() + planRaw.slice(1).replace(/_/g, ' ')
		: 'Copilot';

	const resetsAt = raw.quota_reset_date_utc ? new Date(raw.quota_reset_date_utc) : null;
	const snapshots = raw.quota_snapshots ?? {};
	const windows: QuotaWindow[] = [];
	const stats: StatRow[] = [{ label: 'Plan', value: plan }];

	// 1. Premium interactions (advanced models like Claude 3.5/3.7, GPT-4o, o1, etc.)
	const premium = snapshots.premium_interactions;
	if (premium) {
		if (premium.unlimited) {
			windows.push({
				key: 'premium-unlimited',
				label: 'Premium Requests',
				scope: 'long',
				percent: 0,
				resetsAt,
				detail: 'unlimited',
			});
			stats.push({ label: 'Premium requests', value: 'unlimited' });
		} else if (typeof premium.entitlement === 'number' && premium.entitlement > 0) {
			const remaining = typeof premium.remaining === 'number' ? premium.remaining : premium.entitlement;
			const used = Math.max(0, premium.entitlement - remaining);
			const percent =
				typeof premium.percent_remaining === 'number'
					? Math.max(0, Math.min(100, Math.round(100 - premium.percent_remaining)))
					: Math.max(0, Math.min(100, Math.round((used / premium.entitlement) * 100)));

			windows.push({
				key: 'premium-monthly',
				label: 'Premium Requests',
				scope: 'long',
				percent,
				resetsAt,
				detail: `${used} / ${premium.entitlement} req`,
			});
			stats.push({
				label: 'Premium remaining',
				value: `${remaining} of ${premium.entitlement} req`,
			});
		}
	}

	// 2. Chat interactions
	const chat = snapshots.chat;
	if (chat) {
		if (chat.unlimited) {
			stats.push({ label: 'Chat', value: 'unlimited' });
		} else if (typeof chat.entitlement === 'number' && chat.entitlement > 0) {
			const remaining = typeof chat.remaining === 'number' ? chat.remaining : chat.entitlement;
			const used = Math.max(0, chat.entitlement - remaining);
			const percent =
				typeof chat.percent_remaining === 'number'
					? Math.max(0, Math.min(100, Math.round(100 - chat.percent_remaining)))
					: Math.max(0, Math.min(100, Math.round((used / chat.entitlement) * 100)));

			windows.push({
				key: 'chat-monthly',
				label: 'Chat Quota',
				scope: 'long',
				percent,
				resetsAt,
				detail: `${used} / ${chat.entitlement} chat`,
				secondary: windows.length > 0, // secondary if premium requests is present
			});
			stats.push({ label: 'Chat remaining', value: `${remaining} of ${chat.entitlement}` });
		}
	}

	// 3. Completions
	const completions = snapshots.completions;
	if (completions) {
		stats.push({
			label: 'Completions',
			value: completions.unlimited ? 'unlimited' : `${completions.percent_remaining ?? 100}% remaining`,
		});
	}

	if (resetsAt && !Number.isNaN(resetsAt.getTime())) {
		stats.push({ label: 'Cycle resets', value: resetsAt.toLocaleDateString() });
	}

	// If no specific windows were extracted (e.g. enterprise unlimited or unexposed quota), mark explicitly unknown
	let quotaStatus: 'verified' | 'unknown' = 'verified';
	if (windows.length === 0) {
		quotaStatus = 'unknown';
		windows.push({
			key: 'copilot-active',
			label: 'Copilot Quota',
			scope: 'long',
			percent: 0,
			resetsAt,
			detail: 'quota unknown (active)',
			confidence: 'unknown',
		});
	} else {
		for (const w of windows) {
			w.confidence = 'verified';
		}
	}

	return {
		id: 'copilot',
		label: 'GitHub Copilot',
		windows,
		stats,
		plan,
		quotaStatus,
		fetchedAt: new Date(),
	};
}

export function parseCopilotTokenExchange(raw: CopilotTokenExchangeResponse): ProviderSnapshot {
	const plan = raw.sku
		? raw.sku.replace(/^copilot_for_/, '').replace(/_/g, ' ').toUpperCase()
		: 'Copilot';
	const resetsAt = raw.expires_at ? new Date(raw.expires_at * 1000) : null;

	const windows: QuotaWindow[] = [
		{
			key: 'copilot-session',
			label: 'Copilot Active',
			scope: 'long',
			percent: 0,
			resetsAt,
			detail: 'quota unknown (session only)',
			confidence: 'unknown',
		},
	];

	const stats: StatRow[] = [
		{ label: 'Plan', value: plan },
		{ label: 'Quota telemetry', value: 'Unknown (token exchange fallback)' },
	];
	if (raw.chat_enabled !== undefined) {
		stats.push({ label: 'Chat enabled', value: raw.chat_enabled ? 'yes' : 'no' });
	}

	return {
		id: 'copilot',
		label: 'GitHub Copilot',
		windows,
		stats,
		plan,
		quotaStatus: 'unknown',
		fetchedAt: new Date(),
	};
}

export class CopilotProvider implements UsageProvider {
	readonly id = 'copilot' as const;
	readonly label = 'GitHub Copilot';

	constructor(
		private readonly getTokenOverride: () => string | undefined,
		private readonly getSessionToken?: () => Promise<string | null> | string | null,
	) {}

	async resolveToken(): Promise<string | null> {
		const override = this.getTokenOverride();
		if (override && override.trim()) {
			return override.trim();
		}
		if (this.getSessionToken) {
			try {
				const sessionToken = await this.getSessionToken();
				if (sessionToken && sessionToken.trim()) {
					return sessionToken.trim();
				}
			} catch {
				/* fall through */
			}
		}
		const envToken = readTokenFromEnv();
		if (envToken) {
			return envToken;
		}
		const hostsJsonToken = readTokenFromHostsJson();
		if (hostsJsonToken) {
			return hostsJsonToken;
		}
		return readTokenFromHostsYml();
	}

	async detect(): Promise<DetectionResult> {
		const token = await this.resolveToken();
		if (token) {
			return { detected: true };
		}

		// Check if GitHub Copilot artifacts exist even if not authenticated
		const copilotDir = path.join(os.homedir(), '.copilot');
		if (fs.existsSync(copilotDir)) {
			return {
				detected: false,
				reason:
					'Copilot runtime found at ~/.copilot, but no GitHub auth token found. Sign in to GitHub in VS Code or run gh auth login.',
			};
		}

		return {
			detected: false,
			reason:
				'No GitHub Copilot authentication found (looked for VS Code GitHub session, ~/.config/github-copilot/hosts.json, gh hosts.yml, GITHUB_TOKEN)',
		};
	}

	async fetch(): Promise<ProviderSnapshot> {
		const token = await this.resolveToken();
		if (!token) {
			throw new Error(
				'No GitHub token found. Sign in to GitHub in VS Code, run "gh auth login", or configure copilotToken in settings.',
			);
		}

		const headers = {
			...COPILOT_HEADERS,
			Authorization: `Bearer ${token}`,
		};

		// 1. Try /copilot_internal/user (primary endpoint for quota snapshots & plan)
		try {
			const body = await httpsGet(USER_API_URL, headers);
			const raw = JSON.parse(body) as CopilotUserResponse;
			return parseCopilotUser(raw);
		} catch (userErr) {
			// If 401/403 with Bearer, also try "token <token>" prefix
			const isAuthErr = userErr instanceof Error && userErr.message.includes('HTTP 401');
			if (isAuthErr) {
				try {
					const altHeaders = { ...COPILOT_HEADERS, Authorization: `token ${token}` };
					const body = await httpsGet(USER_API_URL, altHeaders);
					const raw = JSON.parse(body) as CopilotUserResponse;
					return parseCopilotUser(raw);
				} catch {
					/* fall through to token exchange or error explanation */
				}
			}

			// 2. Try token exchange endpoint (/copilot_internal/v2/token) as fallback
			try {
				const body = await httpsGet(TOKEN_API_URL, headers);
				const raw = JSON.parse(body) as CopilotTokenExchangeResponse;
				return parseCopilotTokenExchange(raw);
			} catch {
				/* fall back to original error */
			}

			throw new Error(explainCopilotError(userErr));
		}
	}
}
