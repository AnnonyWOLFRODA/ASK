import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ProviderSnapshot, QuotaWindow, UsageProvider } from './types';

export interface AntigravityUsageBucket {
	id?: string;
	name?: string;
	description?: string;
	window?: string;
	remaining_fraction?: number;
	reset_time?: string;
}

export interface AntigravityUsageGroup {
	name?: string;
	description?: string;
	buckets?: AntigravityUsageBucket[];
}

export interface AntigravityUsageEnvelope {
	status?: string;
	response?: string;
	error?: string;
	command?: {
		name?: string;
		data?: {
			description?: string;
			groups?: AntigravityUsageGroup[];
		};
	};
}

/**
 * Resolves the official Google Antigravity CLI (`agy`) binary across Windows, macOS, Linux, and WSL.
 * Official default install locations per https://antigravity.google/docs/getting-started:
 * - Linux/macOS/WSL: `~/.local/bin/agy`
 * - Windows: `%LOCALAPPDATA%\agy\bin\agy.exe`
 * Never probes undocumented local sockets or extracts private credentials.
 */
export function resolveAntigravityBinary(configuredPath?: string): string | null {
	const candidates: string[] = [];
	if (configuredPath && configuredPath.trim()) {
		candidates.push(configuredPath.trim());
	}
	const envPath = process.env.PATH || '';
	const names = process.platform === 'win32' ? ['agy.exe', 'agy.cmd', 'agy'] : ['agy'];
	for (const dir of envPath.split(path.delimiter).filter(Boolean)) {
		for (const name of names) {
			candidates.push(path.join(dir, name));
		}
	}
	if (process.platform === 'win32') {
		const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
		candidates.push(path.join(localAppData, 'agy', 'bin', 'agy.exe'));
		candidates.push(path.join(os.homedir(), '.local', 'bin', 'agy.exe'));
	} else {
		candidates.push(path.join(os.homedir(), '.local', 'bin', 'agy'));
		candidates.push('/usr/local/bin/agy');
	}
	for (const candidate of candidates) {
		try {
			if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
				return candidate;
			}
		} catch {
			/* ignore */
		}
	}
	return null;
}

function execAgy(binary: string, args: string[], timeoutMs = 12000): Promise<{ ok: boolean; stdout: string; stderr: string }> {
	return new Promise((resolve) => {
		const isCmd = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(binary);
		execFile(
			binary,
			args,
			{ timeout: timeoutMs, windowsHide: true, shell: isCmd, maxBuffer: 2 * 1024 * 1024 },
			(err, stdout, stderr) => {
				resolve({
					ok: !err,
					stdout: String(stdout || ''),
					stderr: String(stderr || (err ? err.message : '')),
				});
			},
		);
	});
}

export const ANTIGRAVITY_MIN_QUOTA_VERSION = '1.5.22';

