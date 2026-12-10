import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { discoverAvailableModels, ProjectGraphStore } from '../core/projectGraph';
import { StateStore } from '../core/stateStore';
import type { ProviderState } from '../registry';

describe('projectGraph: relational queries, findings, and recommendations', () => {
	it('tracks findings, regression authors, task tokens, and assistant recommendation', () => {
		const store = new StateStore(':memory:');
		try {
			const graph = new ProjectGraphStore(store);

			graph.addFinding({
				workspace: '/repo',
				agentId: 'claude-1',
				taskId: 'COCRU-42',
				title: 'Auth middleware findings',
				summary: 'Token validation uses HS256 in src/auth.ts',
				files: ['src/auth.ts'],
			});

			const hits = graph.queryContext('HS256', '/repo');
			assert.strictEqual(hits.length, 1);
			assert.strictEqual(hits[0].taskId, 'COCRU-42');

			graph.recordTaskWork({
				taskId: 'COCRU-42',
				agentId: 'codex-2',
				provider: 'codex',
				workspace: '/repo',
				filesModified: ['src/auth.ts', 'src/test/auth.test.ts'],
				testsPassed: false,
				failedTestName: 'auth_token_expiry',
				tokensUsed: 15000,
				estimatedCostUsd: 0.08,
				summary: 'Updated token TTL handling',
			});
			graph.recordTaskWork({
				taskId: 'COCRU-42',
				agentId: 'claude-1',
				provider: 'claude',
				workspace: '/repo',
				filesModified: ['src/auth.ts'],
				testsPassed: true,
				tokensUsed: 8000,
				estimatedCostUsd: 0.04,
				summary: 'Fixed edge case',
			});

			const author = graph.findRegressionAuthor('auth_token_expiry');
			assert.strictEqual(author?.agentId, 'codex-2');

			const usage = graph.getTaskTokenUsage('COCRU-42');
			assert.strictEqual(usage.totalTokens, 23000);
			assert.strictEqual(usage.sessions, 2);
			assert.strictEqual(usage.agents.length, 2);

			const states: ProviderState[] = [
				{
					id: 'claude',
					label: 'Claude',
					detected: true,
					enabled: true,
					active: true,
					error: null,
					snapshot: {
						id: 'claude',
						label: 'Claude',
						windows: [{ key: '5h', label: '5-Hour', scope: 'short', percent: 88, resetsAt: new Date() }],
						stats: [],
						fetchedAt: new Date(),
					},
				},
				{
					id: 'codex',
					label: 'Codex',
					detected: true,
					enabled: true,
					active: true,
					error: null,
					snapshot: {
						id: 'codex',
						label: 'Codex',
						windows: [{ key: '5h', label: '5-Hour', scope: 'short', percent: 15, resetsAt: new Date() }],
						stats: [],
						fetchedAt: new Date(),
					},
				},
			];

			const rec = graph.recommendAssistantForTask(states, []);
			assert.strictEqual(rec.recommendedProvider, 'codex');
			assert.strictEqual(rec.availablePercentRemaining, 85);
		} finally {
			store.close();
		}
	});

	it('discovers connected Codex/Claude models without ChatGPT web leakage and scores capability-aware recommendations', () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocrutv-models-'));
		const codexDir = path.join(tmpDir, '.codex');
		const claudeDir = path.join(tmpDir, '.claude');
		const claudeCatalogDir = path.join(claudeDir, 'cache', 'model-catalog');
		const store = new StateStore(':memory:');
		try {
			fs.mkdirSync(codexDir, { recursive: true });
			fs.mkdirSync(claudeCatalogDir, { recursive: true });

			fs.writeFileSync(
				path.join(codexDir, 'models_cache.json'),
				JSON.stringify({
					models: [
						{ slug: 'gpt-6.1-sol', display_name: 'GPT-6.1-Sol', visibility: 'list', description: 'Frontier coding' },
						{ slug: 'gpt-6-hidden', display_name: 'Hidden', visibility: 'hide' },
					],
				}),
				'utf-8',
			);
			fs.writeFileSync(path.join(codexDir, 'config.toml'), 'model = "gpt-6.1-sol"\n', 'utf-8');

			fs.writeFileSync(
				path.join(claudeCatalogDir, '2026-11.json'),
				JSON.stringify({
					catalog: {
						config: {
							models: [
								{ id: 'claude-opus-5-5', name: 'Opus 5.5', section: 'main' },
								{ id: 'claude-fable-5-1', name: 'Fable 5.1', section: 'overflow' },
							],
						},
					},
				}),
				'utf-8',
			);
			fs.writeFileSync(path.join(claudeDir, 'settings.json'), JSON.stringify({ model: 'opus' }), 'utf-8');

			const states: ProviderState[] = [
				{
					id: 'codex',
					label: 'Codex',
					detected: true,
					enabled: true,
					active: true,
					error: null,
					snapshot: {
						id: 'codex',
						label: 'Codex',
						windows: [
							{
								key: '5h',
								label: '5-Hour',
								scope: 'short',
								percent: 30,
								resetsAt: new Date(Date.now() + 3600_000),
								willExhaustBeforeReset: true,
							},
						],
						stats: [],
						fetchedAt: new Date(),
					},
				},
				{
					id: 'claude',
					label: 'Claude',
					detected: true,
					enabled: true,
					active: true,
					error: null,
					snapshot: {
						id: 'claude',
						label: 'Claude',
						windows: [
							{
								key: '5h',
								label: '5-Hour',
								scope: 'short',
								percent: 25,
								resetsAt: new Date(Date.now() + 3600_000),
								willExhaustBeforeReset: false,
							},
						],
						stats: [],
						fetchedAt: new Date(),
					},
				},
			];

			const discovered = discoverAvailableModels({
				homeDir: tmpDir,
				claudeDir,
				codexDir,
				providerStates: states,
				configuredMappings: [{ claudeModel: 'claude-opus-5-5', openCodeModel: 'gpt-6.1-sol' }],
				catalogModelIds: ['gemini-3-pro'],
			});

			const codexModel = discovered.find((m) => m.id === 'gpt-6.1-sol');
			assert.ok(codexModel);
			assert.strictEqual(codexModel.availability, 'connected');
			assert.strictEqual(codexModel.isDefault, true);
			assert.ok(codexModel.compatibility.includes('codex'));

			// Hidden Codex slugs and unrelated ChatGPT web names must not be synthesized for Codex CLI
			assert.strictEqual(discovered.some((m) => m.id === 'gpt-6-hidden'), false);
			assert.strictEqual(discovered.some((m) => m.id === 'o3' || m.id === 'o4-mini' || m.id === 'gpt-5.4'), false);

			const opusModel = discovered.find((m) => m.id === 'claude-opus-5-5');
			assert.strictEqual(opusModel?.availability, 'connected');
			assert.strictEqual(opusModel?.isDefault, true);

			const catalogOnly = discovered.find((m) => m.id === 'gemini-3-pro');
			assert.strictEqual(catalogOnly?.availability, 'catalog');

			// Recommender penalizes codex (willExhaustBeforeReset + busy agent) and picks claude
			const graph = new ProjectGraphStore(store);
			const rec = graph.recommendAssistantForTask(
				states,
				[
					{
						id: 'busy-codex',
						name: 'Codex CLI',
						provider: 'codex',
						source: 'hook',
						workspace: tmpDir,
						cwd: tmpDir,
						status: 'executing_tool',
						currentTask: 'Edits',
						tokensUsed: 0,
						startedAt: Date.now(),
						updatedAt: Date.now(),
					},
				],
				discovered,
			);
			assert.strictEqual(rec.recommendedProvider, 'claude');
			assert.ok(rec.reason.includes('claude-opus-5-5') || rec.reason.includes('75.0%'));
		} finally {
			store.close();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
