import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import { formatTokens, formatTimeRemaining } from '../statusBar';

describe('formatters: formatTokens', () => {
	it('formats small numbers as integers', () => {
		assert.strictEqual(formatTokens(0), '0');
		assert.strictEqual(formatTokens(550), '550');
		assert.strictEqual(formatTokens(999), '999');
	});

	it('formats thousands with K', () => {
		assert.strictEqual(formatTokens(1000), '1.0K');
		assert.strictEqual(formatTokens(1500), '1.5K');
		assert.strictEqual(formatTokens(950000), '950.0K');
	});

	it('formats millions with M', () => {
		assert.strictEqual(formatTokens(1000000), '1.0M');
		assert.strictEqual(formatTokens(25000000), '25.0M');
	});

	it('formats billions with B', () => {
		assert.strictEqual(formatTokens(1000000000), '1.00B');
		assert.strictEqual(formatTokens(4024692705), '4.02B');
	});
});

describe('formatters: formatTimeRemaining', () => {
	it('handles null resetsAt', () => {
		assert.strictEqual(formatTimeRemaining(null), 'unknown');
	});

	it('handles past resetsAt as resetting', () => {
		const past = new Date(Date.now() - 5000);
		assert.strictEqual(formatTimeRemaining(past), 'resetting');
	});

	it('formats minutes remaining when under an hour', () => {
		const future = new Date(Date.now() + 45 * 60000);
		assert.strictEqual(formatTimeRemaining(future), '45m');
	});

	it('formats hours and minutes when under 24 hours', () => {
		const future = new Date(Date.now() + (3 * 3600000 + 15 * 60000));
		assert.strictEqual(formatTimeRemaining(future), '3h 15m');
	});

	it('formats multi-day resets with clockFormat', () => {
		const future = new Date(Date.now() + 3 * 24 * 3600000);
		const formatted24 = formatTimeRemaining(future, '24h');
		const formatted12 = formatTimeRemaining(future, '12h');
		assert.ok(formatted24.length > 0);
		assert.ok(formatted12.length > 0);
	});
});
