import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import { aggregate, type ProviderState } from '../registry';
import { windowPreference } from '../config';

describe('registry: windowPreference', () => {
	it('maps colorSource to selectWindow vocabulary', () => {
		assert.strictEqual(windowPreference('5h'), 'short');
		assert.strictEqual(windowPreference('7d'), 'long');
		assert.strictEqual(windowPreference('max'), 'max');
	});
});

describe('registry: aggregate', () => {
	const claudeState: ProviderState = {
		id: 'claude',
		label: 'Claude',
		detected: true,
		enabled: true,
		active: true,
		snapshot: {
			id: 'claude',
			label: 'Claude',
			windows: [
				{ key: '5h', label: '5-Hour', scope: 'short', percent: 40, resetsAt: new Date() },
				{ key: '7d', label: '7-Day', scope: 'long', percent: 60, resetsAt: new Date() },
			],
			stats: [],
			fetchedAt: new Date(),
		},
		error: null,
	};

	const codexState: ProviderState = {
		id: 'codex',
		label: 'Codex',
		detected: true,
		enabled: true,
		active: true,
		snapshot: {
			id: 'codex',
			label: 'Codex',
			windows: [
				{ key: 'primary-300', label: '5-Hour', scope: 'short', percent: 20, resetsAt: new Date() },
				{ key: 'secondary-10080', label: 'Weekly', scope: 'long', percent: 80, resetsAt: new Date() },
			],
			stats: [],
			fetchedAt: new Date(),
		},
		error: null,
	};

	const disabledState: ProviderState = {
		id: 'routatic',
		label: 'OpenCode',
		detected: true,
		enabled: false,
		active: false,
		snapshot: null,
		error: null,
	};

	it('returns null percent when no contributors are active', () => {
		const res = aggregate([disabledState], 'average', 'max');
		assert.strictEqual(res.percent, null);
		assert.strictEqual(res.contributors.length, 0);
	});

	it('aggregates average correctly across active providers', () => {
		// With colorSource 'max':
		// Claude max = 60 (7d)
		// Codex max = 80 (Weekly)
		// Average = (60 + 80) / 2 = 70
		const res = aggregate([claudeState, codexState, disabledState], 'average', 'max');
		assert.strictEqual(res.contributors.length, 2);
		assert.strictEqual(res.percent, 70);
	});

	it('aggregates highest (max) correctly', () => {
		const res = aggregate([claudeState, codexState], 'max', 'max');
		assert.strictEqual(res.percent, 80);
	});

	it('aggregates short window when colorSource is 5h', () => {
		// Claude 5h = 40
		// Codex 5h = 20
		// Average = 30
		const res = aggregate([claudeState, codexState], 'average', '5h');
		assert.strictEqual(res.percent, 30);
	});

	it('returns contributors list in perProvider mode', () => {
		const res = aggregate([claudeState, codexState], 'perProvider', 'max');
		assert.strictEqual(res.contributors.length, 2);
		assert.strictEqual(res.contributors[0].id, 'claude');
		assert.strictEqual(res.contributors[0].percent, 60);
		assert.strictEqual(res.contributors[1].id, 'codex');
		assert.strictEqual(res.contributors[1].percent, 80);
	});
});
