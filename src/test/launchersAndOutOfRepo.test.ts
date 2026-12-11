import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync, spawn } from 'child_process';
import { describe, it } from 'node:test';
import {
	generateCjsWrapperScript,
	generatePosixLauncherScript,
	generateWindowsLauncherScript,
	installOrUpdateAsk,
} from '../core/kitManager';
import { planIntegration } from '../core/integrationManager';
import { runCli } from '../cli';
import { CocrutvCore } from '../core/daemon';
import { loadCoreConfig } from '../core/config';

describe('P0 Launchers, Spaces in Paths, Out-of-Repo Qualification & Targeted Integrations', () => {

	const repoRoot = path.resolve(__dirname, '..', '..');
	const distCli = path.join(repoRoot, 'dist', 'cli.js');
	const distMcp = path.join(repoRoot, 'dist', 'mcp-server.js');

	it('generates POSIX, Windows, and CJS launchers with NVM fallback, quoting, and direct execution', () => {
		const target = '/opt/My Space Dir/dist/cli.js';
		const posix = generatePosixLauncherScript({
			name: 'ask',
			version: '5.1.0',
			targetScript: target,
			installNodeBin: '/opt/node24/bin/node',
		});
		assert.ok(posix.includes('exec "${NODE_BIN}"'), 'POSIX launcher must exec node directly');
		assert.ok(posix.includes('NVM_DIR'), 'POSIX launcher must include NVM fallback resolution');
		assert.ok(posix.includes("'/opt/My Space Dir/dist/cli.js'"), 'POSIX launcher must single-quote paths with spaces');

		const win = generateWindowsLauncherScript({
			name: 'ask',
			version: '5.1.0',
			targetScript: 'C:\\Program Files\\ASK Test\\dist\\cli.js',
			installNodeBin: 'C:\\Program Files\\nodejs\\node.exe',
		});
		assert.ok(win.includes('"%NODE_BIN%" "%TARGET_SCRIPT%" %*'), 'Windows launcher must execute node directly');
		assert.ok(win.includes('NVM_SYMLINK'), 'Windows launcher must support NVM for Windows fallback');

		const cjs = generateCjsWrapperScript({
			name: 'ask',
			version: '5.1.0',
			targetScript: 'C:\\My Space\\dist\\cli.js',
		});
		assert.ok(/typeof mod\.main === ["']function["']/.test(cjs), 'CJS wrapper must invoke exported main() instead of silent require()');
		assert.ok(!/require\([^)]+\);\s*$/.test(cjs), 'CJS wrapper must never be a bare silent require()');
	});

	it('qualifies real installed CLI and MCP launchers outside the source repo in a path containing spaces', async () => {
		if (!fs.existsSync(distCli) || !fs.existsSync(distMcp)) {
			// Ensure dist bundles exist when running unit tests directly
			execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'package'], {
				cwd: repoRoot,
				stdio: 'pipe',
			});
		}

		// Create an isolated home & install dir OUTSIDE the source repository with spaces in the path
		const outerTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'ASK Out Of Repo Space Test '));
		const askHome = path.join(outerTemp, 'ask home dir');
		const installResult = installOrUpdateAsk({
			version: '5.1.0',
			homeDir: askHome,
			cliScriptPath: distCli,
			mcpScriptPath: distMcp,
		});

		try {
			const binDir = installResult.manifest.binDir;
			const cliLauncher = process.platform === 'win32' ? path.join(binDir, 'ask.cmd') : path.join(binDir, 'ask');
			const cjsLauncher = path.join(binDir, 'ask.cjs');
			const mcpCjsLauncher = path.join(binDir, 'ask-mcp.cjs');

			assert.ok(fs.existsSync(cliLauncher), `Expected launcher at ${cliLauncher}`);
			assert.ok(fs.existsSync(cjsLauncher), `Expected CJS launcher at ${cjsLauncher}`);
			assert.ok(fs.existsSync(mcpCjsLauncher), `Expected MCP CJS launcher at ${mcpCjsLauncher}`);

			const env = { ...process.env, ASK_HOME: askHome };

			// 1. Verify `--version` prints real stdout (NEVER silent exit 0!)
			const verOut = execFileSync(
				process.platform === 'win32' ? 'cmd.exe' : cliLauncher,
				process.platform === 'win32' ? ['/c', cliLauncher, '--version'] : ['--version'],
				{ cwd: outerTemp, env, encoding: 'utf-8' },
			);
			assert.match(verOut.trim(), /^ASK v\d+\.\d+\.\d+/, `Expected real version stdout, got: ${JSON.stringify(verOut)}`);

			// 2. Verify `.cjs` wrapper ALSO executes `main()` instead of silently exiting 0!
			const cjsVerOut = execFileSync(process.execPath, [cjsLauncher, '--version', '--json'], {
				cwd: outerTemp,
				env,
				encoding: 'utf-8',
			});
			const parsedVer = JSON.parse(cjsVerOut) as { name: string; version: string };
			assert.strictEqual(parsedVer.name, 'ask');
			assert.match(parsedVer.version, /^\d+\.\d+\.\d+/);

			// 3. Verify `status --json` returns valid JSON payload outside the source repo
			const statusOut = execFileSync(process.execPath, [cjsLauncher, 'status', '--no-scan', '--json'], {
				cwd: outerTemp,
				env,
				encoding: 'utf-8',
			});
			const parsedStatus = JSON.parse(statusOut) as { version: string; providers: unknown[]; agents: unknown[] };
			assert.ok(Array.isArray(parsedStatus.providers));
			assert.ok(Array.isArray(parsedStatus.agents));

			// 4. Verify unknown command returns non-zero exit code (2) + error on stderr (never silent 0!)
			let unknownExitCode = 0;
			let unknownStderr = '';
			try {
				execFileSync(process.execPath, [cjsLauncher, 'nonexistent-subcommand-xyz'], {
					cwd: outerTemp,
					env,
					encoding: 'utf-8',
					stdio: ['ignore', 'pipe', 'pipe'],
				});
			} catch (err) {
				const e = err as { status?: number; stderr?: string };
				unknownExitCode = e.status ?? 0;
				unknownStderr = String(e.stderr ?? '');
			}
			assert.strictEqual(unknownExitCode, 2, 'Unknown command must exit with code 2');
			assert.ok(unknownStderr.includes('Unknown ASK command'), `Expected error on stderr, got: ${unknownStderr}`);

			// 5. Verify real MCP launcher over stdio JSON-RPC (`initialize` + `tools/list`)
			const mcpResponses = await new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
				const child = spawn(process.execPath, [mcpCjsLauncher], {
					cwd: outerTemp,
					env,
					stdio: ['pipe', 'pipe', 'pipe'],
				});
				const lines: Array<Record<string, unknown>> = [];
				let buf = '';
				const timer = setTimeout(() => {
					child.kill();
					reject(new Error(`MCP launcher timed out. Collected: ${JSON.stringify(lines)}`));
				}, 10000);

				child.stdout.on('data', (chunk) => {
					buf += chunk.toString();
					let nl: number;
					while ((nl = buf.indexOf('\n')) >= 0) {
						const line = buf.slice(0, nl).trim();
						buf = buf.slice(nl + 1);
						if (!line) {
							continue;
						}
						lines.push(JSON.parse(line) as Record<string, unknown>);
						if (lines.length >= 2) {
							clearTimeout(timer);
							child.once('exit', () => resolve(lines));
							child.stdin.end();
							child.kill();
						}
					}
				});
				child.on('error', (err) => {
					clearTimeout(timer);
					reject(err);
				});
				child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
				child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
			});

			assert.strictEqual(mcpResponses[0].id, 1);
			const toolsResult = mcpResponses[1].result as { tools?: Array<{ name: string }> };
			const toolNames = (toolsResult?.tools ?? []).map((t) => t.name);
			assert.ok(toolNames.includes('ask_create_mission'), 'MCP tools/list must include ask_create_mission');
			assert.ok(toolNames.includes('ask_list_mandates'), 'MCP tools/list must include ask_list_mandates');
			assert.ok(toolNames.includes('ask_reconcile_task'), 'MCP tools/list must include ask_reconcile_task');
			assert.ok(toolNames.includes('ask_close_mission'), 'MCP tools/list must include ask_close_mission');
		} finally {
			try {
				fs.rmSync(outerTemp, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
			} catch {
				/* best-effort temp cleanup on Windows */
			}
		}
	});

	it('supports targeted integration scoping and active-mission safe update guard', async () => {
		const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-targeted-int-'));
		const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-update-guard-'));
		const prevHome = process.env.ASK_HOME;
		try {
			const planOnlyMcp = planIntegration({
				scope: 'workspace',
				workspaceRoot: tmpWs,
				targets: ['claude-mcp'],
				cliScriptPath: distCli,
				mcpScriptPath: distMcp,
			});
			assert.strictEqual(planOnlyMcp.files.length, 1);
			assert.strictEqual(planOnlyMcp.files[0].label, 'Claude Code MCP');

			// Seed an active running mission in tmpHome and verify `ask update --json` flags deferred restart
			process.env.ASK_HOME = tmpHome;
			const dbPath = path.join(tmpHome, 'ask.db');
			const core = new CocrutvCore({ dbPath, getConfig: () => loadCoreConfig(tmpWs) });
			const mission = core.orchestrator.createMission({
				title: 'Active Critical Mission',
				objective: 'Long running task',
				workspaceRoot: tmpWs,
				tasks: [{ id: 't1', title: 'Step 1', command: 'node -v' }],
			});
			// Persist as running in SQLite
			mission.status = 'running';
			core.store.saveMissionJson(mission.id, JSON.stringify(mission), Date.now());
			core.dispose();

			const captured: string[] = [];
			const origLog = console.log;
			console.log = (msg?: unknown) => captured.push(String(msg ?? ''));
			try {
				const code = await runCli(['update', '--db', dbPath, '--json']);
				assert.strictEqual(code, 0);
			} finally {
				console.log = origLog;
			}
			const parsed = JSON.parse(captured.join('\n')) as {
				activeMissionsDeferredRestart: boolean;
				activeMissionIds: string[];
			};
			assert.strictEqual(parsed.activeMissionsDeferredRestart, true);
			assert.ok(parsed.activeMissionIds.includes(mission.id));
		} finally {
			if (prevHome === undefined) {
				delete process.env.ASK_HOME;
			} else {
				process.env.ASK_HOME = prevHome;
			}
			fs.rmSync(tmpWs, { recursive: true, force: true });
			fs.rmSync(tmpHome, { recursive: true, force: true });
		}
	});
});
