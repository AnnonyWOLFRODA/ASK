import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import { labelForWindowMinutes, selectWindow, type QuotaWindow } from '../providers/types';

describe('types: labelForWindowMinutes', () => {
	it('handles null, non-finite, and zero minutes', () => {
		assert.deepStrictEqual(labelForWindowMinutes(null), { label: 'Usage', scope: 'short' });
		assert.deepStrictEqual(labelForWindowMinutes(0), { label: 'Usage', scope: 'short' });
		assert.deepStrictEqual(labelForWindowMinutes(-10), { label: 'Usage', scope: 'short' });
		assert.deepStrictEqual(labelForWindowMinutes(NaN), { label: 'Usage', scope: 'short' });
	});

	it('formats hour and minute windows', () => {
		assert.deepStrictEqual(labelForWindowMinutes(30), { label: '30-Minute', scope: 'short' });
		assert.deepStrictEqual(labelForWindowMinutes(60), { label: '60-Minute', scope: 'short' });
		assert.deepStrictEqual(labelForWindowMinutes(300), { label: '5-Hour', scope: 'short' });
		assert.deepStrictEqual(labelForWindowMinutes(1440), { label: 'Daily', scope: 'short' });
	});

	it('formats multi-day, weekly, and monthly windows', () => {
		assert.deepStrictEqual(labelForWindowMinutes(2880), { label: '2-Day', scope: 'long' });
		assert.deepStrictEqual(labelForWindowMinutes(10080), { label: 'Weekly', scope: 'long' });
		assert.deepStrictEqual(labelForWindowMinutes(43200), { label: 'Monthly', scope: 'long' });
		assert.deepStrictEqual(labelForWindowMinutes(50000), { label: '35-Day', scope: 'long' });
	});
});

describe('types: selectWindow', () => {
	const shortWindow: QuotaWindow = {
		key: '5h',
		label: '5-Hour',
		scope: 'short',
		percent: 45,
		resetsAt: new Date(),
	};
	const longWindow: QuotaWindow = {
		key: '7d',
		label: '7-Day',
		scope: 'long',
		percent: 85,
		resetsAt: new Date(),
	};
	const secondaryWindow: QuotaWindow = {
		key: 'extra',
		label: 'Extra Bucket',
		scope: 'long',
		percent: 99,
		resetsAt: new Date(),
		secondary: true,
	};

	it('returns null for empty windows array', () => {
		assert.strictEqual(selectWindow([], 'short'), null);
		assert.strictEqual(selectWindow([], 'long'), null);
		assert.strictEqual(selectWindow([], 'max'), null);
	});

	it('selects short window when preference is short', () => {
		const selected = selectWindow([shortWindow, longWindow, secondaryWindow], 'short');
		assert.strictEqual(selected?.key, '5h');
	});

	it('selects long window when preference is long', () => {
		const selected = selectWindow([shortWindow, longWindow, secondaryWindow], 'long');
		assert.strictEqual(selected?.key, '7d');
	});

	it('selects highest utilization non-secondary window when preference is max', () => {
		const selected = selectWindow([shortWindow, longWindow, secondaryWindow], 'max');
		assert.strictEqual(selected?.key, '7d');
		assert.strictEqual(selected?.percent, 85);
	});

	it('falls back to secondary window if only secondary windows exist', () => {
		const selected = selectWindow([secondaryWindow], 'max');
		assert.strictEqual(selected?.key, 'extra');
	});
});
