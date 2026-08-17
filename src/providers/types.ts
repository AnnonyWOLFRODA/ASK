/**
 * Shared provider contract.
 *
 * Every backend (Claude Pro, OpenAI Codex, routatic-proxy) reports the same
 * shape so the status bar and the panel never special-case a provider.
 */

export type ProviderId = 'claude' | 'codex' | 'routatic';

/** `short` = rolling window of a day or less, `long` = weekly/monthly. */
export type WindowScope = 'short' | 'long';

export interface QuotaWindow {
	/** Stable key, unique within a provider (`5h`, `7d`, `weekly`, `opus`...). */
	key: string;
	label: string;
	scope: WindowScope;
	/** 0-100. */
	percent: number;
	/** Null when the backend does not tell us when it rolls over. */
	resetsAt: Date | null;
	/** Optional right-hand text, e.g. `$1.20 / $12`. */
	detail?: string;
	/** Extra windows are shown in the panel but never drive the status bar. */
	secondary?: boolean;
}

export interface StatRow {
	label: string;
	value: string;
}

export interface DetailSection {
	title: string;
	rows: StatRow[];
}

export interface ProviderSnapshot {
	id: ProviderId;
	label: string;
	windows: QuotaWindow[];
	stats: StatRow[];
	/** Optional grouped tables rendered under the stats in the panel. */
	sections?: DetailSection[];
	/** Subscription tier when the backend reports one. */
	plan?: string | null;
	requests?: number;
	tokens?: number;
	fetchedAt: Date;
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
	if (usable.length === 0) {
		return null;
	}
	const short = usable.filter((w) => w.scope === 'short').sort((a, b) => b.percent - a.percent)[0];
	const long = usable.filter((w) => w.scope === 'long').sort((a, b) => b.percent - a.percent)[0];

	if (preference === 'short') {
		return short ?? long ?? usable[0];
	}
	if (preference === 'long') {
		return long ?? short ?? usable[0];
	}
	return usable.reduce((best, w) => (w.percent > best.percent ? w : best), usable[0]);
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
