import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import {
	CopilotProvider,
	explainCopilotError,
	parseCopilotTokenExchange,
	parseCopilotUser,
} from '../providers/copilot';

describe('copilot: parseCopilotUser', () => {
	it('parses premium_interactions, chat, and completions quotas', () => {
		const snap = parseCopilotUser({
			copilot_plan: 'individual_pro',
			quota_reset_date_utc: '2026-12-01T00:00:00.000Z',
			quota_snapshots: {
				premium_interactions: {
					entitlement: 300,
					remaining: 120,
					percent_remaining: 40,
					unlimited: false,
				},
				chat: {
					entitlement: 500,
					remaining: 450,
					percent_remaining: 90,
					unlimited: false,
				},
				completions: {
					unlimited: true,
				},
			},
		});

		assert.strictEqual(snap.id, 'copilot');
		assert.strictEqual(snap.label, 'GitHub Copilot');
		assert.strictEqual(snap.plan, 'Individual pro');
		assert.strictEqual(snap.windows.length, 2);
		assert.strictEqual(snap.windows[0].key, 'premium-monthly');
		assert.strictEqual(snap.windows[0].percent, 60);
		assert.strictEqual(snap.windows[0].detail, '180 / 300 req');
		assert.strictEqual(snap.windows[0].secondary, undefined);
		assert.strictEqual(snap.windows[1].key, 'chat-monthly');
		assert.strictEqual(snap.windows[1].percent, 10);
		assert.strictEqual(snap.windows[1].secondary, true);
		assert.ok(snap.stats.some((s) => s.label === 'Completions' && s.value === 'unlimited'));
	});

	it('handles unlimited enterprise plans gracefully', () => {
		const snap = parseCopilotUser({
			copilot_plan: 'enterprise',
			quota_snapshots: {
				premium_interactions: { unlimited: true },
			},
		});
		assert.strictEqual(snap.plan, 'Enterprise');
		assert.strictEqual(snap.windows[0].key, 'premium-unlimited');
		assert.strictEqual(snap.windows[0].percent, 0);
		assert.strictEqual(snap.windows[0].detail, 'unlimited');
	});
});

describe('copilot: parseCopilotTokenExchange & error explanations', () => {
	it('parses v2 token exchange fallback', () => {
		const snap = parseCopilotTokenExchange({
			sku: 'copilot_for_business',
			expires_at: 1800000000,
			chat_enabled: true,
		});
		assert.strictEqual(snap.plan, 'BUSINESS');
		assert.strictEqual(snap.windows[0].key, 'copilot-session');
		assert.strictEqual(snap.windows[0].resetsAt?.getTime(), 1800000000 * 1000);
		assert.ok(snap.stats.some((s) => s.label === 'Chat enabled' && s.value === 'yes'));
	});

	it('explains 401/403/404/429 HTTP errors', () => {
		assert.ok(explainCopilotError(new Error('HTTP 401')).includes('Unauthorized'));
		assert.ok(explainCopilotError(new Error('HTTP 403')).includes('Forbidden'));
		assert.ok(explainCopilotError(new Error('HTTP 404')).includes('Endpoint not found'));
		assert.ok(explainCopilotError(new Error('HTTP 429')).includes('Rate limited'));
	});

	it('resolves token from override before session callback', async () => {
		const p1 = new CopilotProvider(
			() => 'override-tok',
			async () => 'session-tok',
		);
		assert.strictEqual(await p1.resolveToken(), 'override-tok');
		assert.strictEqual((await p1.detect()).detected, true);

		const p2 = new CopilotProvider(
			() => '',
			async () => 'session-tok',
		);
		assert.strictEqual(await p2.resolveToken(), 'session-tok');
	});
});
