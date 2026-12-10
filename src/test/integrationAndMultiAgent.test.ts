import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import { execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runCli } from '../cli';
import { AgentCoordinator } from '../core/agentCoordinator';
import {
	applyIntegration,
	extractTargetPathsFromHookInput,
	planIntegration,
	rollbackIntegration,
	runDoctor,
} from '../core/integrationManager';
import { CocrutvCore } from '../core/daemon';
import { DEFAULT_CORE_CONFIG } from '../core/config';
import { SessionLockEngine } from '../core/lockEngine';
import { StateStore } from '../core/stateStore';

describe('integrationManager & multi-agent workflows', () => {
	it('extracts target file paths from Claude Edit/MultiEdit and Codex apply_patch payloads', () => {
		const single = extractTargetPathsFromHookInput('Edit', { file_path: 'src/index.ts' });
		assert.deepStrictEqual(single, ['src/index.ts']);

		const multiEdit = extractTargetPathsFromHookInput('MultiEdit', {
			file_path: 'src/a.ts',
			edits: [{ file_path: 'src/b.ts' }, { path: 'src/a.ts' }],
		});
		assert.deepStrictEqual(multiEdit, ['src/a.ts', 'src/b.ts']);

		const patchPayload = [
			'*** Begin Patch',
			'*** Update File: src/shared.ts',
			'@@ -1 +1 @@',
			'-old',
			'+new',
			'*** Add File: src/codex-new.ts',
			'+export const added = true;',
			'*** Delete File: src/obsolete.ts',
			'*** End Patch',
		].join('\n');
		const fromPatch = extractTargetPathsFromHookInput('apply_patch', { input: patchPayload });
		assert.deepStrictEqual(fromPatch, ['src/shared.ts', 'src/codex-new.ts', 'src/obsolete.ts']);
	});

	it('merges non-destructively with dry-run, backup, idempotence & exact rollback', () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocrutv-integ-'));
		const claudeDir = path.join(tmpDir, 'claude');
		const claudeJsonPath = path.join(tmpDir, '.claude.json');
		const codexDir = path.join(tmpDir, 'codex');
		const backupRoot = path.join(tmpDir, 'backups');
		const repoDir = path.join(tmpDir, 'repo');

		fs.mkdirSync(claudeDir, { recursive: true });
		fs.mkdirSync(codexDir, { recursive: true });
		fs.mkdirSync(repoDir, { recursive: true });

		const origClaudeSettings = JSON.stringify(
			{ model: 'sonnet', theme: 'dark' },
			null,
			2,
		);
		const origClaudeJson = JSON.stringify(
			{ mcpServers: { rea: { command: 'npx', args: ['-y', 'rea-mcp'] } } },
			null,
			2,
		);
		const origCodexHooks = JSON.stringify(
			{
				hooks: {
					PreToolUse: [
						{ matcher: 'Bash', hooks: [{ type: 'command', command: 'rtk hook codex' }] },
					],
				},
			},
			null,
			2,
		);
		const origCodexToml = [
			'[mcp_servers.rea]',
			'command = "npx"',
			'args = ["-y", "rea-mcp"]',
			'',
		].join('\n');

		fs.writeFileSync(path.join(claudeDir, 'settings.json'), origClaudeSettings, 'utf-8');
		fs.writeFileSync(claudeJsonPath, origClaudeJson, 'utf-8');
		fs.writeFileSync(path.join(codexDir, 'hooks.json'), origCodexHooks, 'utf-8');
		fs.writeFileSync(path.join(codexDir, 'config.toml'), origCodexToml, 'utf-8');

		try {
			// Dry-run plan must preserve existing hooks & MCP servers and make zero disk writes
			const globalPlan = planIntegration({
				scope: 'global',
				workspaceRoot: repoDir,
				claudeDir,
				claudeJsonPath,
				codexDir,
				cliScriptPath: path.join(repoDir, 'dist', 'cli.js'),
				mcpScriptPath: path.join(repoDir, 'dist', 'mcp-server.js'),
			});
			assert.strictEqual(globalPlan.files.length, 4);
			assert.ok(globalPlan.files.every((f) => f.changed));
			assert.strictEqual(fs.readFileSync(path.join(codexDir, 'hooks.json'), 'utf-8'), origCodexHooks);

			const codexHooksAfter = JSON.parse(
				globalPlan.files.find((f) => f.label === 'Codex CLI Hooks')!.afterContent,
			) as { hooks: { PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string }> }> } };
			assert.strictEqual(codexHooksAfter.hooks.PreToolUse.length, 2);
			assert.strictEqual(codexHooksAfter.hooks.PreToolUse[0].hooks[0].command, 'rtk hook codex');

			// Apply + Backup
			const applied = applyIntegration(globalPlan, backupRoot);
			assert.ok(applied.backupId);
			assert.strictEqual(applied.appliedFiles.length, 4);
			assert.ok(fs.readFileSync(path.join(codexDir, 'config.toml'), 'utf-8').includes('[mcp_servers.rea]'));
			assert.ok(fs.readFileSync(path.join(codexDir, 'config.toml'), 'utf-8').includes('[mcp_servers.cocrutv]'));
			assert.strictEqual(
				JSON.parse(fs.readFileSync(claudeJsonPath, 'utf-8')).mcpServers.rea.command,
				'npx',
			);

			// Re-planning should be idempotent (0 changed files)
			const secondPlan = planIntegration({
				scope: 'global',
				workspaceRoot: repoDir,
				claudeDir,
				claudeJsonPath,
				codexDir,
				cliScriptPath: path.join(repoDir, 'dist', 'cli.js'),
				mcpScriptPath: path.join(repoDir, 'dist', 'mcp-server.js'),
			});
			assert.ok(secondPlan.files.every((f) => !f.changed));

			// Rollback restores original files verbatim
			const rolled = rollbackIntegration(backupRoot);
			assert.strictEqual(rolled.backupId, applied.backupId);
			assert.strictEqual(fs.readFileSync(path.join(claudeDir, 'settings.json'), 'utf-8'), origClaudeSettings);
			assert.strictEqual(fs.readFileSync(claudeJsonPath, 'utf-8'), origClaudeJson);
			assert.strictEqual(fs.readFileSync(path.join(codexDir, 'hooks.json'), 'utf-8'), origCodexHooks);
			assert.strictEqual(fs.readFileSync(path.join(codexDir, 'config.toml'), 'utf-8'), origCodexToml);

			// Workspace apply + rollback removes newly created files cleanly
			const wsPlan = planIntegration({ scope: 'workspace', workspaceRoot: repoDir });
			const wsApplied = applyIntegration(wsPlan, backupRoot);
			assert.ok(fs.existsSync(path.join(repoDir, '.mcp.json')));
			assert.ok(fs.existsSync(path.join(repoDir, '.codex', 'hooks.json')));
			const wsRolled = rollbackIntegration(backupRoot, wsApplied.backupId!);
			assert.strictEqual(wsRolled.removedFiles.length, 4);
			assert.strictEqual(fs.existsSync(path.join(repoDir, '.mcp.json')), false);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it('simulates multi-agent overlapping file workflow, Codex apply_patch conflict & interruption recovery', async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocrutv-multi-'));
		const repoDir = path.join(tmpDir, 'repo');
		const dbPath = path.join(tmpDir, 'state.db');
		const backupDir = path.join(tmpDir, 'backups');
		fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
		fs.writeFileSync(path.join(repoDir, 'src', 'shared.ts'), 'export const v = 1;\n', 'utf-8');
		fs.writeFileSync(path.join(repoDir, 'src', 'codex-only.ts'), 'export const c = 1;\n', 'utf-8');

		execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });

		try {
			// Apply workspace integration with backup via CLI
			const applyExit = await runCli([
				'integrate',
				'--scope',
				'workspace',
				'--apply',
				'--workspace',
				repoDir,
				'--backup-dir',
				backupDir,
				'--db',
				dbPath,
			]);
			assert.strictEqual(applyExit, 0);
			assert.ok(fs.existsSync(path.join(repoDir, '.claude', 'settings.json')));
			assert.ok(fs.existsSync(path.join(repoDir, '.codex', 'hooks.json')));

			// Refuse global apply without --yes in non-TTY environment
			const globalRefused = await runCli([
				'integrate',
				'--scope',
				'global',
				'--apply',
				'--workspace',
				repoDir,
				'--backup-dir',
				backupDir,
				'--db',
				dbPath,
			]);
			assert.strictEqual(globalRefused, 1);

			// Agent 1 (Claude Code) acquires src/shared.ts via Edit hook
			const agent1Edit = JSON.stringify({
				session_id: 'claude-agent-1',
				cwd: repoDir,
				tool_name: 'Edit',
				tool_input: { file_path: path.join(repoDir, 'src', 'shared.ts') },
			});
			const exit1 = await runCli(
				['hooks', 'pre-tool', '--db', dbPath, '--workspace', repoDir, '--immediate'],
				{ stdinText: agent1Edit },
			);
			assert.strictEqual(exit1, 0);

			// Agent 2 (Codex CLI apply_patch touching BOTH src/shared.ts and src/codex-only.ts) MUST be blocked atomically!
			const codexPatch = JSON.stringify({
				session_id: 'codex-agent-2',
				cwd: repoDir,
				tool_name: 'apply_patch',
				tool_input: {
					input: [
						'*** Begin Patch',
						'*** Update File: src/shared.ts',
						'@@ -1 +1 @@',
						'-export const v = 1;',
						'+export const v = 2;',
						'*** Update File: src/codex-only.ts',
						'@@ -1 +1 @@',
						'-export const c = 1;',
						'+export const c = 2;',
						'*** End Patch',
					].join('\n'),
				},
			});
			const blockedExit = await runCli(
				['hooks', 'pre-tool', '--db', dbPath, '--workspace', repoDir, '--immediate'],
				{ stdinText: codexPatch },
			);
			assert.strictEqual(blockedExit, 2);

			// Verify src/codex-only.ts was NOT left locked after atomic conflict rejection
			const verifyStore = new CocrutvCore({ dbPath });
			try {
				assert.strictEqual(verifyStore.locks.listActiveLocks().length, 1);
				assert.strictEqual(
					verifyStore.locks.checkWriteAccess('src/codex-only.ts', 'claude-agent-1', undefined, repoDir).allowed,
					true,
				);
			} finally {
				verifyStore.dispose();
			}

			// Agent 1 finishes & releases src/shared.ts
			const relExit = await runCli(
				['hooks', 'post-tool', '--release', '--db', dbPath, '--workspace', repoDir],
				{ stdinText: agent1Edit },
			);
			assert.strictEqual(relExit, 0);

			// Agent 2 retries apply_patch and acquires BOTH files cleanly
			const codexOkExit = await runCli(
				['hooks', 'pre-tool', '--db', dbPath, '--workspace', repoDir, '--immediate'],
				{ stdinText: codexPatch },
			);
			assert.strictEqual(codexOkExit, 0);

			// Simulate interruption/crash recovery: force-stop Agent 2 releases its held locks
			const stopExit = await runCli([
				'agents',
				'stop',
				'codex-agent-2',
				'--db',
				dbPath,
				'--workspace',
				repoDir,
			]);
			assert.strictEqual(stopExit, 0);

			// Verify Agent 1 can acquire src/shared.ts again after Agent 2 interruption recovery
			const resumeExit = await runCli(
				['hooks', 'pre-tool', '--db', dbPath, '--workspace', repoDir, '--immediate'],
				{ stdinText: agent1Edit },
			);
			assert.strictEqual(resumeExit, 0);

			// Doctor runs cleanly on isolated db & workspace
			const docCore = new CocrutvCore({
				dbPath,
				getConfig: () => ({
					...DEFAULT_CORE_CONFIG,
					workspaceRoot: repoDir,
					desktopNotifications: false,
				}),
			});
			try {
				const report = await runDoctor(docCore, { workspaceRoot: repoDir, backupRoot: backupDir });
				assert.ok(report.checks.some((c) => c.id === 'integration-workspace' && c.status === 'pass'));
			} finally {
				docCore.dispose();
			}

			// Rollback cleans workspace configs
			const rollbackExit = await runCli([
				'integrate',
				'--rollback',
				'--backup-dir',
				backupDir,
				'--db',
				dbPath,
			]);
			assert.strictEqual(rollbackExit, 0);
			assert.strictEqual(fs.existsSync(path.join(repoDir, '.claude', 'settings.json')), false);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it('prevents stopAgent from killing external OS PIDs when source is not process', () => {
		const store = new StateStore(':memory:');
		const locks = new SessionLockEngine({ store, debounceMinMs: 1, debounceMaxMs: 2 });
		const coordinator = new AgentCoordinator({ store, lockEngine: locks });
		const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], {
			stdio: 'ignore',
			windowsHide: true,
		});
		try {
			assert.ok(sleeper.pid);
			coordinator.registerOrUpdateAgent({
				id: 'ext-daemon-agent',
				name: 'External Agent',
				source: 'daemon',
				pid: sleeper.pid,
				status: 'executing_tool',
			});
			coordinator.stopAgent('ext-daemon-agent');
			// Must STILL be alive because source !== 'process'
			assert.doesNotThrow(() => process.kill(sleeper.pid!, 0));
		} finally {
			try {
				sleeper.kill('SIGTERM');
			} catch {
				/* ignore */
			}
			store.close();
		}
	});
});
