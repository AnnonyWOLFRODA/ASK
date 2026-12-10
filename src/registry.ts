import { loadCoreConfig, windowPreference, type AggregateMode, type ColorSource, type CoreConfig } from './core/config';
import type { QuotaPredictor } from './core/predictor';
import type { StateStore } from './core/stateStore';
import { AntigravityProvider } from './providers/antigravity';
import { ClaudeProvider } from './providers/claude';
import { CodexProvider } from './providers/codex';
import { CopilotProvider } from './providers/copilot';
import { DirectApisProvider } from './providers/directApis';
import { RoutaticProvider } from './providers/routatic';
import { selectWindow, type ProviderId, type ProviderSnapshot, type UsageProvider } from './providers/types';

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
	/** Null when nothing is connected. */
	percent: number | null;
	contributors: Array<{ id: ProviderId; label: string; percent: number; windowLabel: string }>;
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

export interface ProviderRegistryOptions {
	getConfig?: () => CoreConfig;
	copilotTokenResolver?: () => Promise<string | null> | string | null;
	predictor?: QuotaPredictor;
	store?: StateStore;
}

export class ProviderRegistry {
	private readonly providers: UsageProvider[];
	readonly routatic: RoutaticProvider;
	private readonly getConfig: () => CoreConfig;
	private readonly predictor?: QuotaPredictor;
	private detectCache = new Map<ProviderId, { at: number; detected: boolean; reason?: string }>();
	private snapshots = new Map<ProviderId, ProviderSnapshot>();
	private errors = new Map<ProviderId, string>();

	constructor(extensionVersion: string, options: ProviderRegistryOptions | (() => Promise<string | null> | string | null) = {}) {
		const opts: ProviderRegistryOptions =
			typeof options === 'function' ? { copilotTokenResolver: options } : options;
		this.getConfig = opts.getConfig ?? (() => loadCoreConfig());
		this.predictor = opts.predictor;

		this.routatic = new RoutaticProvider(
			() => this.getConfig().routaticDbPath,
			() => this.getConfig().routaticLimits,
		);
		this.providers = [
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

	/** Forgets detection results so the next refresh re-probes the filesystem. */
	invalidateDetection(): void {
		this.detectCache.clear();
	}

	private async detect(provider: UsageProvider) {
		const cached = this.detectCache.get(provider.id);
		if (cached && Date.now() - cached.at < DETECT_TTL_MS) {
			return cached;
		}
		let result: { detected: boolean; reason?: string };
		try {
			result = await provider.detect();
		} catch (err) {
			result = { detected: false, reason: err instanceof Error ? err.message : String(err) };
		}
		const entry = { at: Date.now(), ...result };
		this.detectCache.set(provider.id, entry);
		return entry;
	}

	/**
	 * Polls every enabled+detected provider in parallel. A provider that fails
	 * keeps its previous snapshot so one dead backend never blanks the bar.
	 *
	 * @returns true when at least one provider errored.
	 */
	async refresh(): Promise<boolean> {
		const cfg = this.getConfig();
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
				try {
					let snapshot = await provider.fetch();
					if (this.predictor) {
						snapshot = this.predictor.recordAndPredict(
							snapshot,
							cfg.warningThreshold,
							cfg.errorThreshold,
						).snapshot;
					}
					this.snapshots.set(provider.id, snapshot);
					this.errors.delete(provider.id);
				} catch (err) {
					anyError = true;
					const message = err instanceof Error ? err.message : String(err);
					this.errors.set(provider.id, message);
					console.error(`[Usage Tracker] ${provider.id}:`, message);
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

	for (const state of states) {
		if (!state.active || !state.snapshot) {
			continue;
		}
		const measurableWindows = state.snapshot.windows.filter((w) => w.confidence !== 'unknown');
		if (measurableWindows.length === 0) {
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
		});
	}

	if (contributors.length === 0) {
		return { mode, percent: null, contributors };
	}
	const percent =
		mode === 'max'
			? Math.max(...contributors.map((c) => c.percent))
			: contributors.reduce((sum, c) => sum + c.percent, 0) / contributors.length;

	return { mode, percent, contributors };
}

export function buildCombined(
	registry: ProviderRegistry,
	modelMappings: CombinedState['modelMappings'],
	cfg: CoreConfig = loadCoreConfig(),
): CombinedState {
	const states = registry.states();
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
