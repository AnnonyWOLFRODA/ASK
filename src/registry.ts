import { loadCoreConfig, windowPreference, type AggregateMode, type ColorSource, type CoreConfig } from './core/config';
import type { QuotaPredictor } from './core/predictor';
import type { StateStore } from './core/stateStore';
import { AntigravityProvider } from './providers/antigravity';
import { ClaudeProvider } from './providers/claude';
import { CodexProvider } from './providers/codex';
import { CopilotProvider } from './providers/copilot';
import { DirectApisProvider } from './providers/directApis';
import { RoutaticProvider } from './providers/routatic';
import {
	ProviderRateLimitError,
	selectWindow,
	type ProviderId,
	type ProviderSnapshot,
	type UsageProvider,
} from './providers/types';

export interface ProviderState {
	id: ProviderId;
	label: string;
	/** Present on this machine (binary/credentials/database found). */
	detected: boolean;
	detectionReason?: string;
	/** User toggle. */
	enabled: boolean;
	/** detected && enabled — the only providers that count towards the total. */
	active: boolean;
	snapshot: ProviderSnapshot | null;
	error: string | null;
}

export interface AggregateResult {
	mode: AggregateMode;
	/** Null when nothing is connected or no compatible measurable windows exist. */
	percent: number | null;
	/** Explains the window scope basis used for aggregation (avoids misleading cross-window averages). */
	basis?: string;
	/** Providers excluded from an average because their window scope or confidence was incompatible. */
	incompatibleSkipped?: string[];
	contributors: Array<{
		id: ProviderId;
		label: string;
		percent: number;
		windowLabel: string;
		scope?: 'short' | 'long';
		confidence?: 'verified' | 'estimated' | 'unknown';
		source?: string;
	}>;
}

export interface CombinedState {
	providers: ProviderState[];
	aggregate: AggregateResult;
	cumulativeTokens: number;
	cumulativeRequests: number;
	modelMappings: Array<{ claudeModel: string; openCodeModel: string; family: string }>;
	fetchedAt: Date | null;
}

const DETECT_TTL_MS = 30000;
const POLL_GUARD_META_KEY = 'provider_poll_guard';
const MIN_REMOTE_POLL_INTERVAL_MS: Partial<Record<ProviderId, number>> = {
	claude: 120_000,
	copilot: 120_000,
	direct: 60_000,
};
const RATE_LIMIT_BASE_BACKOFF_MS = 120_000;
const RATE_LIMIT_MAX_BACKOFF_MS = 30 * 60_000;
const ERROR_LOG_DEDUP_MS = 10 * 60_000;

export interface ProviderPollGuardEntry {
	lastSuccessAt: number;
	nextAllowedFetchAt: number;
	consecutiveRateLimits: number;
	lastError: string | null;
	lastLoggedError: string | null;
	lastLoggedAt: number;
}

export interface ProviderRegistryOptions {
	getConfig?: () => CoreConfig;
	copilotTokenResolver?: () => Promise<string | null> | string | null;
	predictor?: QuotaPredictor;
	store?: StateStore;
	/** Optional override provider list for deterministic unit tests. */
	providers?: UsageProvider[];
	/** Optional clock override for deterministic unit tests. */
	now?: () => number;
	/** Optional error logger override (defaults to deduplicated `console.error`). */
	logError?: (message: string) => void;
}

export class ProviderRegistry {
	private readonly providers: UsageProvider[];
	readonly routatic: RoutaticProvider;
	private readonly getConfig: () => CoreConfig;
	private readonly predictor?: QuotaPredictor;
	private readonly store?: StateStore;
	private readonly nowFn: () => number;
	private readonly logErrorFn: (message: string) => void;
	private detectCache = new Map<ProviderId, { at: number; detected: boolean; reason?: string }>();
	private snapshots = new Map<ProviderId, ProviderSnapshot>();
	private errors = new Map<ProviderId, string>();
	private pollGuards = new Map<ProviderId, ProviderPollGuardEntry>();

