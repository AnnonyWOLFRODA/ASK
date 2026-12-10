import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { askHomeDir, DEFAULT_CORE_CONFIG, loadCoreConfig, migrateLegacyHomeDir } from '../core/config';
import { CocrutvCore } from '../core/daemon';
import { applyIntegration, planIntegration, rollbackIntegration } from '../core/integrationManager';
import { ADAPTER_SECURITY_PROFILES, DEFAULT_ASK_POLICY } from '../core/policyConfig';
import { AntigravityCliAdapter } from '../core/providerAdapters';
import { parseAntigravityUsageJson } from '../providers/antigravity';

describe('COCRUTV -> ASK migration, invisible compatibility aliases & Antigravity provider', () => {
	it('migrates legacy ~/.cocrutv to ~/.ask safely, non-destructively, and idempotently', () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-home-mig-'));
		const legacyDir = path.join(tmpRoot, '.cocrutv');
		const targetDir = path.join(tmpRoot, '.ask');
		fs.mkdirSync(path.join(legacyDir, 'backups', 'b1'), { recursive: true });
		fs.mkdirSync(path.join(legacyDir, 'bin'), { recursive: true });

		fs.writeFileSync(path.join(legacyDir, 'state.db'), 'SQLITE-PAYLOAD-V4', 'utf-8');
		fs.writeFileSync(
			path.join(legacyDir, 'ask.config.json'),
			JSON.stringify({ schemaVersion: 2, activeProfile: 'orchestration' }, null, 2),
			'utf-8',
		);
		fs.writeFileSync(path.join(legacyDir, 'backups', 'b1', 'manifest.json'), '{"backupId":"b1"}', 'utf-8');
		// Ephemeral files that MUST NOT be migrated blindly
		fs.writeFileSync(path.join(legacyDir, 'daemon-admin.token'), 'old-ephemeral-token', 'utf-8');
		fs.writeFileSync(path.join(legacyDir, 'bin', 'ask.cjs'), '// old shim', 'utf-8');

		try {
			// 1. Dry-run makes zero filesystem mutations
			const dry = migrateLegacyHomeDir({ legacyDir, targetDir, dryRun: true });
			assert.strictEqual(dry.status, 'dry_run');
			assert.ok(dry.copiedFiles.includes('state.db'));
			assert.ok(dry.copiedFiles.includes('ask.config.json'));
			assert.ok(dry.skippedFiles.includes('daemon-admin.token'));
			assert.ok(dry.skippedFiles.includes('bin'));
			assert.strictEqual(fs.existsSync(targetDir), false);

			// 2. Real migration copies state, policies & backups while preserving legacyDir untouched
			const mig = migrateLegacyHomeDir({ legacyDir, targetDir });
			assert.strictEqual(mig.status, 'migrated');
			assert.strictEqual(fs.readFileSync(path.join(targetDir, 'state.db'), 'utf-8'), 'SQLITE-PAYLOAD-V4');
			assert.strictEqual(
				fs.readFileSync(path.join(targetDir, 'backups', 'b1', 'manifest.json'), 'utf-8'),
				'{"backupId":"b1"}',
			);
			assert.strictEqual(fs.existsSync(path.join(targetDir, 'daemon-admin.token')), false);
			assert.strictEqual(fs.existsSync(path.join(targetDir, '.migrated-from-cocrutv')), true);
			// Rollback safety: legacy directory untouched
			assert.strictEqual(fs.readFileSync(path.join(legacyDir, 'state.db'), 'utf-8'), 'SQLITE-PAYLOAD-V4');

			// 3. Idempotency: user modifies target config, second run returns already_migrated and NEVER overwrites
			fs.writeFileSync(path.join(targetDir, 'ask.config.json'), '{"customUserEdit":true}', 'utf-8');
			const second = migrateLegacyHomeDir({ legacyDir, targetDir });
			assert.strictEqual(second.status, 'already_migrated');
			assert.strictEqual(
				fs.readFileSync(path.join(targetDir, 'ask.config.json'), 'utf-8'),
				'{"customUserEdit":true}',
			);
		} finally {
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it('honors canonical ASK_* env vars with silent COCRUTV_* fallback', () => {
		const prevAskHome = process.env.ASK_HOME;
		const prevLegacyHome = process.env.COCRUTV_HOME;
		const prevAskPort = process.env.ASK_DAEMON_PORT;
		const prevLegacyPort = process.env.COCRUTV_DAEMON_PORT;
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-env-'));

		try {
			delete process.env.ASK_HOME;
			process.env.COCRUTV_HOME = path.join(tmpDir, 'legacy-env');
			delete process.env.ASK_DAEMON_PORT;
			process.env.COCRUTV_DAEMON_PORT = '5151';

			assert.strictEqual(askHomeDir(), path.join(tmpDir, 'legacy-env'));
			assert.strictEqual(loadCoreConfig(tmpDir).daemonPort, 5151);

			// Canonical ASK_* always takes precedence over COCRUTV_*
			process.env.ASK_HOME = path.join(tmpDir, 'canonical-env');
			process.env.ASK_DAEMON_PORT = '5252';
			assert.strictEqual(askHomeDir(), path.join(tmpDir, 'canonical-env'));
			assert.strictEqual(loadCoreConfig(tmpDir).daemonPort, 5252);
		} finally {
			if (prevAskHome === undefined) {
				delete process.env.ASK_HOME;
			} else {
				process.env.ASK_HOME = prevAskHome;
			}
			if (prevLegacyHome === undefined) {
				delete process.env.COCRUTV_HOME;
			} else {
				process.env.COCRUTV_HOME = prevLegacyHome;
			}
			if (prevAskPort === undefined) {
				delete process.env.ASK_DAEMON_PORT;
			} else {
				process.env.ASK_DAEMON_PORT = prevAskPort;
			}
			if (prevLegacyPort === undefined) {
				delete process.env.COCRUTV_DAEMON_PORT;
			} else {
				process.env.COCRUTV_DAEMON_PORT = prevLegacyPort;
			}
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it('upgrades legacy cocrutv MCP entries cleanly to ask with exact rollback', () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-mcp-upgrade-'));
		const claudeJson = path.join(tmpDir, '.claude.json');
		const codexDir = path.join(tmpDir, '.codex');
		const claudeDir = path.join(tmpDir, '.claude');
		const backupRoot = path.join(tmpDir, 'backups');
		fs.mkdirSync(codexDir, { recursive: true });
		fs.mkdirSync(claudeDir, { recursive: true });

		const origClaudeJson = JSON.stringify(
			{
				mcpServers: {
					cocrutv: { command: 'node', args: ['/old/mcp-server.js'] },
					rea: { command: 'npx', args: ['-y', 'rea-mcp'] },
				},
			},
			null,
			2,
		);
		const origCodexToml = [
			'# BEGIN COCRUTV MCP',
			'[mcp_servers.cocrutv]',
			'command = "node"',
			'args = ["/old/mcp-server.js"]',
			'# END COCRUTV MCP',
			'',
		].join('\n');
		fs.writeFileSync(claudeJson, origClaudeJson, 'utf-8');
		fs.writeFileSync(path.join(codexDir, 'config.toml'), origCodexToml, 'utf-8');

		try {
			const plan = planIntegration({
				scope: 'global',
				workspaceRoot: tmpDir,
				claudeDir,
				claudeJsonPath: claudeJson,
				codexDir,
				cliScriptPath: path.join(tmpDir, 'dist', 'cli.js'),
				mcpScriptPath: path.join(tmpDir, 'dist', 'mcp-server.js'),
			});
			const applied = applyIntegration(plan, backupRoot);
			assert.ok(applied.backupId);

			const upgradedJson = JSON.parse(fs.readFileSync(claudeJson, 'utf-8')) as {
				mcpServers: Record<string, unknown>;
			};
			assert.ok(upgradedJson.mcpServers.ask, 'Canonical ask MCP server should be written');
			assert.strictEqual(upgradedJson.mcpServers.cocrutv, undefined, 'Legacy cocrutv MCP key should be replaced');
			assert.ok(upgradedJson.mcpServers.rea, 'Unrelated user MCP servers must be preserved');

			const upgradedToml = fs.readFileSync(path.join(codexDir, 'config.toml'), 'utf-8');
			assert.ok(upgradedToml.includes('# BEGIN ASK MCP'));
			assert.ok(upgradedToml.includes('[mcp_servers.ask]'));
			assert.strictEqual(upgradedToml.includes('[mcp_servers.cocrutv]'), false);

			// Rollback restores exact pre-upgrade legacy files
			rollbackIntegration(backupRoot, applied.backupId!);
			assert.strictEqual(fs.readFileSync(claudeJson, 'utf-8'), origClaudeJson);
			assert.strictEqual(fs.readFileSync(path.join(codexDir, 'config.toml'), 'utf-8'), origCodexToml);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it('exposes ONLY canonical ask-mcp tools/resources while accepting invisible legacy cocrutv aliases', async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-mcp-alias-'));
		const core = new CocrutvCore({
			dbPath: ':memory:',
			getConfig: () => ({
				...DEFAULT_CORE_CONFIG,
				workspaceRoot: tmpDir,
				desktopNotifications: false,
			}),
		});
		try {
			const init = await core.mcp.handleRequest({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
			const serverInfo = (init?.result as { serverInfo?: { name?: string } })?.serverInfo;
			assert.strictEqual(serverInfo?.name, 'ask-mcp');

			const resList = await core.mcp.handleRequest({ jsonrpc: '2.0', id: 2, method: 'resources/list' });
			const resources = (resList?.result as { resources: Array<{ uri: string }> }).resources;
			assert.ok(resources.every((r) => r.uri.startsWith('ask://')));
			assert.ok(resources.some((r) => r.uri === 'ask://decisions/audit'));

			// Legacy invisible alias call still succeeds
			const legacyQuotaCall = await core.mcp.handleRequest({
				jsonrpc: '2.0',
				id: 3,
				method: 'tools/call',
				params: { name: 'cocrutv_get_quotas', arguments: {} },
			});
			assert.notStrictEqual((legacyQuotaCall?.result as { isError?: boolean })?.isError, true);
		} finally {
			core.dispose();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it('parses real `agy usage --json` output into verified QuotaWindows and exposes honest AntigravityCliAdapter profile', () => {
		// Exact empirical payload captured from `agy usage --json` (v1.5.28 in WSL)
		const realPayload = JSON.stringify({
			conversation_id: '',
			status: 'SUCCESS',
			command: {
				name: 'usage',
				data: {
					groups: [
						{
							name: 'Gemini Models',
							buckets: [
								{
									id: 'gemini-weekly',
									name: 'Weekly Limit Remaining',
									window: 'weekly',
									remaining_fraction: 0.572177,
									reset_time: '2026-12-15T09:08:23Z',
								},
								{
									id: 'gemini-5h',
									name: 'Five Hour Limit Remaining',
									window: '5h',
									remaining_fraction: 0.848992,
									reset_time: '2026-12-10T23:55:50Z',
								},
							],
						},
						{
							name: 'Claude and GPT models',
							buckets: [
								{
									id: '3p-weekly',
									name: 'Weekly Limit Remaining',
									window: 'weekly',
									remaining_fraction: 0.5,
									reset_time: '2026-12-17T17:28:22Z',
								},
								{
									id: '3p-5h',
									name: 'Five Hour Limit Remaining',
									window: '5h',
									remaining_fraction: 0,
									reset_time: '2026-12-10T22:28:22Z',
								},
							],
						},
					],
				},
			},
		});

		const parsed = parseAntigravityUsageJson(realPayload);
		assert.strictEqual(parsed.error, undefined);
		assert.strictEqual(parsed.windows.length, 4);

		const gem5h = parsed.windows.find((w) => w.scope === 'short' && !w.secondary);
		assert.ok(gem5h, 'Primary Gemini 5h window should be present');
		assert.strictEqual(gem5h.confidence, 'verified');
		assert.ok(Math.abs(gem5h.percent - 15.1) < 0.2, `Expected ~15.1% used, got ${gem5h.percent}`);

		const gemWeekly = parsed.windows.find((w) => w.scope === 'long' && !w.secondary);
		assert.ok(gemWeekly, 'Primary Gemini weekly window should be present');
		assert.strictEqual(gemWeekly.confidence, 'verified');
		assert.ok(Math.abs(gemWeekly.percent - 42.8) < 0.2, `Expected ~42.8% used, got ${gemWeekly.percent}`);

		const secondaryWindows = parsed.windows.filter((w) => w.secondary);
		assert.strictEqual(secondaryWindows.length, 2, '3P Claude/GPT pool windows should be marked secondary');

		// Honest security profile check
		const profile = ADAPTER_SECURITY_PROFILES['antigravity-cli'];
		assert.ok(profile, 'antigravity-cli security profile must exist');
		assert.ok(profile.preExecutionEnforced.some((s) => s.includes('--mode plan')));
		assert.ok(profile.preExecutionEnforced.some((s) => s.includes('--sandbox')));
		assert.ok(profile.nonEnforceableLimits.length >= 1);

		// Adapter instance & default policy catalog entry
		const adapter = new AntigravityCliAdapter();
		assert.strictEqual(adapter.engineId, 'antigravity-cli');
		assert.strictEqual(adapter.provider, 'google');
		assert.ok(DEFAULT_ASK_POLICY.engines['antigravity-cli']);
	});
});
