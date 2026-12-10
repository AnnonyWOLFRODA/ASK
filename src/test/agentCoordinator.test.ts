import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AgentCoordinator, deriveSessionIndicator, parseProcessScanOutput, readClaudeSessionFiles } from '../core/agentCoordinator';
import { runCli } from '../cli';
import { SessionLockEngine } from '../core/lockEngine';
import { StateStore } from '../core/stateStore';

describe('agentCoordinator: process discovery & approval lifecycle', () => {
	it('parses Windows JSON and POSIX process scan outputs cleanly', () => {
		const winJson = JSON.stringify([
			{ ProcessId: 101, Name: 'claude.exe', CommandLine: 'claude --project /repo' },
			{ ProcessId: 202, Name: 'codex.exe', CommandLine: 'C:\\bin\\codex.exe app-server' },
			{ ProcessId: 203, Name: 'ChatGPT.exe', CommandLine: '"C:\\Program Files\\Codex\\ChatGPT.exe" --type=renderer' },
			{ ProcessId: 204, Name: 'codex-windows-sandbox-service.exe', CommandLine: 'codex-windows-sandbox-service.exe' },
			{ ProcessId: 303, Name: 'node.exe', CommandLine: 'node dist/cli.js status' },
		]);
		const winProcs = parseProcessScanOutput(winJson, 'win32');
		assert.strictEqual(winProcs.length, 2);
		assert.strictEqual(winProcs[0].provider, 'claude');
		assert.strictEqual(winProcs[1].provider, 'codex');

		const posixText = [
			'  410 claude /usr/local/bin/claude --resume',
			'  412 routatic-proxy routatic-proxy --port 8080',
			'  415 node /opt/cocrutv/dist/cli.js daemon',
		].join('\n');
		const posixProcs = parseProcessScanOutput(posixText, 'linux');
		assert.strictEqual(posixProcs.length, 2);
		assert.strictEqual(posixProcs[0].provider, 'claude');
		assert.strictEqual(posixProcs[1].provider, 'routatic');
	});

	it('manages agent status, approval requests, remote decisions, and stop actions', () => {
		const store = new StateStore(':memory:');
		try {
			const events: string[] = [];
			const coord = new AgentCoordinator({
				store,
				onEvent: (ev) => events.push(ev.type),
			});

			coord.registerOrUpdateAgent({
				id: 'codex-1',
				name: 'Codex CLI',
				provider: 'codex',
				workspace: '/repo',
				status: 'thinking',
				currentTask: 'Write unit tests',
			});

			const waiting = coord.requestApproval('codex-1', 'Apply database migration?');
			assert.strictEqual(waiting.status, 'waiting_approval');
			assert.ok(waiting.pendingApproval?.id);
			assert.ok(events.includes('approval_requested'));

			const approved = coord.respondToApproval('codex-1', 'approved');
			assert.strictEqual(approved.updated, true);
			assert.strictEqual(approved.agent?.status, 'executing_tool');
			assert.strictEqual(approved.agent?.pendingApproval?.decision, 'approved');

			const stopped = coord.stopAgent('codex-1');
			assert.strictEqual(stopped.stopped, true);
			assert.strictEqual(stopped.agent?.status, 'stopped');
		} finally {
			store.close();
		}
	});

	it('excludes shell/helper noise, attributes child commands, enriches session files, syncs store & releases locks on stop', async () => {
		// 1. Subshell exclusion + ParentProcessId activeChildCommand attribution + secret redaction
		const winWithChild = JSON.stringify([
			{ ProcessId: 1000, ParentProcessId: 500, Name: 'claude.exe', CommandLine: 'claude --resume' },
			{
				ProcessId: 1001,
				ParentProcessId: 1000,
				Name: 'bash.exe',
				CommandLine: '"C:\\Program Files\\Git\\bin\\bash.exe" -c "curl -H \'Authorization: Bearer supersecrettoken123\' && npm test"',
			},
			{
				ProcessId: 1002,
				ParentProcessId: 2000,
				Name: 'codex-computer-use-swift.exe',
				CommandLine: 'codex-computer-use-swift.exe --helper',
			},
			{ ProcessId: 2000, ParentProcessId: 500, Name: 'codex.exe', CommandLine: 'codex.exe app-server' },
		]);
		const scanned = parseProcessScanOutput(winWithChild, 'win32');
		assert.strictEqual(scanned.length, 2);
		assert.strictEqual(scanned[0].provider, 'claude');
		assert.ok(scanned[0].activeChildCommand?.includes('npm test'));
		assert.ok(!scanned[0].activeChildCommand?.includes('supersecrettoken123'));

		// 2. Claude session file enrichment + SQLite cross-process sync + lock release on stop
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocrutv-agent-sync-'));
		const claudeDir = path.join(tmpDir, '.claude');
		fs.mkdirSync(path.join(claudeDir, 'sessions'), { recursive: true });
		fs.writeFileSync(
			path.join(claudeDir, 'sessions', '1000.json'),
			JSON.stringify({
				pid: 1000,
				sessionId: 'sess-1000',
				cwd: tmpDir,
				name: 'hardening-pass',
				status: 'busy',
				entrypoint: 'cli',
				startedAt: Date.now(),
				updatedAt: Date.now(),
			}),
		);
		const claudeMeta = readClaudeSessionFiles(claudeDir);
		assert.strictEqual(claudeMeta.get(1000)?.name, 'hardening-pass');
		assert.strictEqual(claudeMeta.get(1000)?.status, 'busy');

		const dbPath = path.join(tmpDir, 'state.db');
		const storeA = new StateStore(dbPath);
		const storeB = new StateStore(dbPath);
		try {
			const lockEngine = new SessionLockEngine({ store: storeA, defaultLeaseMs: 10000 });
			const coordA = new AgentCoordinator({ store: storeA, lockEngine, claudeDir });
			const coordB = new AgentCoordinator({ store: storeB, claudeDir });

			await lockEngine.acquireLock({
				path: 'src/shared.ts',
				agentId: 'ext-agent-9',
				agentName: 'External Agent',
				workspace: tmpDir,
				immediate: true,
			});

			coordB.registerOrUpdateAgent({
				id: 'ext-agent-9',
				name: 'External Agent',
				provider: 'claude',
				workspace: tmpDir,
				status: 'executing_tool',
			});

			// coordA reads latest state written via storeB on listAgents/getAgent
			const loaded = coordA.getAgent('ext-agent-9');
			assert.strictEqual(loaded?.status, 'executing_tool');
			assert.strictEqual(lockEngine.listActiveLocks(tmpDir).length, 1);

			// stopAgent releases locks owned by that agent
			const stopRes = coordA.stopAgent('ext-agent-9');
			assert.strictEqual(stopRes.stopped, true);
			assert.strictEqual(lockEngine.listActiveLocks(tmpDir).length, 0);

			// Stale MCP/daemon agent (>120s without update) automatically transitions to idle on sync
			const staleTs = Date.now() - 180_000;
			storeA.saveAgentJson(
				'mcp-stale-1',
				JSON.stringify({
					id: 'mcp-stale-1',
					name: 'Stale MCP Agent',
					provider: 'claude',
					source: 'mcp',
					workspace: tmpDir,
					cwd: tmpDir,
					status: 'thinking',
					currentTask: 'Waiting long time',
					tokensUsed: 0,
					startedAt: staleTs,
					updatedAt: staleTs,
				}),
				staleTs,
			);
			const refreshedStale = coordA.getAgent('mcp-stale-1');
			assert.strictEqual(refreshedStale?.status, 'idle');

			// Persistent MCP stdio sidecar child processes must not make an idle Claude session look executing_tool
			const withMcpSidecar = JSON.stringify([
				{ ProcessId: 7777, ParentProcessId: 100, Name: 'claude.exe', CommandLine: 'claude --resume' },
				{ ProcessId: 7778, ParentProcessId: 7777, Name: 'npx.exe', CommandLine: 'npx -y rea-agents@4.0.1 mcp' },
				{ ProcessId: 7779, ParentProcessId: 7777, Name: 'conhost.exe', CommandLine: '\\??\\C:\\WINDOWS\\system32\\conhost.exe 0x4' },
			]);
			const sidecarScan = parseProcessScanOutput(withMcpSidecar, 'win32');
			assert.strictEqual(sidecarScan.length, 1);
			assert.strictEqual(sidecarScan[0].activeChildCommand, undefined);
		} finally {
			storeA.close();
			storeB.close();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it('distinguishes inferred process scans from confirmed hooks/completions, tracks unread completions persistently, and marks exited processes disconnected', async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocrutv-agent-ind-'));
		const dbPath = path.join(tmpDir, 'state.db');
		const store = new StateStore(dbPath);
		const storeReloaded = new StateStore(dbPath);

		let scanOutput = JSON.stringify([
			{ ProcessId: 91001, ParentProcessId: 1, Name: 'codex.exe', CommandLine: 'codex exec "refactor"' },
		]);

		try {
			const coord = new AgentCoordinator({
				store,
				claudeDir: path.join(tmpDir, '.claude'),
				codexDir: path.join(tmpDir, '.codex'),
				runProcessScan: async () => scanOutput,
			});

			// 1. Bare OS process discovery stays inferred and never fabricates waiting_input or unread completion
			await coord.discoverLocalAgents(tmpDir);
			const inferredProc = coord.getAgent('proc-codex-91001');
			assert.ok(inferredProc);
			assert.strictEqual(inferredProc.stateConfidence, 'inferred');
			assert.strictEqual(Boolean(inferredProc.unreadCompletion), false);
			assert.notStrictEqual(inferredProc.indicator, 'waiting_input');
			assert.notStrictEqual(inferredProc.indicator, 'completed_unread');
			const derivedWaitingFromProcess = deriveSessionIndicator({
				status: 'waiting_approval',
				source: 'process',
				stateConfidence: 'inferred',
			});
			assert.notStrictEqual(derivedWaitingFromProcess.indicator, 'waiting_input');

			// 2. When OS process disappears in subsequent scan, transition to disconnected
			scanOutput = '[]';
			await coord.discoverLocalAgents(tmpDir);
			const disconnectedProc = coord.getAgent('proc-codex-91001');
			assert.strictEqual(disconnectedProc?.status, 'disconnected');
			assert.strictEqual(disconnectedProc?.indicator, 'disconnected');
			assert.strictEqual(disconnectedProc?.unreadCompletion, false);

			// 3. Confirmed hook/MCP completion sets unreadCompletion persistently across reload & supports Mark Read
			coord.completeAgent('hook-sess-1', 'All tests green', true);
			coord.completeAgent('hook-sess-2', 'Build packaged', true);

			const coordReloaded = new AgentCoordinator({ store: storeReloaded });
			const loaded1 = coordReloaded.getAgent('hook-sess-1');
			assert.strictEqual(loaded1?.status, 'completed');
			assert.strictEqual(loaded1?.stateConfidence, 'confirmed');
			assert.strictEqual(loaded1?.unreadCompletion, true);
			assert.strictEqual(loaded1?.indicator, 'completed_unread');

			assert.strictEqual(coordReloaded.markCompletionRead('hook-sess-1'), true);
			const afterRead = coordReloaded.getAgent('hook-sess-1');
			assert.strictEqual(afterRead?.unreadCompletion, false);
			assert.strictEqual(afterRead?.indicator, 'idle');

			assert.strictEqual(coordReloaded.markAllCompletionsRead(), 1);
			assert.strictEqual(coordReloaded.getAgent('hook-sess-2')?.unreadCompletion, false);

			// 4. Native CLI hook subcommands (`notification` and `stop`) record confirmed states
			const notifCode = await runCli(
				['hooks', 'notification', '--db', dbPath, '--workspace', tmpDir],
				{
					stdinText: JSON.stringify({
						session_id: 'cli-sess-9',
						notification_type: 'permission_prompt',
						message: 'Confirm database migration',
					}),
				},
			);
			assert.strictEqual(notifCode, 0);
			const waitingCli = coordReloaded.getAgent('cli-sess-9');
			assert.strictEqual(waitingCli?.status, 'waiting_approval');
			assert.strictEqual(waitingCli?.stateConfidence, 'confirmed');
			assert.strictEqual(waitingCli?.indicator, 'waiting_input');

			const stopCode = await runCli(
				['hooks', 'stop', '--db', dbPath, '--workspace', tmpDir],
				{
					stdinText: JSON.stringify({
						session_id: 'cli-sess-9',
					}),
				},
			);
			assert.strictEqual(stopCode, 0);
			const stoppedCli = coordReloaded.getAgent('cli-sess-9');
			assert.strictEqual(stoppedCli?.status, 'completed');
			assert.strictEqual(stoppedCli?.stateConfidence, 'confirmed');
			assert.strictEqual(stoppedCli?.unreadCompletion, true);
			assert.strictEqual(stoppedCli?.indicator, 'completed_unread');
		} finally {
			store.close();
			storeReloaded.close();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
