import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import {
	estimateCost,
	normalizeModelName,
	percentile,
	computePerf,
	readRequests,
	sqliteJson,
	defaultRoutaticDbCandidates,
	type RequestRow,
} from '../providers/routatic';

describe('routatic: normalizeModelName', () => {
	it('normalizes model names by stripping provider prefix and suffixes', () => {
		assert.strictEqual(normalizeModelName('kimi-k3'), 'kimi-k3');
		assert.strictEqual(normalizeModelName('routatic/kimi-k3'), 'kimi-k3');
		assert.strictEqual(normalizeModelName('openai/gpt-4o'), 'gpt-4o');
		assert.strictEqual(normalizeModelName('deepseek-v3:free'), 'deepseek-v3');
		assert.strictEqual(normalizeModelName('  GLM-5.2:beta  '), 'glm-5.2');
	});
});

describe('routatic: estimateCost', () => {
	it('calculates cost for known models with cache factor', () => {
		// kimi-k3: input 3, output 15, CACHE_FACTOR 0.15
		// 1M input: (1M / 1e6) * 3 * 0.15 = $0.45
		// 1M output: (1M / 1e6) * 15 = $15.00
		// Total: $15.45
		const cost = estimateCost('kimi-k3', 1_000_000, 1_000_000);
		assert.strictEqual(Math.round(cost * 100) / 100, 15.45);
	});

	it('works with normalized prefixed model names', () => {
		const cost = estimateCost('routatic/kimi-k3', 1_000_000, 1_000_000);
		assert.strictEqual(Math.round(cost * 100) / 100, 15.45);
	});

	it('falls back to default pricing for unknown models', () => {
		// Unknown: input $1/M, output $4/M
		const cost = estimateCost('unknown-future-model', 1_000_000, 1_000_000);
		assert.strictEqual(cost, 5.0);
	});
});

describe('routatic: percentile', () => {
	it('handles empty arrays', () => {
		assert.strictEqual(percentile([], 50), 0);
	});

	it('calculates percentiles correctly on sorted data', () => {
		const data = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
		assert.strictEqual(percentile(data, 50), 50);
		assert.strictEqual(percentile(data, 90), 90);
		assert.strictEqual(percentile(data, 99), 100);
	});
});

describe('routatic: computePerf', () => {
	it('aggregates performance metrics by model within 24h', () => {
		const now = Date.now();
		const rows: RequestRow[] = [
			{
				id: '1',
				model: 'kimi-k3',
				provider: 'routatic',
				scenario: 'code',
				startTime: new Date(now - 1000).toISOString(),
				durationMs: 200,
				inputTokens: 100,
				outputTokens: 50,
				streaming: true,
				success: true,
			},
			{
				id: '2',
				model: 'kimi-k3',
				provider: 'routatic',
				scenario: 'code',
				startTime: new Date(now - 2000).toISOString(),
				durationMs: 400,
				inputTokens: 100,
				outputTokens: 50,
				streaming: true,
				success: false,
			},
			{
				id: '3',
				model: 'kimi-k3',
				provider: 'routatic',
				scenario: 'code',
				startTime: new Date(now - 48 * 3600 * 1000).toISOString(), // older than 24h
				durationMs: 1000,
				inputTokens: 100,
				outputTokens: 50,
				streaming: true,
				success: true,
			},
		];

		const perf = computePerf(rows);
		assert.strictEqual(perf.length, 1);
		assert.strictEqual(perf[0].model, 'kimi-k3');
		assert.strictEqual(perf[0].count, 2);
		assert.strictEqual(perf[0].success, 1);
		assert.strictEqual(perf[0].failed, 1);
		assert.strictEqual(perf[0].avgMs, 300);
	});
});

describe('routatic: database and sqliteJson', () => {
	it('checks default candidate database paths', () => {
		const candidates = defaultRoutaticDbCandidates();
		assert.ok(Array.isArray(candidates));
		assert.ok(candidates.length > 0);
	});

	it('reads SQLite database with sqliteJson and readRequests using DatabaseSync', async () => {
		// Create a temporary SQLite database file to test real read operations
		const tempDb = path.join(os.tmpdir(), `routatic-test-${Date.now()}.db`);
		try {
			const { DatabaseSync } = require('node:sqlite');
			const db = new DatabaseSync(tempDb);
			db.exec(`
				CREATE TABLE requests (
					id TEXT PRIMARY KEY,
					model TEXT,
					provider TEXT,
					scenario TEXT,
					start_time TEXT,
					duration_ms INTEGER,
					input_tokens INTEGER,
					output_tokens INTEGER,
					streaming INTEGER,
					success INTEGER
				);
				INSERT INTO requests VALUES ('uuid-1', 'kimi-k3', 'routatic', 'chat', '2026-11-14T20:00:00Z', 150, 1000, 500, 1, 1);
				INSERT INTO requests VALUES ('uuid-2', 'minimax-m3', 'routatic', 'code', '2026-11-14T21:00:00Z', 300, 2000, 800, 0, 1);
			`);
			db.close();

			const rows = await readRequests(tempDb);
			assert.strictEqual(rows.length, 2);
			// Ordered by start_time DESC: uuid-2 (21:00) comes before uuid-1 (20:00)
			assert.strictEqual(rows[0].id, 'uuid-2');
			assert.strictEqual(rows[0].model, 'minimax-m3');
			assert.strictEqual(rows[1].id, 'uuid-1');
			assert.strictEqual(rows[1].model, 'kimi-k3');
			assert.strictEqual(rows[1].inputTokens, 1000);
			assert.strictEqual(rows[1].streaming, true);
			assert.strictEqual(rows[1].success, true);

			const customQuery = (await sqliteJson(tempDb, 'SELECT COUNT(*) as count FROM requests')) as Array<{ count: number }>;
			assert.strictEqual(customQuery[0].count, 2);
		} finally {
			if (fs.existsSync(tempDb)) {
				fs.unlinkSync(tempDb);
			}
		}
	});
});
