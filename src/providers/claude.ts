import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as https from 'https';
import { execSync } from 'child_process';
import {
	ProviderRateLimitError,
	type DetectionResult,
	type ProviderSnapshot,
	type QuotaWindow,
	type UsageProvider,
} from './types';

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const BETA_HEADER = 'oauth-2025-04-20';

interface RawBucket {
	utilization: number;
	resets_at: string;
}

function getClaudeConfigDir(): string {
	return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}

function credentialsPath(): string {
	return path.join(getClaudeConfigDir(), '.credentials.json');
}

function readTokenFromKeychain(): string | null {
	if (process.platform !== 'darwin') {
		return null;
	}
	try {
		const json = execSync("security find-generic-password -s 'Claude Code-credentials' -w", {
			timeout: 3000,
			stdio: ['ignore', 'pipe', 'ignore'],
		})
			.toString()
			.trim();
		const parsed = JSON.parse(json);
		return parsed?.accessToken ?? parsed?.claudeAiOauth?.accessToken ?? null;
	} catch {
		return null;
	}
}

interface ClaudeAuth {
	token: string;
	subscriptionType?: string | null;
	rateLimitTier?: string | null;
}

function readClaudeAuth(): ClaudeAuth | null {
	try {
		const creds = JSON.parse(fs.readFileSync(credentialsPath(), 'utf-8'));
		const token = creds.claudeAiOauth?.accessToken ?? null;
		if (token) {
			return {
				token,
				subscriptionType: creds.claudeAiOauth?.subscriptionType ?? null,
				rateLimitTier: creds.claudeAiOauth?.rateLimitTier ?? null,
			};
		}
	} catch {
		/* fall through to the keychain */
	}
	const keychainToken = readTokenFromKeychain();
	return keychainToken ? { token: keychainToken } : null;
}

function readAccessToken(): string | null {
	return readClaudeAuth()?.token ?? null;
}

/**
 * Parses an HTTP `Retry-After` header (delta-seconds or HTTP-date) into milliseconds.
 * Clamps valid results to `[1s, 60m]` to avoid hot loops or absurd dates.
 */
export function parseRetryAfterMs(
	headerValue: string | string[] | undefined,
	now = Date.now(),
): number | null {
	const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
	if (!raw || typeof raw !== 'string') {
		return null;
	}
	const trimmed = raw.trim();
	if (!trimmed) {
		return null;
	}
	if (/^\d+$/.test(trimmed)) {
		const seconds = Number(trimmed);
		if (!Number.isFinite(seconds) || seconds < 0) {
			return null;
		}
		return Math.min(60 * 60_000, Math.max(1000, seconds * 1000));
	}
	const parsedDateMs = Date.parse(trimmed);
	if (Number.isFinite(parsedDateMs)) {
		const delta = parsedDateMs - now;
		return Math.min(60 * 60_000, Math.max(1000, delta));
	}
	return null;
}

function httpsGet(url: string, headers: Record<string, string>): Promise<string> {
	return new Promise((resolve, reject) => {
		const req = https.get(url, { headers }, (res) => {
			let body = '';
			res.on('data', (chunk) => (body += chunk.toString()));
			res.on('end', () => {
				if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
					resolve(body);
				} else if (res.statusCode === 429) {
					const retryAfterMs = parseRetryAfterMs(res.headers['retry-after']);
					reject(
						new ProviderRateLimitError(
							explainClaudeError(`HTTP 429: ${body}`),
							retryAfterMs,
							'claude',
						),
					);
				} else {
					reject(new Error(`HTTP ${res.statusCode}: ${body}`));
				}
			});
		});
		req.on('error', reject);
		req.setTimeout(8000, () => req.destroy(new Error('Request timed out')));
	});
}

export function toClaudeWindow(
	raw: RawBucket | undefined,
	key: string,
	label: string,
	scope: 'short' | 'long',
	secondary = false,
): QuotaWindow | null {
	if (!raw) {
		return null;
	}
	return {
		key,
		label,
		scope,
		percent: raw.utilization,
		resetsAt: raw.resets_at ? new Date(raw.resets_at) : null,
		secondary,
	};
}

export class ClaudeProvider implements UsageProvider {
	readonly id = 'claude' as const;
	readonly label = 'Claude';

	async detect(): Promise<DetectionResult> {
		if (fs.existsSync(credentialsPath())) {
			return { detected: true };
		}
		if (process.platform === 'darwin' && readTokenFromKeychain()) {
			return { detected: true };
		}
		return { detected: false, reason: `No credentials at ${credentialsPath()}` };
	}

