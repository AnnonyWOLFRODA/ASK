import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import { explainClaudeError, toClaudeWindow } from '../providers/claude';

describe('claude: explainClaudeError', () => {
	it('explains 401 unauthorized errors', () => {
		const msg = explainClaudeError(new Error('HTTP 401: {"type":"error"}'));
		assert.ok(msg.includes('HTTP 401 — Unauthorized'));
		assert.ok(msg.includes('Usage: Refresh'));
	});

	it('explains 403 forbidden errors', () => {
		const msg = explainClaudeError(new Error('HTTP 403: {"error":"forbidden"}'));
		assert.ok(msg.includes('HTTP 403 — Forbidden'));
		assert.ok(msg.includes('Pro/Max'));
	});

	it('explains 429 rate limit errors', () => {
		const msg = explainClaudeError(new Error('HTTP 429: rate limited'));
		assert.ok(msg.includes('HTTP 429 — Rate limited'));
	});

	it('explains network timeout and connection errors', () => {
		const msg = explainClaudeError(new Error('Request timed out'));
		assert.ok(msg.includes('Network error'));
		assert.ok(msg.includes('timed out'));
	});

	it('passes through unknown errors', () => {
		const msg = explainClaudeError(new Error('Some other error'));
		assert.strictEqual(msg, 'Some other error');
	});
});

describe('claude: toClaudeWindow', () => {
	it('returns null when bucket is undefined', () => {
		assert.strictEqual(toClaudeWindow(undefined, '5h', '5-Hour', 'short'), null);
	});

	it('converts raw bucket to QuotaWindow', () => {
		const w = toClaudeWindow(
			{ utilization: 72.5, resets_at: '2026-11-15T12:00:00.000Z' },
			'5h',
			'5-Hour',
			'short',
		);
		assert.ok(w);
		assert.strictEqual(w.key, '5h');
		assert.strictEqual(w.label, '5-Hour');
		assert.strictEqual(w.scope, 'short');
		assert.strictEqual(w.percent, 72.5);
		assert.strictEqual(w.secondary, false);
		assert.strictEqual(w.resetsAt?.toISOString(), '2026-11-15T12:00:00.000Z');
	});

	it('honors secondary parameter', () => {
		const w = toClaudeWindow(
			{ utilization: 20, resets_at: '2026-11-15T12:00:00.000Z' },
			'7d-opus',
			'7-Day Opus',
			'long',
			true,
		);
		assert.ok(w);
		assert.strictEqual(w.secondary, true);
	});
});