	constructor(extensionVersion: string, options: ProviderRegistryOptions | (() => Promise<string | null> | string | null) = {}) {
		const opts: ProviderRegistryOptions =
			typeof options === 'function' ? { copilotTokenResolver: options } : options;
		this.getConfig = opts.getConfig ?? (() => loadCoreConfig());
		this.predictor = opts.predictor;
		this.store = opts.store;
		this.nowFn = opts.now ?? (() => Date.now());
		this.logErrorFn = opts.logError ?? ((msg) => console.error(msg));

		this.routatic = new RoutaticProvider(
			() => this.getConfig().routaticDbPath,
			() => this.getConfig().routaticLimits,
		);
		this.providers = opts.providers ?? [
			new ClaudeProvider(),
			new CodexProvider(() => this.getConfig().codexPath, extensionVersion),
			new AntigravityProvider(() => this.getConfig().antigravityPath),
			new CopilotProvider(() => this.getConfig().copilotToken, opts.copilotTokenResolver),
			this.routatic,
			new DirectApisProvider(
				() => this.getConfig().directApiKeys,
				() => this.getConfig().directApiBudgetUsd,
				opts.store,
			),
		];
	}

	private readPollGuard(id: ProviderId): ProviderPollGuardEntry {
		let entry: ProviderPollGuardEntry = this.pollGuards.get(id) ?? {
			lastSuccessAt: 0,
			nextAllowedFetchAt: 0,
			consecutiveRateLimits: 0,
			lastError: null,
			lastLoggedError: null,
			lastLoggedAt: 0,
		};
		if (this.store) {
			try {
				const raw = this.store.getMeta(POLL_GUARD_META_KEY);
				if (raw) {
					const parsed = JSON.parse(raw) as Record<string, Partial<ProviderPollGuardEntry>>;
					const shared = parsed[id];
					if (shared) {
						entry = {
							lastSuccessAt: Math.max(entry.lastSuccessAt, Number(shared.lastSuccessAt) || 0),
							nextAllowedFetchAt: Math.max(entry.nextAllowedFetchAt, Number(shared.nextAllowedFetchAt) || 0),
							consecutiveRateLimits: Math.max(
								entry.consecutiveRateLimits,
								Number(shared.consecutiveRateLimits) || 0,
							),
							lastError: shared.lastError ?? entry.lastError,
							lastLoggedError: shared.lastLoggedError ?? entry.lastLoggedError,
							lastLoggedAt: Math.max(entry.lastLoggedAt, Number(shared.lastLoggedAt) || 0),
						};
					}
				}
			} catch {
				/* ignore malformed guard JSON */
			}
		}
		return entry;
	}

	private writePollGuard(id: ProviderId, entry: ProviderPollGuardEntry): void {
		this.pollGuards.set(id, entry);
		if (!this.store) {
			return;
		}
		try {
			const raw = this.store.getMeta(POLL_GUARD_META_KEY);
			const parsed = raw ? (JSON.parse(raw) as Record<string, ProviderPollGuardEntry>) : {};
			parsed[id] = entry;
			this.store.setMeta(POLL_GUARD_META_KEY, JSON.stringify(parsed));
		} catch {
			/* non-fatal */
		}
	}

	private hydrateSharedSnapshotIfNewer(id: ProviderId): void {
		if (!this.store) {
			return;
		}
		try {
			const raw = this.store.getMeta('latest_provider_snapshots');
			if (!raw) {
				return;
			}
			const parsed = JSON.parse(raw) as Record<
				string,
				{ snapshot: ProviderSnapshot | null; error: string | null }
			>;
			const shared = parsed[id];
			if (!shared?.snapshot) {
				return;
			}
			const sharedFetchedAt = new Date(shared.snapshot.fetchedAt);
			const current = this.snapshots.get(id);
			const currentMs = current
				? current.fetchedAt instanceof Date
					? current.fetchedAt.getTime()
					: new Date(current.fetchedAt).getTime()
				: 0;
			if (Number.isFinite(sharedFetchedAt.getTime()) && sharedFetchedAt.getTime() > currentMs) {
				const revived: ProviderSnapshot = {
					...shared.snapshot,
					fetchedAt: sharedFetchedAt,
					windows: (shared.snapshot.windows ?? []).map((w) => ({
						...w,
						resetsAt: w.resetsAt ? new Date(w.resetsAt) : null,
						estimatedExhaustionAt: w.estimatedExhaustionAt ? new Date(w.estimatedExhaustionAt) : undefined,
					})),
				};
				this.snapshots.set(id, revived);
			}
		} catch {
			/* ignore */
		}
	}

