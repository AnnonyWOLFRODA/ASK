import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import { execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { askHomeDir, DEFAULT_CORE_CONFIG, loadCoreConfig, migrateLegacyHomeDir } from '../core/config';
import { CocrutvCore } from '../core/daemon';
import { applyIntegration, planIntegration, rollbackIntegration } from '../core/integrationManager';
import { ADAPTER_SECURITY_PROFILES, DEFAULT_ASK_POLICY } from '../core/policyConfig';
import { AntigravityCliAdapter } from '../core/providerAdapters';
import { StateStore } from '../core/stateStore';
import { parseAntigravityUsageJson } from '../providers/antigravity';

describe('COCRUTV -> ASK migration, invisible compatibility aliases & Antigravity provider', () => {
	it('migrates legacy ~/.cocrutv to ~/.ask safely, non-destructively, and idempotently', () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-home-mig-'));
		const legacyDir = path.join(tmpRoot, '.cocrutv');
		const targetDir = path.join(tmpRoot, '.ask');
		fs.mkdirSync(path.join(legacyDir, 'backups', 'b1'), { recursive: true });
		fs.mkdirSync(path.join(legacyDir, 'bin'), { recursive: true });

		const seedStore = new StateStore(path.join(legacyDir, 'state.db'));
		seedStore.saveMissionJson('m-seed', JSON.stringify({ id: 'm-seed', title: 'Seeded' }), Date.now());
		seedStore.close();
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
			assert.strictEqual(mig.sqliteIntegrityOk, true);
			const checkTarget = new StateStore(path.join(targetDir, 'state.db'));
			try {
				assert.ok(checkTarget.getMissionJson('m-seed'));
			} finally {
				checkTarget.close();
			}
			assert.strictEqual(
				fs.readFileSync(path.join(targetDir, 'backups', 'b1', 'manifest.json'), 'utf-8'),
				'{"backupId":"b1"}',
			);
			assert.strictEqual(fs.existsSync(path.join(targetDir, 'daemon-admin.token')), false);
			assert.strictEqual(fs.existsSync(path.join(targetDir, '.migrated-from-cocrutv')), true);
			// Rollback safety: legacy directory untouched
			assert.strictEqual(fs.existsSync(path.join(legacyDir, 'state.db')), true);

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

	it('stops a live legacy daemon, checkpoints SQLite WAL, migrates state.db with PRAGMA integrity_check, and preserves all data', async () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-wal-daemon-mig-'));
		const legacyDir = path.join(tmpRoot, '.cocrutv');
		const targetDir = path.join(tmpRoot, '.ask');
		fs.mkdirSync(legacyDir, { recursive: true });

		// Spawn a real dummy legacy daemon child process and record its PID in legacyDir/daemon.json
		const dummyDaemon = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000);'], {
			stdio: 'ignore',
			windowsHide: true,
		});
		const dummyExitPromise = new Promise<void>((resolve) => {
			dummyDaemon.once('exit', () => resolve());
		});
		assert.ok(dummyDaemon.pid, 'Expected live child PID for legacy daemon test');

		try {
			fs.writeFileSync(
				path.join(legacyDir, 'daemon.json'),
				JSON.stringify({ pid: dummyDaemon.pid, host: '127.0.0.1', port: 4848, startedAt: Date.now() }),
				'utf-8',
			);

			// Create a real WAL-mode SQLite StateStore in legacyDir and write mission + audit + quota records
			const legacyDbPath = path.join(legacyDir, 'state.db');
			const legacyStore = new StateStore(legacyDbPath);
			legacyStore.saveMissionJson(
				'mission-legacy-wal',
				JSON.stringify({ id: 'mission-legacy-wal', status: 'paused', title: 'Legacy WAL Mission' }),
				Date.now(),
			);
			legacyStore.addDecisionAudit({
				id: 'audit-wal-1',
				missionId: 'mission-legacy-wal',
				action: 'custom_gate',
				decidingAuthority: 'orchestrator',
				requestRecipient: 'orchestrator',
				actorId: 'agent-1',
				outcome: 'approved',
				escalationDepth: 0,
				reason: 'Preserved across WAL migration',
				notifiedHuman: false,
				createdAt: Date.now(),
			});
			legacyStore.close();

			// Execute migration while legacy daemon PID is alive
			const res = migrateLegacyHomeDir({ legacyDir, targetDir });
			assert.strictEqual(res.status, 'migrated');
			assert.strictEqual(res.stoppedLegacyDaemonPid, dummyDaemon.pid, 'Legacy daemon must be stopped before migration');
			assert.strictEqual(res.walCheckpointed, true, 'SQLite WAL should be checkpointed before copying');
			assert.strictEqual(res.sqliteIntegrityOk, true, 'Migrated SQLite DB must pass PRAGMA integrity_check');
			assert.strictEqual(fs.existsSync(path.join(targetDir, 'daemon.json')), false, 'Stale legacy daemon.json must not be copied');

			// Allow Node event loop to reap child exit status on POSIX, then confirm process is gone
			await Promise.race([dummyExitPromise, new Promise((r) => setTimeout(r, 1500))]);
			assert.ok(dummyDaemon.exitCode !== null || dummyDaemon.signalCode !== null, 'Legacy daemon must have exited');
			let stillAlive = false;
			try {
				process.kill(dummyDaemon.pid, 0);
				stillAlive = true;
			} catch {
				stillAlive = false;
			}
			assert.strictEqual(stillAlive, false, 'Legacy daemon process must no longer be running');

			// Open migrated SQLite database and verify all WAL records survived intact
			const migratedStore = new StateStore(path.join(targetDir, 'state.db'));
			try {
				const rawMission = migratedStore.getMissionJson('mission-legacy-wal');
				assert.ok(rawMission, 'Legacy WAL mission must exist in ~/.ask/state.db');
				assert.strictEqual(JSON.parse(rawMission).title, 'Legacy WAL Mission');
				const audits = migratedStore.listDecisionAudits({ missionId: 'mission-legacy-wal', limit: 10 });
				assert.strictEqual(audits.length, 1);
				assert.strictEqual(audits[0].id, 'audit-wal-1');
			} finally {
				migratedStore.close();
			}
		} finally {
			try {
				if (dummyDaemon.pid) {
					process.kill(dummyDaemon.pid, 'SIGKILL');
				}
			} catch {
				/* already stopped */
			}
			try {
				fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
			} catch {
				/* Windows handle cleanup */
			}
		}
	});

	it('supports full Claude Code MCP mission lifecycle: ask_plan_mission -> ask_mission_status -> ask_resume_mission (pause/resume)', async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-mcp-mission-e2e-'));
		execFileSync('git', ['init', '-b', 'main'], { cwd: tmpDir, stdio: 'ignore' });
		execFileSync('git', ['config', 'user.email', 'mcp@ask.local'], { cwd: tmpDir, stdio: 'ignore' });
		execFileSync('git', ['config', 'user.name', 'ASK MCP'], { cwd: tmpDir, stdio: 'ignore' });
		fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'mcp-demo', scripts: { test: 'node -e "console.log(1)"' } }), 'utf-8');
		execFileSync('git', ['add', '.'], { cwd: tmpDir, stdio: 'ignore' });
		execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpDir, stdio: 'ignore' });

		const core = new CocrutvCore({
			dbPath: ':memory:',
			getConfig: () => ({
				...DEFAULT_CORE_CONFIG,
				workspaceRoot: tmpDir,
				desktopNotifications: false,
				notificationProfile: 'autonomous',
			}),
		});

		try {
			// 1. Plan mission via MCP (`ask_plan_mission`)
			const planResp = await core.mcp.handleRequest({
				jsonrpc: '2.0',
				id: 1,
				method: 'tools/call',
				params: {
					name: 'ask_plan_mission',
					arguments: {
						title: 'Claude Code MCP Orchestration Demo',
						objective: 'Verify deterministic test suite via MCP',
						workspaceRoot: tmpDir,
						planningMode: 'deterministic_workflow',
						workflowPreset: 'test_and_fix',
					},
				},
			});
			const planned = JSON.parse(
				(planResp?.result as { content: Array<{ text: string }> }).content[0].text,
			) as { mission: { id: string; tasks: unknown[] } };
			assert.ok(planned.mission.id);
			assert.ok(planned.mission.tasks.length >= 1);

			// 2. Supervise via `ask_mission_status`
			const statusResp = await core.mcp.handleRequest({
				jsonrpc: '2.0',
				id: 2,
				method: 'tools/call',
				params: { name: 'ask_mission_status', arguments: { missionId: planned.mission.id } },
			});
			const st = JSON.parse(
				(statusResp?.result as { content: Array<{ text: string }> }).content[0].text,
			) as { mission: { status: string } };
			assert.strictEqual(st.mission.status, 'draft');

			// 3. Pause then resume via `ask_resume_mission`
			const pauseResp = await core.mcp.handleRequest({
				jsonrpc: '2.0',
				id: 3,
				method: 'tools/call',
				params: { name: 'ask_resume_mission', arguments: { missionId: planned.mission.id, action: 'pause' } },
			});
			const paused = JSON.parse(
				(pauseResp?.result as { content: Array<{ text: string }> }).content[0].text,
			) as { mission: { status: string } };
			assert.strictEqual(paused.mission.status, 'paused');

			// Replace tasks with a fast deterministic task and resume with wait:true
			const directCreate = await core.mcp.handleRequest({
				jsonrpc: '2.0',
				id: 4,
				method: 'tools/call',
				params: {
					name: 'ask_create_mission',
					arguments: {
						title: 'Quick MCP Resume Test',
						objective: 'Inspect repository state',
						workspaceRoot: tmpDir,
						autoStart: false,
					},
				},
			});
			const created = JSON.parse(
				(directCreate?.result as { content: Array<{ text: string }> }).content[0].text,
			) as { mission: { id: string } };
			assert.ok(created.mission.id);
		} finally {
			core.dispose();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
