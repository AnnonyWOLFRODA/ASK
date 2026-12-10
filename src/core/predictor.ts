import type { ProviderId, ProviderSnapshot, QuotaWindow } from '../providers/types';
import type { QuotaSample, StateStore } from './stateStore';

export interface WindowPrediction {
	providerId: ProviderId;
	windowKey: string;
	burnRatePerHour: number | null;
	estimatedWarningAt: Date | null;
	estimatedErrorAt: Date | null;
	estimatedExhaustionAt: Date | null;
	willExhaustBeforeReset: boolean;
}

const LOOKBACK_MS = 3 * 60 * 60 * 1000;
const MIN_SPAN_MS = 60 * 1000; // Need at least 1 minute of positive trend to extrapolate reliably

/**
 * Computes quota burn rate (% per hour) and predictive exhaustion timestamps
 * from recent monotonically increasing samples in the current quota cycle.
 */
export function computeBurnPrediction(
	providerId: ProviderId,
	window: QuotaWindow,
	samples: QuotaSample[],
	warningThreshold: number,
	errorThreshold: number,
	nowMs = Date.now(),
): WindowPrediction {
	const base: WindowPrediction = {
		providerId,
		windowKey: window.key,
		burnRatePerHour: null,
		estimatedWarningAt: null,
		estimatedErrorAt: null,
		estimatedExhaustionAt: null,
		willExhaustBeforeReset: false,
	};

	if (samples.length < 2) {
		return base;
	}

	// Detect the latest reset boundary (when percent dropped noticeably) so we
	// don't compute negative or skewed burn rates across two quota cycles.
	let cycleStartIdx = 0;
	for (let i = samples.length - 1; i > 0; i--) {
		if (samples[i].percent + 5 < samples[i - 1].percent) {
			cycleStartIdx = i;
			break;
		}
	}
	const cycle = samples.slice(cycleStartIdx);
	if (cycle.length < 2) {
		return base;
	}

	const first = cycle[0];
	const last = cycle[cycle.length - 1];
	const elapsedMs = last.sampledAt - first.sampledAt;
	const deltaPct = last.percent - first.percent;

	if (elapsedMs < MIN_SPAN_MS || deltaPct <= 0) {
		return {
			...base,
			burnRatePerHour: deltaPct === 0 ? 0 : null,
		};
	}

	const burnRatePerHour = (deltaPct / elapsedMs) * 3600000;
	const currentPercent = window.percent;

	const predictTimeForTarget = (targetPct: number): Date | null => {
		if (currentPercent >= targetPct) {
			return null;
		}
		const remainingPct = targetPct - currentPercent;
		const hoursLeft = remainingPct / burnRatePerHour;
		if (!Number.isFinite(hoursLeft) || hoursLeft > 24 * 60) {
			return null;
		}
		return new Date(nowMs + hoursLeft * 3600000);
	};

	const estimatedWarningAt = predictTimeForTarget(warningThreshold);
	const estimatedErrorAt = predictTimeForTarget(errorThreshold);
	const estimatedExhaustionAt = currentPercent >= 100 ? new Date(nowMs) : predictTimeForTarget(100);
	const willExhaustBeforeReset = Boolean(
		estimatedExhaustionAt &&
			window.resetsAt &&
			estimatedExhaustionAt.getTime() < window.resetsAt.getTime(),
	);

	return {
		providerId,
		windowKey: window.key,
		burnRatePerHour: Math.round(burnRatePerHour * 100) / 100,
		estimatedWarningAt,
		estimatedErrorAt,
		estimatedExhaustionAt,
		willExhaustBeforeReset,
	};
}

export class QuotaPredictor {
	private memorySamples = new Map<string, QuotaSample[]>();

	constructor(private readonly store?: StateStore) {}

	recordAndPredict(
		snapshot: ProviderSnapshot,
		warningThreshold: number,
		errorThreshold: number,
		nowMs = Date.now(),
	): { snapshot: ProviderSnapshot; predictions: WindowPrediction[] } {
		const predictions: WindowPrediction[] = [];
		const enrichedWindows: QuotaWindow[] = snapshot.windows.map((w) => {
			const sample: QuotaSample = {
				providerId: snapshot.id,
				windowKey: w.key,
				percent: w.percent,
				sampledAt: nowMs,
			};

			let history: QuotaSample[];
			if (this.store) {
				this.store.recordQuotaSample(sample);
				history = this.store.getQuotaSamples(snapshot.id, w.key, nowMs - LOOKBACK_MS);
			} else {
				const mapKey = `${snapshot.id}:${w.key}`;
				const list = this.memorySamples.get(mapKey) ?? [];
				list.push(sample);
				const cutoff = nowMs - LOOKBACK_MS;
				history = list.filter((s) => s.sampledAt >= cutoff);
				this.memorySamples.set(mapKey, history);
			}

			const pred = computeBurnPrediction(
				snapshot.id,
				w,
				history,
				warningThreshold,
				errorThreshold,
				nowMs,
			);
			predictions.push(pred);

			return {
				...w,
				burnRatePerHour: pred.burnRatePerHour,
				estimatedExhaustionAt: pred.estimatedExhaustionAt,
				willExhaustBeforeReset: pred.willExhaustBeforeReset,
			};
		});

		return {
			snapshot: {
				...snapshot,
				windows: enrichedWindows,
			},
			predictions,
		};
	}
}