	private logErrorDeduplicated(
		id: ProviderId,
		guard: ProviderPollGuardEntry,
		dedupKey: string,
		message: string,
		now: number,
	): void {
		const isSameError = guard.lastLoggedError === dedupKey;
		if (isSameError && now - guard.lastLoggedAt < ERROR_LOG_DEDUP_MS) {
			return;
		}
		guard.lastLoggedError = dedupKey;
		guard.lastLoggedAt = now;
		this.logErrorFn(`[Usage Tracker] ${id}: ${message}`);
	}

	getPollGuard(id: ProviderId): ProviderPollGuardEntry {
		return this.readPollGuard(id);
	}

	/** Forgets detection results so the next refresh re-probes the filesystem. */
	invalidateDetection(): void {
		this.detectCache.clear();
	}

	private async detect(provider: UsageProvider) {
		const now = this.nowFn();
		const cached = this.detectCache.get(provider.id);
		if (cached && now - cached.at < DETECT_TTL_MS) {
			return cached;
		}
		let result: { detected: boolean; reason?: string };
		try {
			result = await provider.detect();
		} catch (err) {
			result = { detected: false, reason: err instanceof Error ? err.message : String(err) };
		}
		const entry = { at: now, ...result };
		this.detectCache.set(provider.id, entry);
		return entry;
	}

	/**
	 * Polls every enabled+detected provider in parallel with cross-process cache TTL,
	 * HTTP 429 exponential/Retry-After backoff, and error-log deduplication.
	 * A provider that fails or is rate-limited keeps its last known snapshot with its real
	 * `fetchedAt`/`freshnessMs` and NEVER turns telemetry 429 into execution quota exhaustion.
	 *
	 * @returns true when at least one provider errored on a live fetch.
	 */
	async refresh(options: { force?: boolean } = {}): Promise<boolean> {
		const cfg = this.getConfig();
		const now = this.nowFn();
		let anyError = false;

		await Promise.all(
			this.providers.map(async (provider) => {
				const detection = await this.detect(provider);
				if (!detection.detected || !cfg.enabled[provider.id]) {
					// Drop stale data so a disabled provider stops contributing.
					this.snapshots.delete(provider.id);
					this.errors.delete(provider.id);
					return;
				}

				this.hydrateSharedSnapshotIfNewer(provider.id);
				const guard = this.readPollGuard(provider.id);

				// Strictly honour active HTTP 429 Retry-After / exponential backoff window across processes
				if (guard.consecutiveRateLimits > 0 && now < guard.nextAllowedFetchAt) {
					const existing = this.snapshots.get(provider.id);
					if (existing) {
						this.snapshots.set(provider.id, {
							...existing,
							telemetryRateLimited: true,
							rateLimitedUntil: guard.nextAllowedFetchAt,
						});
					}
					if (guard.lastError) {
						this.errors.set(provider.id, guard.lastError);
					}
					return;
				}

				// Honour shared cross-process minimum poll interval for external telemetry APIs
				const minInterval = MIN_REMOTE_POLL_INTERVAL_MS[provider.id] ?? 0;
				if (
					!options.force &&
					minInterval > 0 &&
					guard.lastSuccessAt > 0 &&
					now - guard.lastSuccessAt < minInterval &&
					this.snapshots.has(provider.id)
				) {
					return;
				}

				try {
					let snapshot = await provider.fetch();
					if (this.predictor) {
						snapshot = this.predictor.recordAndPredict(
							snapshot,
							cfg.warningThreshold,
							cfg.errorThreshold,
						).snapshot;
					}
					snapshot = {
						...snapshot,
						telemetryRateLimited: false,
						rateLimitedUntil: null,
					};
					this.snapshots.set(provider.id, snapshot);
					this.errors.delete(provider.id);
					this.writePollGuard(provider.id, {
						lastSuccessAt: now,
						nextAllowedFetchAt: 0,
						consecutiveRateLimits: 0,
						lastError: null,
						lastLoggedError: null,
						lastLoggedAt: 0,
					});
				} catch (err) {
					anyError = true;
					const rawMessage = err instanceof Error ? err.message : String(err);
					const isRateLimit =
						err instanceof ProviderRateLimitError || /\bHTTP\s*429\b/i.test(rawMessage);
					if (isRateLimit) {
						const consecutive = guard.consecutiveRateLimits + 1;
						const retryAfterMs =
							err instanceof ProviderRateLimitError ? err.retryAfterMs : null;
						const expBackoff = Math.min(
							RATE_LIMIT_MAX_BACKOFF_MS,
							RATE_LIMIT_BASE_BACKOFF_MS * Math.pow(2, consecutive - 1),
						);
						const backoffMs = Math.min(
							RATE_LIMIT_MAX_BACKOFF_MS,
							Math.max(expBackoff, retryAfterMs ?? 0),
						);
						const nextAllowedFetchAt = now + backoffMs;
						const retryNote = retryAfterMs
							? ` (Retry-After ${Math.round(retryAfterMs / 1000)}s)`
							: '';
						const notice = `Telemetry HTTP 429 (not execution quota exhaustion) — backing off ${Math.round(backoffMs / 1000)}s${retryNote}; preserving last known snapshot.`;
						const existing = this.snapshots.get(provider.id);
						if (existing) {
							this.snapshots.set(provider.id, {
								...existing,
								telemetryRateLimited: true,
								rateLimitedUntil: nextAllowedFetchAt,
							});
						}
						this.errors.set(provider.id, notice);
						const updatedGuard: ProviderPollGuardEntry = {
							...guard,
							consecutiveRateLimits: consecutive,
							nextAllowedFetchAt,
							lastError: notice,
						};
						// Deduplicate repeated HTTP 429 log lines using stable dedup key
						this.logErrorDeduplicated(
							provider.id,
							updatedGuard,
							'http429',
							`Telemetry HTTP 429 rate-limited (attempt #${consecutive}, backoff ${Math.round(backoffMs / 1000)}s${retryNote}; keeping cached snapshot)`,
							now,
						);
						this.writePollGuard(provider.id, updatedGuard);
					} else {
						this.errors.set(provider.id, rawMessage);
						const updatedGuard: ProviderPollGuardEntry = {
							...guard,
							lastError: rawMessage,
						};
						this.logErrorDeduplicated(provider.id, updatedGuard, rawMessage, rawMessage, now);
						this.writePollGuard(provider.id, updatedGuard);
					}
				}
			}),
		);

		return anyError;
	}

