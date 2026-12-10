import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import { DEFAULT_CORE_CONFIG } from '../core/config';
import { StateStore } from '../core/stateStore';
import {
	DirectApisProvider,
	parseDeepSeekBalance,
	parseMoonshotBalance,
} from '../providers/directApis';

describe('directApis: parsers and provider', () => {
	it('parses DeepSeek and Moonshot balance responses', () => {
		const ds = parseDeepSeekBalance({
			is_available: true,
			balance_infos: [{ currency: 'USD', total_balance: '14.50' }],
		});
		assert.ok(ds);
		assert.strictEqual(ds.availableBalance, 14.5);
		assert.strictEqual(ds.currency, 'USD');
		assert.strictEqual(ds.isAvailable, true);

		const ms = parseMoonshotBalance({
			code: 0,
			status: true,
			data: { available_balance: 32.1 },
		});
		assert.ok(ms);
		assert.strictEqual(ms.availableBalance, 32.1);
		assert.strictEqual(ms.currency, 'CNY');
	});

	it('detects configured keys and separates API Verified Balances from Local Tracked Usage', async () => {
		const store = new StateStore(':memory:');
		try {
			store.recordDirectUsage({
				id: 'req-1',
				vendor: 'minimax',
				model: 'minimax-m3',
				inputTokens: 10000,
				outputTokens: 2000,
				costUsd: 2.5,
				createdAt: Date.now(),
			});

			const provider = new DirectApisProvider(
				() => ({
					...DEFAULT_CORE_CONFIG.directApiKeys,
					deepseek: 'sk-ds-test',
					minimax: 'sk-mm-test',
				}),
				() => 20,
				store,
				async (url) => {
					if (url.includes('deepseek')) {
						return {
							is_available: true,
							balance_infos: [{ currency: 'USD', total_balance: '12.00' }],
						};
					}
					throw new Error('Unexpected URL');
				},
			);

			const det = await provider.detect();
			assert.strictEqual(det.detected, true);

			const snap = await provider.fetch();
			assert.strictEqual(snap.id, 'direct');
			assert.ok(snap.windows.some((w) => w.key === 'deepseek-balance' && w.percent === 40));
			assert.ok(snap.sections?.some((s) => s.title === 'API Verified Balances'));
			assert.ok(snap.sections?.some((s) => s.title === 'Local Tracked Usage (Logs)'));
		} finally {
			store.close();
		}
	});
});
