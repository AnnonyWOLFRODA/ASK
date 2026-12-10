import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import { toCodexWindow, formatTokens } from '../providers/codex';

describe('codex: toCodexWindow', () => {
	it('returns null when raw window is null or usedPercent is missing', () => {
		assert.strictEqual(toCodexWindow(null, 'primary', 'Primary'), null);
		assert.strictEqual(
			toCodexWindow({ usedPercent: undefined as unknown as number, windowDurationMins: 300, resetsAt: 1700000000 }, 'primary', 'Primary'),
			null,
		);
	});

	it('creates window with labeled duration when windowDurationMins is provided', () => {
		const w = toCodexWindow(
			{ usedPercent: 35, windowDurationMins: 300, resetsAt: 1700000000 },
			'primary',
			'Primary',
		);
		assert.ok(w);
		assert.strictEqual(w.key, 'primary-300');
		assert.strictEqual(w.label, '5-Hour');
		assert.strictEqual(w.scope, 'short');
		assert.strictEqual(w.percent, 35);
		assert.strictEqual(w.resetsAt?.getTime(), 1700000000 * 1000);
	});

	it('uses fallbackLabel when windowDurationMins is null', () => {
		const w = toCodexWindow(
			{ usedPercent: 10, windowDurationMins: null, resetsAt: null },
			'secondary',
			'Custom Secondary',
			true,
		);
		assert.ok(w);
		assert.strictEqual(w.key, 'secondary-na');
		assert.strictEqual(w.label, 'Custom Secondary');
		assert.strictEqual(w.secondary, true);
		assert.strictEqual(w.resetsAt, null);
	});
});

describe('codex: formatTokens', () => {
	it('formats tokens consistently', () => {
		assert.strictEqual(formatTokens(500), '500');
		assert.strictEqual(formatTokens(1500), '1.5K');
		assert.strictEqual(formatTokens(2500000), '2.5M');
		assert.strictEqual(formatTokens(3000000000), '3.00B');
	});
});