	states(): ProviderState[] {
		const cfg = this.getConfig();
		return this.providers.map((provider) => {
			const detection = this.detectCache.get(provider.id);
			const detected = detection?.detected ?? false;
			const enabled = cfg.enabled[provider.id];
			return {
				id: provider.id,
				label: provider.label,
				detected,
				detectionReason: detection?.reason,
				enabled,
				active: detected && enabled,
				snapshot: this.snapshots.get(provider.id) ?? null,
				error: this.errors.get(provider.id) ?? null,
			};
		});
	}

	restoreSnapshot(id: ProviderId, snapshot: ProviderSnapshot | null, error: string | null): void {
		if (snapshot) {
			this.snapshots.set(id, snapshot);
			if (!this.detectCache.has(id)) {
				this.detectCache.set(id, { at: 0, detected: true });
			}
		}
		if (error) {
			this.errors.set(id, error);
		} else {
			this.errors.delete(id);
		}
	}

	snapshotsForCache(): Record<string, { snapshot: ProviderSnapshot | null; error: string | null }> {
		const out: Record<string, { snapshot: ProviderSnapshot | null; error: string | null }> = {};
		for (const provider of this.providers) {
			out[provider.id] = {
				snapshot: this.snapshots.get(provider.id) ?? null,
				error: this.errors.get(provider.id) ?? null,
			};
		}
		return out;
	}
}

/**
 * The status-bar number. Only providers that are detected AND enabled AND have
 * data contribute — connecting or disconnecting a provider changes the total.
 */