	async fetch(): Promise<ProviderSnapshot> {
		const auth = readClaudeAuth();
		const token = auth?.token;
		if (!token) {
			const macNote =
				process.platform === 'darwin' ? ' and macOS Keychain (Claude Code-credentials)' : '';
			throw new Error(
				`No OAuth token found. Looked in: ${credentialsPath()}${macNote}. Make sure you are logged in to Claude Code.`,
			);
		}

		let body: string;
		try {
			body = await httpsGet(USAGE_URL, {
				Authorization: `Bearer ${token}`,
				'Content-Type': 'application/json',
				'anthropic-beta': BETA_HEADER,
			});
		} catch (err) {
			if (err instanceof ProviderRateLimitError) {
				throw err;
			}
			throw new Error(explainClaudeError(err));
		}

		const raw = JSON.parse(body);
		if (raw.type === 'error') {
			throw new Error(`API error: ${raw.error?.message ?? JSON.stringify(raw.error)}`);
		}

		const windows = [
			toClaudeWindow(raw.five_hour, '5h', '5-Hour', 'short'),
			toClaudeWindow(raw.seven_day, '7d', '7-Day', 'long'),
			toClaudeWindow(raw.seven_day_sonnet, '7d-sonnet', '7-Day Sonnet', 'long', true),
			toClaudeWindow(raw.seven_day_opus, '7d-opus', '7-Day Opus', 'long', true),
			toClaudeWindow(raw.seven_day_oauth_apps, '7d-apps', '7-Day OAuth Apps', 'long', true),
		].filter((w): w is QuotaWindow => w !== null);

		const stats = [];
		if (auth.rateLimitTier) {
			stats.push({ label: 'Tier', value: String(auth.rateLimitTier) });
		}
		const extra = raw.extra_usage;
		if (extra?.is_enabled) {
			const sym = extra.currency === 'EUR' ? '€' : extra.currency === 'GBP' ? '£' : '$';
			const used = extra.used_credits !== null ? `${sym}${(extra.used_credits / 100).toFixed(2)}` : 'N/A';
			const limit =
				extra.monthly_limit !== null ? ` / ${sym}${(extra.monthly_limit / 100).toFixed(2)}` : '';
			stats.push({ label: 'Extra usage', value: `${used}${limit}` });
		}

		const sections = [];
		if (Array.isArray(raw.seven_day_breakdown?.rows)) {
			const breakdownRows = (raw.seven_day_breakdown.rows as Array<{ display_name?: string; key?: string; percent?: number }>)
				.filter((r) => typeof r.percent === 'number' && r.percent > 0)
				.map((r) => ({
					label: r.display_name || r.key || 'Usage',
					value: `${r.percent}%`,
				}));
			if (breakdownRows.length > 0) {
				sections.push({ title: '7-Day breakdown', rows: breakdownRows });
			}
		}

		const plan = auth.subscriptionType
			? auth.subscriptionType.charAt(0).toUpperCase() + auth.subscriptionType.slice(1)
			: null;

		return {
			id: this.id,
			label: this.label,
			windows: windows.map((w) => ({ ...w, confidence: 'verified' as const })),
			stats,
			sections: sections.length > 0 ? sections : undefined,
			plan,
			quotaStatus: 'verified',
			source: 'Claude OAuth Usage API',
			availability: 'available',
			fetchedAt: new Date(),
		};
	}
}

export function explainClaudeError(err: unknown): string {
	const msg = err instanceof Error ? err.message : String(err);
	if (msg.includes('HTTP 401')) {
		return 'HTTP 401 — Unauthorized: your session token has expired or is invalid. Fix: start a new Claude Code session, then run "Usage: Refresh". If that fails, log out and back in to Claude Code.';
	}
	if (msg.includes('HTTP 403')) {
		return 'HTTP 403 — Forbidden: this account may not have access to the usage API. Fix: log in to Claude Code with a valid Pro/Max subscription.';
	}
	if (msg.includes('HTTP 429')) {
		return 'HTTP 429 — Rate limited by the Anthropic API. The extension retries automatically with backoff.';
	}
	if (msg.includes('timed out') || msg.includes('ECONNREFUSED') || msg.includes('ENOTFOUND')) {
		return `Network error: ${msg}. Fix: check your connection and run "Usage: Refresh".`;
	}
	return msg;
}
