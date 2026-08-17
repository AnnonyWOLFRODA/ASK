import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as https from 'https';
import { execSync } from 'child_process';
import type { DetectionResult, ProviderSnapshot, QuotaWindow, UsageProvider } from './types';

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

function readAccessToken(): string | null {
	try {
		const creds = JSON.parse(fs.readFileSync(credentialsPath(), 'utf-8'));
		const token = creds.claudeAiOauth?.accessToken ?? null;
		if (token) {
			return token;
		}
	} catch {
		/* fall through to the keychain */
	}
	return readTokenFromKeychain();
}

function httpsGet(url: string, headers: Record<string, string>): Promise<string> {
	return new Promise((resolve, reject) => {
		const req = https.get(url, { headers }, (res) => {
			let body = '';
			res.on('data', (chunk) => (body += chunk.toString()));
			res.on('end', () => {
				if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
					resolve(body);
				} else {
					reject(new Error(`HTTP ${res.statusCode}: ${body}`));
				}
			});
		});
		req.on('error', reject);
		req.setTimeout(8000, () => req.destroy(new Error('Request timed out')));
	});
}

function toWindow(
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
		const token = readAccessToken();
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
			throw new Error(explainClaudeError(err));
		}

		const raw = JSON.parse(body);
		if (raw.type === 'error') {
			throw new Error(`API error: ${raw.error?.message ?? JSON.stringify(raw.error)}`);
		}

		const windows = [
			toWindow(raw.five_hour, '5h', '5-Hour', 'short'),
			toWindow(raw.seven_day, '7d', '7-Day', 'long'),
			toWindow(raw.seven_day_sonnet, '7d-sonnet', '7-Day Sonnet', 'long', true),
			toWindow(raw.seven_day_opus, '7d-opus', '7-Day Opus', 'long', true),
			toWindow(raw.seven_day_oauth_apps, '7d-apps', '7-Day OAuth Apps', 'long', true),
		].filter((w): w is QuotaWindow => w !== null);

		const stats = [];
		const extra = raw.extra_usage;
		if (extra?.is_enabled) {
			const used = extra.used_credits !== null ? `$${(extra.used_credits / 100).toFixed(2)}` : 'N/A';
			const limit =
				extra.monthly_limit !== null ? ` / $${(extra.monthly_limit / 100).toFixed(2)}` : '';
			stats.push({ label: 'Extra usage', value: `${used}${limit}` });
		}

		return {
			id: this.id,
			label: this.label,
			windows,
			stats,
			fetchedAt: new Date(),
		};
	}
}

function explainClaudeError(err: unknown): string {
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