export function aggregate(
	states: ProviderState[],
	mode: AggregateMode,
	colorSource: ColorSource,
): AggregateResult {
	const preference = windowPreference(colorSource);
	const contributors: AggregateResult['contributors'] = [];
	const incompatibleSkipped: string[] = [];

	for (const state of states) {
		if (!state.active || !state.snapshot) {
			continue;
		}
		const measurableWindows = state.snapshot.windows.filter((w) => w.confidence !== 'unknown');
		if (measurableWindows.length === 0) {
			incompatibleSkipped.push(`${state.label} (unknown quota)`);
			continue;
		}
		const window = selectWindow(measurableWindows, preference);
		if (!window) {
			continue;
		}
		contributors.push({
			id: state.id,
			label: state.label,
			percent: window.percent,
			windowLabel: window.label,
			scope: window.scope,
			confidence: window.confidence ?? 'verified',
			source: state.snapshot.source,
		});
	}

	if (contributors.length === 0) {
		return { mode, percent: null, contributors, incompatibleSkipped };
	}

	if (mode === 'max') {
		return {
			mode,
			percent: Math.max(...contributors.map((c) => c.percent)),
			basis: 'Peak pressure across measurable providers',
			incompatibleSkipped,
			contributors,
		};
	}

	// In `average` mode, NEVER average incompatible window scopes (e.g., 5h rolling vs weekly/monthly).
	// Average strictly across providers sharing the target scope (`short` or `long`).
	const targetScope: 'short' | 'long' =
		preference === 'long'
			? 'long'
			: preference === 'short'
				? 'short'
				: contributors.some((c) => c.scope === 'short')
					? 'short'
					: 'long';

	const compatible = contributors.filter((c) => (c.scope ?? 'short') === targetScope);
	for (const c of contributors) {
		if ((c.scope ?? 'short') !== targetScope) {
			incompatibleSkipped.push(`${c.label} (${c.windowLabel} — incompatible with ${targetScope} window average)`);
		}
	}
	const pool = compatible.length > 0 ? compatible : contributors;
	const percent = pool.reduce((sum, c) => sum + c.percent, 0) / pool.length;

	return {
		mode,
		percent,
		basis:
			pool.length === contributors.length
				? `Average across ${pool.length} ${targetScope}-window provider(s)`
				: `Average across ${pool.length} ${targetScope}-window provider(s) (${incompatibleSkipped.length} incompatible skipped)`,
		incompatibleSkipped,
		contributors,
	};
}

const DEFAULT_PROVIDER_SOURCES: Record<ProviderId, string> = {
	claude: 'Claude OAuth API',
	codex: 'Codex CLI',
	antigravity: 'agy usage --json',
	routatic: 'OpenCode / routatic SQLite',
	copilot: 'GitHub Copilot API',
	direct: 'Local API Budget Estimator',
};

export function buildCombined(
	registry: ProviderRegistry,
	modelMappings: CombinedState['modelMappings'],
	cfg: CoreConfig = loadCoreConfig(),
): CombinedState {
	const now = Date.now();
	const states = registry.states().map((state) => {
		if (!state.snapshot) {
			return state;
		}
		const fetchedMs = state.snapshot.fetchedAt instanceof Date
			? state.snapshot.fetchedAt.getTime()
			: new Date(state.snapshot.fetchedAt).getTime();
		const freshnessMs = Number.isFinite(fetchedMs) ? Math.max(0, now - fetchedMs) : undefined;
		return {
			...state,
			snapshot: {
				...state.snapshot,
				source: state.snapshot.source ?? DEFAULT_PROVIDER_SOURCES[state.id],
				availability: state.snapshot.availability ?? (state.snapshot.quotaStatus === 'unknown' ? 'unavailable' : 'available'),
				freshnessMs,
			},
		};
	});
	let cumulativeTokens = 0;
	let cumulativeRequests = 0;
	let fetchedAt: Date | null = null;

	for (const state of states) {
		if (!state.active || !state.snapshot) {
			continue;
		}
		cumulativeTokens += state.snapshot.tokens ?? 0;
		cumulativeRequests += state.snapshot.requests ?? 0;
		const at = state.snapshot.fetchedAt;
		if (at && (!fetchedAt || at > fetchedAt)) {
			fetchedAt = at;
		}
	}

	return {
		providers: states,
		aggregate: aggregate(states, cfg.aggregate, cfg.colorSource),
		cumulativeTokens,
		cumulativeRequests,
		modelMappings,
		fetchedAt,
	};
}