/** Extracts a numeric [major, minor, patch] tuple from `agy --version` output. */
export function parseAntigravitySemver(versionText: string | undefined): [number, number, number] | null {
	if (!versionText) {
		return null;
	}
	const m = versionText.match(/(\d+)\.(\d+)\.(\d+)/);
	if (!m) {
		return null;
	}
	return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** Returns true if the detected Antigravity CLI version supports official `agy usage --json` (>= 1.5.22). */
export function isAntigravityQuotaCapableVersion(versionText: string | undefined): boolean | null {
	const parsed = parseAntigravitySemver(versionText);
	if (!parsed) {
		return null;
	}
	const [maj, min, pat] = parsed;
	if (maj !== 1) {
		return maj > 1;
	}
	if (min !== 5) {
		return min > 5;
	}
	return pat >= 22;
}

/**
 * Pure parser for official `agy usage --json` output (Antigravity CLI v1.5.22+).
 * Converts official `remaining_fraction` (0..1) into verified utilization percentage (0..100).
 */
export function parseAntigravityUsageJson(rawStdout: string): {
	windows: QuotaWindow[];
	error?: string;
} {
	const jsonStart = rawStdout.indexOf('{');
	if (jsonStart < 0) {
		return { windows: [], error: 'No JSON envelope in `agy usage --json` output' };
	}
	let parsed: AntigravityUsageEnvelope;
	try {
		parsed = JSON.parse(rawStdout.slice(jsonStart)) as AntigravityUsageEnvelope;
	} catch (err) {
		return { windows: [], error: `Malformed JSON from agy usage: ${err instanceof Error ? err.message : String(err)}` };
	}
	if (parsed.status && parsed.status !== 'SUCCESS') {
		return { windows: [], error: parsed.error || `agy usage returned status ${parsed.status}` };
	}
	const groups = parsed.command?.data?.groups;
	if (!Array.isArray(groups) || groups.length === 0) {
		return { windows: [], error: 'agy usage returned no quota groups' };
	}

	const windows: QuotaWindow[] = [];
	groups.forEach((group, groupIdx) => {
		const isSecondaryGroup = groupIdx > 0;
		const groupLabel = (group.name || `Group ${groupIdx + 1}`).trim();
		for (const bucket of group.buckets ?? []) {
			if (typeof bucket.remaining_fraction !== 'number' || !Number.isFinite(bucket.remaining_fraction)) {
				continue;
			}
			const clampedRem = Math.min(1, Math.max(0, bucket.remaining_fraction));
			const usedPercent = Math.round((1 - clampedRem) * 1000) / 10;
			const winKind = (bucket.window || '').toLowerCase();
			const scope: QuotaWindow['scope'] = winKind === '5h' || winKind.includes('hour') ? 'short' : 'long';
			const key = bucket.id || `${groupLabel.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${scope}`;
			const label = isSecondaryGroup
				? `${groupLabel} (${scope === 'short' ? '5h' : 'Weekly'})`
				: scope === 'short'
					? '5-Hour Limit'
					: 'Weekly Limit';
			const resetsAt = bucket.reset_time ? new Date(bucket.reset_time) : null;
			windows.push({
				key,
				label,
				scope,
				percent: usedPercent,
				resetsAt: resetsAt && !Number.isNaN(resetsAt.getTime()) ? resetsAt : null,
				detail: `${Math.round(clampedRem * 100)}% remaining`,
				secondary: isSecondaryGroup,
				confidence: 'verified',
			});
		}
	});
	return { windows };
}

/**
 * Official Google Antigravity CLI (`agy`) quota provider.
 * Uses strictly the official `agy --version` and `agy usage --json` CLI commands.
 */
export class AntigravityProvider implements UsageProvider {
	readonly id = 'antigravity' as const;
	readonly label = 'Antigravity';

	constructor(private readonly getBinaryPath: () => string) {}

	async detect(): Promise<{ detected: boolean; reason?: string }> {
		const bin = resolveAntigravityBinary(this.getBinaryPath());
		if (!bin) {
			return { detected: false, reason: 'agy CLI not found on PATH, ~/.local/bin, or %LOCALAPPDATA%\\agy\\bin' };
		}
		const ver = await execAgy(bin, ['--version'], 5000);
		if (!ver.ok) {
			return { detected: false, reason: `agy binary at ${bin} failed --version probe` };
		}
		const versionLine = ver.stdout.trim().split(/\r?\n/)[0] || 'unknown';
		return { detected: true, reason: `agy ${versionLine} (${bin})` };
	}

	async fetch(): Promise<ProviderSnapshot> {
		const bin = resolveAntigravityBinary(this.getBinaryPath());
		if (!bin) {
			throw new Error('Antigravity CLI (agy) binary not found');
		}
		const verRes = await execAgy(bin, ['--version'], 5000);
		const version = verRes.ok ? verRes.stdout.trim().split(/\r?\n/)[0] : undefined;
		const versionCapable = isAntigravityQuotaCapableVersion(version);

		if (versionCapable === false) {
			return {
				id: this.id,
				label: this.label,
				plan: version ? `agy ${version}` : 'Antigravity CLI',
				quotaStatus: 'unknown',
				source: 'agy --version',
				availability: 'incompatible_version',
				availabilityDetail: `Installed Antigravity CLI (${version}) is older than ${ANTIGRAVITY_MIN_QUOTA_VERSION} and does not expose \`agy usage --json\`. Upgrade agy to >= ${ANTIGRAVITY_MIN_QUOTA_VERSION} for quota telemetry.`,
				windows: [
					{
						key: 'antigravity-unknown',
						label: `Quota unavailable (agy < ${ANTIGRAVITY_MIN_QUOTA_VERSION})`,
						scope: 'short',
						percent: 0,
						resetsAt: null,
						detail: `Unknown — incompatible agy ${version || ''} (requires >= ${ANTIGRAVITY_MIN_QUOTA_VERSION})`,
						confidence: 'unknown',
					},
				],
				stats: [
					{ label: 'CLI Version', value: version || 'unknown' },
					{ label: 'Quota Telemetry', value: `Incompatible (< ${ANTIGRAVITY_MIN_QUOTA_VERSION})` },
				],
				fetchedAt: new Date(),
			};
		}

		const usageRes = await execAgy(bin, ['usage', '--json'], 12000);
		if (!usageRes.ok) {
			const combined = `${usageRes.stderr}\n${usageRes.stdout}`.trim();
			if (/authentication required|not logged in|login/i.test(combined)) {
				return {
					id: this.id,
					label: this.label,
					plan: version ? `agy ${version}` : 'Antigravity CLI',
					quotaStatus: 'unknown',
					source: 'agy usage --json',
					availability: 'unauthenticated',
					availabilityDetail: 'Antigravity CLI requires authentication (`agy login`).',
					windows: [
						{
							key: 'antigravity-unauth',
							label: 'Quota (login required)',
							scope: 'short',
							percent: 0,
							resetsAt: null,
							detail: 'Unknown — run `agy login`',
							confidence: 'unknown',
						},
					],
					stats: [{ label: 'Status', value: 'Unauthenticated' }],
					fetchedAt: new Date(),
				};
			}
			// Older or incompatible agy build lacking `agy usage --json`: report honest unknown quota
			return {
				id: this.id,
				label: this.label,
				plan: version ? `agy ${version}` : 'Antigravity CLI',
				quotaStatus: 'unknown',
				source: 'agy usage --json',
				availability: 'incompatible_version',
				availabilityDetail: `\`agy usage --json\` failed on ${version || 'installed agy'}. Upgrade to >= ${ANTIGRAVITY_MIN_QUOTA_VERSION}.`,
				windows: [
					{
						key: 'antigravity-unknown',
						label: `Quota (upgrade agy >= ${ANTIGRAVITY_MIN_QUOTA_VERSION})`,
						scope: 'short',
						percent: 0,
						resetsAt: null,
						detail: 'Unknown (`agy usage --json` unavailable)',
						confidence: 'unknown',
					},
				],
				stats: [],
				fetchedAt: new Date(),
			};
		}

		const parsed = parseAntigravityUsageJson(usageRes.stdout);
		if (parsed.windows.length === 0) {
			throw new Error(parsed.error || 'Unable to parse Antigravity quota from `agy usage --json`');
		}

		return {
			id: this.id,
			label: this.label,
			plan: version ? `agy ${version}` : 'Antigravity CLI',
			quotaStatus: 'verified',
			source: 'agy usage --json',
			availability: 'available',
			windows: parsed.windows,
			stats: version ? [{ label: 'CLI Version', value: version }] : [],
			fetchedAt: new Date(),
		};
	}
}
