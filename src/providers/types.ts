/**
 * Shared provider contract.
 *
 * Every backend (Claude Pro, OpenAI Codex, routatic-proxy) reports the same
 * shape so the status bar and the panel never special-case a provider.
 */

export type ProviderId = 'claude' | 'codex' | 'antigravity' | 'routatic' | 'copilot' | 'direct';

/** `short` = rolling window of a day or less, `long` = weekly/monthly. */
export type WindowScope = 'short' | 'long';

/**
 * Honesty tier for quota figures:
 * - `verified`: directly returned by an authoritative provider/CLI endpoint
 * - `estimated`: locally computed from logged usage against a user-defined budget
 * - `unknown`: provider is detected/active but does not expose a measurable quota
 */
export type QuotaConfidence = 'verified' | 'estimated' | 'unknown';

export interface QuotaWindow {
	/** Stable key, unique within a provider (`5h`, `7d`, `weekly`, `opus`...). */
	key: string;
	label: string;
	scope: WindowScope;
	/** 0-100 (meaningless when `confidence === 'unknown'`). */
	percent: number;
	/** Null when the backend does not tell us when it rolls over. */
	resetsAt: Date | null;
	/** Optional right-hand text, e.g. `$1.20 / $12`. */
	detail?: string;
	/** Extra windows are shown in the panel but never drive the status bar. */
	secondary?: boolean;
	/** Provenance/certainty of this quota figure (defaults to `verified`). */
	confidence?: QuotaConfidence;
	/** Estimated consumption rate in percentage points per hour. */
	burnRatePerHour?: number | null;
	/** Predicted timestamp when utilization hits 100% at the current burn rate. */
	estimatedExhaustionAt?: Date | null;
	/** True when the predicted exhaustion occurs before `resetsAt`. */
	willExhaustBeforeReset?: boolean;
}

export interface StatRow {
	label: string;
	value: string;
}

export interface DetailSection {
	title: string;
	rows: StatRow[];
}

export type ProviderAvailability =
	| 'available'
	| 'unavailable'
	| 'incompatible_version'
	| 'unauthenticated';

export interface ProviderSnapshot {
	id: ProviderId;
	label: string;
	windows: QuotaWindow[];
	stats: StatRow[];
	/** Optional grouped tables rendered under the stats in the panel. */
	sections?: DetailSection[];
	/** Subscription tier when the backend reports one. */
	plan?: string | null;
	/** Overall certainty of the quota telemetry in this snapshot. */
	quotaStatus?: QuotaConfidence;
	/** Authoritative source of the telemetry (e.g. 'Claude OAuth API', 'Codex CLI', 'agy usage --json'). */
	source?: string;
	/** Availability status distinguishing working providers from old/incompatible or unauthenticated CLIs. */
	availability?: ProviderAvailability;
	/** Human-readable availability explanation when degraded or incompatible. */
	availabilityDetail?: string;
	/** Age in milliseconds when rendered by the control plane. */
	freshnessMs?: number;
	/** True when the telemetry API returned HTTP 429 and ASK is serving the last known snapshot during backoff (NOT execution quota exhaustion). */
	telemetryRateLimited?: boolean;
	/** Epoch ms when the next live telemetry poll is permitted after an HTTP 429 backoff. */
	rateLimitedUntil?: number | null;
	requests?: number;
	tokens?: number;
	fetchedAt: Date;
}

/**
 * Signals that an upstream usage/telemetry endpoint returned HTTP 429.
 * Telemetry rate limiting MUST trigger exponential/Retry-After backoff while keeping
 * the last known measurement and MUST NEVER be treated as execution quota exhaustion.
 */
export class ProviderRateLimitError extends Error {
	readonly statusCode = 429;
	readonly telemetryOnly = true;

	constructor(
		message: string,
		readonly retryAfterMs: number | null = null,
		readonly providerId?: ProviderId,
	) {
		super(message);
		this.name = 'ProviderRateLimitError';
	}
}

export interface DetectionResult {
	/** True when this machine has the provider installed and logged in. */
	detected: boolean;
	/** Human-readable reason shown in the panel when `detected` is false. */
	reason?: string;
}

export interface UsageProvider {
	readonly id: ProviderId;
	readonly label: string;
	/** Cheap, filesystem-only. Must never throw. */
	detect(): Promise<DetectionResult>;
	/** Throws on failure; the caller keeps the last good snapshot. */
	fetch(): Promise<ProviderSnapshot>;
}

/** Picks the window a UI element should read, honouring the user's preference. */
export function selectWindow(
	windows: QuotaWindow[],
	preference: 'short' | 'long' | 'max',
): QuotaWindow | null {
	const usable = windows.filter((w) => !w.secondary);
	const pool = usable.length > 0 ? usable : windows;
	if (pool.length === 0) {
		return null;
	}
	const short = pool.filter((w) => w.scope === 'short').sort((a, b) => b.percent - a.percent)[0];
	const long = pool.filter((w) => w.scope === 'long').sort((a, b) => b.percent - a.percent)[0];

	if (preference === 'short') {
		return short ?? long ?? pool[0];
	}
	if (preference === 'long') {
		return long ?? short ?? pool[0];
	}
	return pool.reduce((best, w) => (w.percent > best.percent ? w : best), pool[0]);
}

export function labelForWindowMinutes(mins: number | null): { label: string; scope: WindowScope } {
	if (mins === null || !Number.isFinite(mins) || mins <= 0) {
		return { label: 'Usage', scope: 'short' };
	}
	if (mins <= 60) {
		return { label: `${mins}-Minute`, scope: 'short' };
	}
	if (mins < 1440) {
		return { label: `${Math.round(mins / 60)}-Hour`, scope: 'short' };
	}
	if (mins === 1440) {
		return { label: 'Daily', scope: 'short' };
	}
	if (mins <= 10080) {
		return { label: mins === 10080 ? 'Weekly' : `${Math.round(mins / 1440)}-Day`, scope: 'long' };
	}
	if (mins <= 44640) {
		return { label: 'Monthly', scope: 'long' };
	}
	return { label: `${Math.round(mins / 1440)}-Day`, scope: 'long' };
}
