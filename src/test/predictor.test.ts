import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import { computeBurnPrediction, QuotaPredictor } from '../core/predictor';
import { StateStore } from '../core/stateStore';
import type { ProviderSnapshot, QuotaWindow } from '../providers/types';

describe('predictor: burn rate and exhaustion forecasting', () => {
	it('computes burnRatePerHour and detects exhaustion before reset', () => {
		const now = 1_800_000_000_000;
		const resetsAt = new Date(now + 2 * 3600 * 1000); // resets in 2 hours
		const window: QuotaWindow = {
			key: '5h',
			label: '5-Hour',
			scope: 'short',
			percent: 80,
			resetsAt,
		};

		// 30% -> 80% in 1 hour => 50%/h => 20% left => exhausts in 0.4 hours (< 2 hours reset)
		const samples = [
			{ providerId: 'claude', windowKey: '5h', percent: 30, sampledAt: now - 3600 * 1000 },
			{ providerId: 'claude', windowKey: '5h', percent: 80, sampledAt: now },
		];

		const pred = computeBurnPrediction('claude', window, samples, 60, 80, now);
		assert.strictEqual(pred.burnRatePerHour, 50);
		assert.strictEqual(pred.willExhaustBeforeReset, true);
		assert.ok(pred.estimatedExhaustionAt);
		const etaMs = pred.estimatedExhaustionAt.getTime() - now;
		assert.ok(Math.abs(etaMs - 0.4 * 3600 * 1000) < 1000);
	});

	it('resets burn window across quota cycle rollovers', () => {
		const now = 1_800_000_000_000;
		const window: QuotaWindow = {
			key: '5h',
			label: '5-Hour',
			scope: 'short',
			percent: 25,
			resetsAt: new Date(now + 4 * 3600 * 1000),
		};
		const samples = [
			{ providerId: 'claude', windowKey: '5h', percent: 95, sampledAt: now - 7200 * 1000 },
			{ providerId: 'claude', windowKey: '5h', percent: 5, sampledAt: now - 3600 * 1000 },
			{ providerId: 'claude', windowKey: '5h', percent: 25, sampledAt: now },
		];

		const pred = computeBurnPrediction('claude', window, samples, 60, 80, now);
		assert.strictEqual(pred.burnRatePerHour, 20);
		assert.strictEqual(pred.willExhaustBeforeReset, true);
	});

	it('enriches snapshots using StateStore persistence', () => {
		const store = new StateStore(':memory:');
		try {
			const predictor = new QuotaPredictor(store);
			const t0 = Date.now() - 3600 * 1000;
			const snap1: ProviderSnapshot = {
				id: 'claude',
				label: 'Claude',
				windows: [{ key: '5h', label: '5-Hour', scope: 'short', percent: 20, resetsAt: new Date(t0 + 5 * 3600 * 1000) }],
				stats: [],
				fetchedAt: new Date(t0),
			};
			predictor.recordAndPredict(snap1, 60, 80, t0);

			const t1 = t0 + 3600 * 1000;
			const snap2: ProviderSnapshot = {
				...snap1,
				windows: [{ key: '5h', label: '5-Hour', scope: 'short', percent: 50, resetsAt: new Date(t0 + 5 * 3600 * 1000) }],
				fetchedAt: new Date(t1),
			};
			const { snapshot } = predictor.recordAndPredict(snap2, 60, 80, t1);
			assert.strictEqual(snapshot.windows[0].burnRatePerHour, 30);
			assert.strictEqual(snapshot.windows[0].willExhaustBeforeReset, true);
		} finally {
			store.close();
		}
	});
});
