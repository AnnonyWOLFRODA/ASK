import * as assert from 'assert';
import { execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { describe, it } from 'node:test';
import { AgentCoordinator } from '../core/agentCoordinator';
import { readDaemonAdminToken } from '../core/daemon';
import {
	checkInstallationCompatibility,
	installOrUpdateAsk,
	loadKitCatalog,
	readInstallManifest,
	syncKitProfile,
} from '../core/kitManager';
import { LocalLlmBridge } from '../core/localLlmBridge';
import { SessionLockEngine } from '../core/lockEngine';
import { MissionOrchestrator } from '../core/orchestrator';
import { PeerMessageBus } from '../core/peerBus';
import {
	DEFAULT_ASK_POLICY,
	loadEffectivePolicy,
	savePolicyConfig,
	globalPolicyConfigPath,
} from '../core/policyConfig';
import { ProjectGraphStore } from '../core/projectGraph';
import {
	AdapterRegistry,
	DeterministicLocalAdapter,
} from '../core/providerAdapters';
import { StateStore } from '../core/stateStore';

function safeRm(target: string): void {
	try {
		fs.rmSync(target, { recursive: true, force: true });
	} catch {
		/* Windows transient handle cleanup */
	}
}

function initTempGitRepo(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
	execFileSync('git', ['config', 'user.email', 'ask-inc@example.com'], { cwd: dir, stdio: 'ignore' });
	execFileSync('git', ['config', 'user.name', 'ASK Incident Test'], { cwd: dir, stdio: 'ignore' });
	fs.writeFileSync(path.join(dir, 'README.md'), '# Incident Test Repo\n', 'utf-8');
	execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
	execFileSync('git', ['commit', '-m', 'Initial commit'], { cwd: dir, stdio: 'ignore' });
	return dir;
}

function getFreePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const srv = net.createServer();
		srv.listen(0, '127.0.0.1', () => {
			const addr = srv.address();
			const port = typeof addr === 'object' && addr ? addr.port : 0;
			srv.close(() => resolve(port));
		});
		srv.on('error', reject);
	});
}

function httpJson(
	port: number,
	method: string,
	urlPath: string,
	body?: unknown,
	headers: Record<string, string> = {},
): Promise<{ status: number; data: Record<string, unknown> }> {
	return new Promise((resolve, reject) => {
		const payload = body !== undefined ? JSON.stringify(body) : undefined;
		const req = http.request(
			{
				hostname: '127.0.0.1',
				port,
				path: urlPath,
				method,
				headers: {
					...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
					...headers,
				},
			},
			(res) => {
				let raw = '';
				res.on('data', (chunk) => {
					raw += chunk.toString();
				});
				res.on('end', () => {
					try {
						resolve({ status: res.statusCode ?? 0, data: raw ? (JSON.parse(raw) as Record<string, unknown>) : {} });
					} catch {
						resolve({ status: res.statusCode ?? 0, data: { raw } });
					}
				});
			},
		);
		req.on('error', reject);
		if (payload) {
			req.write(payload);
		}
		req.end();
	});
}

describe('incidents, SIGKILL recovery, idempotency, AgentKit packs & v4.0.0->v4.0.1 upgrade', () => {
	it('survives a REAL daemon SIGKILL mid-task, reconciles PIDs/locks, and resumes without re-running completed tasks', async () => {
		const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-sigkill-home-'));
		const repoDir = initTempGitRepo('ask-sigkill-repo-');
		const cliDist = path.resolve(__dirname, '../../dist/cli.js');
		assert.ok(fs.existsSync(cliDist), 'dist/cli.js must be compiled before running SIGKILL daemon test');

		const port = await getFreePort();
		const counterFile = path.join(tmpHome, 'task1-runs.txt');
		// Write clean cross-platform helper scripts inside repoDir so cmd.exe/sh quoting never interferes
		fs.writeFileSync(
			path.join(repoDir, 'step1.js'),
			`require('fs').appendFileSync(${JSON.stringify(counterFile)}, 'RUN\\n'); console.log('step1-ok');\n`,
			'utf-8',
		);
		fs.writeFileSync(
			path.join(repoDir, 'step2.js'),
			`setTimeout(() => console.log('step2-done'), 15000);\n`,
			'utf-8',
		);
		execFileSync('git', ['add', 'step1.js', 'step2.js'], { cwd: repoDir, stdio: 'ignore' });
		execFileSync('git', ['commit', '-m', 'Add SIGKILL test helper scripts'], { cwd: repoDir, stdio: 'ignore' });

		const childEnv: NodeJS.ProcessEnv = {
			...process.env,
			COCRUTV_HOME: tmpHome,
			COCRUTV_WORKSPACE: repoDir,
		};
		const daemonProc = spawn(
			process.execPath,
			[cliDist, 'daemon', '--host', '127.0.0.1', '--port', String(port)],
			{
				cwd: repoDir,
				env: childEnv,
				stdio: ['ignore', 'pipe', 'pipe'],
			},
		);

		let store: StateStore | undefined;
		try {
			// Wait until daemon is listening
			let ready = false;
			for (let i = 0; i < 40; i++) {
				try {
					const st = await httpJson(port, 'GET', '/api/v1/status');
					if (st.status === 200) {
						ready = true;
						break;
					}
				} catch {
					/* waiting */
				}
				await new Promise((r) => setTimeout(r, 100));
			}
			assert.ok(ready, 'Real daemon child process must start and respond to /api/v1/status');
			assert.ok(readDaemonAdminToken(tmpHome), 'Daemon must write daemon-admin.token');

			// Create & start a mission: task-1 finishes immediately (appending to counterFile), task-2 sleeps 15s
			const createRes = await httpJson(port, 'POST', '/api/v1/missions', {
				title: 'Real SIGKILL Crash Mission',
				objective: 'Prove crash recovery without double-executing task-1',
				workspaceRoot: repoDir,
				start: true,
				tasks: [
					{
						id: 'step-1',
						title: 'Fast completed task',
						command: 'node step1.js',
					},
					{
						id: 'step-2',
						title: 'Long task interrupted by SIGKILL',
						dependsOn: ['step-1'],
						command: 'node step2.js',
					},
				],
			});
			assert.strictEqual(createRes.status, 201);
			const missionId = (createRes.data.mission as { id: string }).id;

			// Poll until step-1 is completed and step-2 is actively running with an OS PID recorded
			let step2Running = false;
			let observedPid: number | undefined;
			for (let i = 0; i < 50; i++) {
				const mRes = await httpJson(port, 'GET', `/api/v1/missions/${missionId}`);
				const tasks = ((mRes.data.mission as { tasks?: Array<{ id: string; status: string; activePid?: number }> })?.tasks) ?? [];
				const t1 = tasks.find((t) => t.id === 'step-1');
				const t2 = tasks.find((t) => t.id === 'step-2');
				if (t1?.status === 'completed' && t2?.status === 'running' && t2.activePid) {
					step2Running = true;
					observedPid = t2.activePid;
					break;
				}
				await new Promise((r) => setTimeout(r, 100));
			}
			assert.ok(step2Running && observedPid, 'step-2 must be actively running with persisted activePid before SIGKILL');

			// BRUTALLY KILL the real daemon process!
			process.kill(daemonProc.pid!, 'SIGKILL');
			await new Promise<void>((resolve) => {
				daemonProc.once('exit', () => resolve());
				setTimeout(resolve, 1500);
			});

			// Boot a fresh orchestrator pointing at the SAME persisted SQLite DB and run startup recovery
			store = new StateStore(path.join(tmpHome, 'state.db'));
			const locks = new SessionLockEngine({ store, debounceMinMs: 0, debounceMaxMs: 0 });
			const agents = new AgentCoordinator({ store, lockEngine: locks });
			const graph = new ProjectGraphStore(store);
			const llmBridge = new LocalLlmBridge(
				() => 'http://127.0.0.1:11434',
				() => 'qwen2.5-coder:7b',
			);
			const peers = new PeerMessageBus(store);
			const adapters = new AdapterRegistry();
			adapters.register(new DeterministicLocalAdapter());

			const orch = new MissionOrchestrator({
				store,
				lockEngine: locks,
				agents,
				graph,
				llmBridge,
				peers,
				adapters,
				getHomeDir: () => tmpHome,
				recoverInterruptedOnInit: false,
			});

			const recovery = orch.recoverInterruptedOnStartup({ terminateOrphans: true });
			assert.strictEqual(recovery.recoveredMissions, 1, 'Recovery must reconcile the interrupted mission');
			assert.strictEqual(recovery.recoveredTasks, 1, 'Recovery must reset only the in-flight step-2');
			assert.ok(
				recovery.reconciledLivePids.includes(observedPid!) || recovery.reconciledDeadPids.includes(observedPid!),
				'Recovery must inspect and reconcile persisted activePid',
			);

			// Replace step-2 command with a quick command and resume (simulating recovered execution)
			const mAfterCrash = orch.getMission(missionId)!;
			assert.strictEqual(mAfterCrash.tasks[0].status, 'completed');
			assert.strictEqual(mAfterCrash.tasks[1].status, 'ready');
			mAfterCrash.tasks[1].command = 'node -e "console.log(\'recovered-ok\')"';
			store.saveMissionJson(missionId, JSON.stringify(mAfterCrash), Date.now());

			const resumed = await orch.runMission(missionId);
			assert.strictEqual(resumed.status, 'completed');

			// Verify step-1 was executed EXACTLY ONCE across the crash + resume!
			const runs = fs.readFileSync(counterFile, 'utf-8').trim().split(/\r?\n/).filter(Boolean);
			assert.strictEqual(runs.length, 1, `step-1 must NEVER be re-executed after crash/resume (runs=${runs.length})`);
		} finally {
			store?.close();
			try {
				if (!daemonProc.killed) {
					process.kill(daemonProc.pid!, 'SIGKILL');
				}
			} catch {
				/* already dead */
			}
			safeRm(tmpHome);
			safeRm(repoDir);
		}
	});

	it('enforces idempotent duplicate result delivery and detects external worktree drift on resume', async () => {
		const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-idemp-home-'));
		const repoDir = initTempGitRepo('ask-idemp-repo-');

		let store: StateStore | undefined;
		try {
			store = new StateStore(path.join(tmpHome, 'state.db'));
			const locks = new SessionLockEngine({ store, debounceMinMs: 0, debounceMaxMs: 0 });
			const agents = new AgentCoordinator({ store, lockEngine: locks });
			const graph = new ProjectGraphStore(store);
			const llmBridge = new LocalLlmBridge(
				() => 'http://127.0.0.1:11434',
				() => 'qwen2.5-coder:7b',
			);
			const peers = new PeerMessageBus(store);
			const adapters = new AdapterRegistry();
			adapters.register(new DeterministicLocalAdapter());

			const orch = new MissionOrchestrator({
				store,
				lockEngine: locks,
				agents,
				graph,
				llmBridge,
				peers,
				adapters,
				getHomeDir: () => tmpHome,
			});

			// 1. Idempotent external result delivery (duplicate operationId + post-completion duplicate)
			const mIdemp = orch.createMission({
				title: 'Idempotency Check',
				objective: 'Ensure duplicate results never double-apply',
				workspaceRoot: repoDir,
				tasks: [{ id: 'ext-1', title: 'External task' }],
			});
			const first = orch.applyExternalTaskResult(mIdemp.id, 'ext-1', {
				operationId: 'op-12345',
				ok: true,
				summary: 'Done once',
				filesModified: ['src/a.ts'],
			});
			assert.strictEqual(first.applied, true);
			assert.strictEqual(first.duplicate, false);
			assert.strictEqual(first.task.artifacts.length, 1);

			const dupSameOp = orch.applyExternalTaskResult(mIdemp.id, 'ext-1', {
				operationId: 'op-12345',
				ok: true,
				summary: 'Done twice',
				filesModified: ['src/a.ts'],
			});
			assert.strictEqual(dupSameOp.applied, false);
			assert.strictEqual(dupSameOp.duplicate, true);
			assert.strictEqual(dupSameOp.task.artifacts.length, 1, 'Duplicate delivery must NOT create duplicate artifacts');

			const dupAfterDone = orch.applyExternalTaskResult(mIdemp.id, 'ext-1', {
				operationId: 'op-99999',
				ok: true,
				summary: 'Late retry with new opId',
			});
			assert.strictEqual(dupAfterDone.applied, false);
			assert.strictEqual(dupAfterDone.duplicate, true);

			// 2. External worktree modification drift escalates to human arbitration on resume
			const mDrift = orch.createMission({
				title: 'External Worktree Drift',
				objective: 'Detect out-of-band file edits in task worktree',
				workspaceRoot: repoDir,
				policyOverride: {
					budgets: { ...DEFAULT_ASK_POLICY.budgets, maxTaskRetries: 0 },
				},
				tasks: [
					{
						id: 'drift-task',
						title: 'Task that fails once then gets externally modified',
						command: 'node -e "process.exit(1)"',
					},
				],
			});

			const failedOnce = await orch.runMission(mDrift.id);
			const driftedTask = failedOnce.tasks[0];
			assert.strictEqual(driftedTask.status, 'waiting_approval');
			assert.ok(driftedTask.worktreePath && fs.existsSync(driftedTask.worktreePath), 'Task worktree should exist');
			assert.ok(driftedTask.lastWorktreeState, 'Task must persist lastWorktreeState fingerprint');

			// Externally tamper with the paused task's worktree outside ASK!
			fs.writeFileSync(path.join(driftedTask.worktreePath!, 'MANUAL_HOTFIX.txt'), 'Edited by human outside ASK\n', 'utf-8');

			// Reset status to ready and resume -> ASK must detect external drift and ask for human arbitration!
			const reloaded = orch.getMission(mDrift.id)!;
			reloaded.tasks[0].status = 'ready';
			reloaded.tasks[0].command = 'node -e "console.log(\'would overwrite\')"';
			reloaded.status = 'paused';
			store.saveMissionJson(mDrift.id, JSON.stringify(reloaded), Date.now());

			const afterResume = await orch.runMission(mDrift.id);
			assert.strictEqual(afterResume.status, 'waiting_approval', 'External worktree drift must escalate to human arbitration');
			const driftAp = orch.listApprovals('pending').find((a) => a.missionId === mDrift.id && a.kind === 'arbitration');
			assert.ok(driftAp && /drift|externally/i.test(driftAp.reason), 'Arbitration request must explain external worktree drift');
		} finally {
			store?.close();
			safeRm(tmpHome);
			safeRm(repoDir);
		}
	});

	it('qualifies external AgentKit pack schema (array profiles), updates, local conflict preservation, symlink rejection & clean uninstall', () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-agentkit-pack-'));
		const packDir = path.join(tmpRoot, 'external-pack');
		const projectDir = path.join(tmpRoot, 'demo-project');
		const outsideDir = path.join(tmpRoot, 'outside-target');
		fs.mkdirSync(path.join(packDir, 'skills', 'code-review'), { recursive: true });
		fs.mkdirSync(path.join(packDir, 'skills', 'api-design'), { recursive: true });
		fs.mkdirSync(projectDir, { recursive: true });
		fs.mkdirSync(outsideDir, { recursive: true });

		try {
			// Match exact external AgentKit v1 schema: profiles map to string[] skill arrays!
			fs.writeFileSync(
				path.join(packDir, 'agentkit.json'),
				JSON.stringify(
					{
						schema: 1,
						version: '1.0.0',
						global_skills: ['code-review'],
						profiles: {
							backend: ['code-review', 'api-design'],
						},
					},
					null,
					2,
				),
				'utf-8',
			);
			fs.writeFileSync(path.join(packDir, 'skills', 'code-review', 'SKILL.md'), '# Code Review v1\n', 'utf-8');
			fs.writeFileSync(path.join(packDir, 'skills', 'api-design', 'SKILL.md'), '# API Design v1\n', 'utf-8');

			// Preserve pre-existing Claude native skill untouched (coexistence check)
			fs.mkdirSync(path.join(projectDir, '.claude', 'skills', 'user-native-skill'), { recursive: true });
			fs.writeFileSync(
				path.join(projectDir, '.claude', 'skills', 'user-native-skill', 'SKILL.md'),
				'# Native Claude Skill\n',
				'utf-8',
			);

			const catalog1 = loadKitCatalog(packDir, '4.0.1');
			assert.strictEqual(catalog1.source, 'external_pack');
			assert.deepStrictEqual(catalog1.profiles.backend, ['code-review', 'api-design']);

			// 1. Initial sync of external pack profile 'backend'
			const sync1 = syncKitProfile({ targetDir: projectDir, profile: 'backend', packPath: packDir });
			assert.strictEqual(sync1.applied, true);
			assert.ok(fs.existsSync(path.join(projectDir, '.claude', 'skills', 'api-design', 'SKILL.md')));
			assert.ok(fs.existsSync(path.join(projectDir, '.claude', 'skills', 'user-native-skill', 'SKILL.md')));

			// 2. Pack upgrade v1.0.0 -> v1.1.0 (update api-design, remove code-review from backend, add security-audit)
			fs.mkdirSync(path.join(packDir, 'skills', 'security-audit'), { recursive: true });
			fs.writeFileSync(path.join(packDir, 'skills', 'api-design', 'SKILL.md'), '# API Design v2\n', 'utf-8');
			fs.writeFileSync(path.join(packDir, 'skills', 'security-audit', 'SKILL.md'), '# Security Audit v1\n', 'utf-8');
			fs.writeFileSync(
				path.join(packDir, 'agentkit.json'),
				JSON.stringify(
					{
						schema: 1,
						version: '1.1.0',
						profiles: {
							backend: ['api-design', 'security-audit'],
						},
					},
					null,
					2,
				),
				'utf-8',
			);

			const syncUpgrade = syncKitProfile({ targetDir: projectDir, profile: 'backend', packPath: packDir });
			assert.strictEqual(syncUpgrade.applied, true);
			assert.ok(fs.readFileSync(path.join(projectDir, '.claude', 'skills', 'api-design', 'SKILL.md'), 'utf-8').includes('v2'));
			assert.ok(fs.existsSync(path.join(projectDir, '.claude', 'skills', 'security-audit', 'SKILL.md')));
			assert.strictEqual(fs.existsSync(path.join(projectDir, '.claude', 'skills', 'code-review', 'SKILL.md')), false);

			// 3. Local user modification creates a conflict and is NEVER overwritten
			fs.writeFileSync(path.join(projectDir, '.claude', 'skills', 'api-design', 'SKILL.md'), '# USER LOCAL EDIT\n', 'utf-8');
			fs.writeFileSync(path.join(packDir, 'skills', 'api-design', 'SKILL.md'), '# API Design v3\n', 'utf-8');
			const conflictSync = syncKitProfile({ targetDir: projectDir, profile: 'backend', packPath: packDir });
			assert.strictEqual(conflictSync.applied, false);
			assert.ok(conflictSync.conflicts.length > 0);
			assert.strictEqual(
				fs.readFileSync(path.join(projectDir, '.claude', 'skills', 'api-design', 'SKILL.md'), 'utf-8'),
				'# USER LOCAL EDIT\n',
			);

			// 4. Parent-directory symlink escape check in syncKitProfile
			const evilProject = path.join(tmpRoot, 'evil-project');
			fs.mkdirSync(path.join(evilProject, '.claude'), { recursive: true });
			fs.symlinkSync(
				outsideDir,
				path.join(evilProject, '.claude', 'skills'),
				process.platform === 'win32' ? 'junction' : 'dir',
			);
			assert.throws(
				() => syncKitProfile({ targetDir: evilProject, profile: 'backend', packPath: packDir }),
				/escapes target root/i,
				'Parent-directory symlink escape MUST be rejected',
			);

			// 5. Clean uninstall preserves locally modified file first, then removes all managed files/empty dirs/state when unmodified
			const cleanBlockedByEdit = syncKitProfile({ targetDir: projectDir, profile: 'backend', packPath: packDir, clean: true });
			assert.strictEqual(cleanBlockedByEdit.applied, false);
			assert.ok(cleanBlockedByEdit.conflicts.length > 0, 'Clean must never delete locally modified managed file');
			// Restore unmodified synced content so clean can uninstall completely
			fs.writeFileSync(path.join(projectDir, '.claude', 'skills', 'api-design', 'SKILL.md'), '# API Design v2\n', 'utf-8');
			const cleanRes = syncKitProfile({ targetDir: projectDir, profile: 'backend', packPath: packDir, clean: true });
			assert.strictEqual(cleanRes.applied, true);
			assert.strictEqual(fs.existsSync(path.join(projectDir, '.claude', 'skills', 'security-audit')), false, 'Empty managed skill dirs must be pruned');
			assert.strictEqual(fs.existsSync(path.join(projectDir, '.ask-kit-state.json')), false, 'State file must be removed when 0 managed files remain');
			assert.ok(
				fs.existsSync(path.join(projectDir, '.claude', 'skills', 'user-native-skill', 'SKILL.md')),
				'Pre-existing native Claude skill must remain untouched on clean uninstall',
			);
		} finally {
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it('qualifies v4.0.0 -> v4.0.1 upgrade and rollback preserving SQLite missions, locks, and custom policy', () => {
		const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-upgrade-401-'));
		try {
			// 1. Simulate existing v4.0.0 install + populated user data
			const v400 = installOrUpdateAsk({ version: '4.0.0', homeDir: tmpHome });
			assert.strictEqual(v400.action, 'installed');

			savePolicyConfig(globalPolicyConfigPath(tmpHome), {
				activeProfile: 'custom-team-profile',
				concurrency: { ...DEFAULT_ASK_POLICY.concurrency, maxParallelTasks: 5 },
			});
			const store1 = new StateStore(path.join(tmpHome, 'state.db'));
			store1.saveMissionJson('mission-existing', JSON.stringify({ id: 'mission-existing', status: 'paused' }), Date.now());
			store1.close();

			// 2. Upgrade 4.0.0 -> 4.0.1
			const v401 = installOrUpdateAsk({ version: '4.0.1', homeDir: tmpHome });
			assert.strictEqual(v401.action, 'updated');
			assert.strictEqual(v401.manifest.version, '4.0.1');
			assert.ok(v401.manifest.previousVersions.some((p) => p.version === '4.0.0'));

			const compat = checkInstallationCompatibility({ currentVersion: '4.0.1', homeDir: tmpHome });
			assert.strictEqual(compat.compatible, true);
			assert.strictEqual(compat.installedVersion, '4.0.1');

			// Verify ALL user data survived upgrade
			const policyAfterUpgrade = loadEffectivePolicy({ homeDir: tmpHome });
			assert.strictEqual(policyAfterUpgrade.activeProfile, 'custom-team-profile');
			assert.strictEqual(policyAfterUpgrade.concurrency.maxParallelTasks, 5);
			const store2 = new StateStore(path.join(tmpHome, 'state.db'));
			assert.ok(store2.getMissionJson('mission-existing'), 'Persisted SQLite mission must survive v4.0.0 -> v4.0.1 upgrade');
			store2.close();

			// 3. Rollback 4.0.1 -> 4.0.0 preserving user data
			const rollback = installOrUpdateAsk({ version: '4.0.0', homeDir: tmpHome });
			assert.strictEqual(rollback.action, 'updated');
			assert.strictEqual(readInstallManifest(tmpHome)?.version, '4.0.0');
			assert.ok(rollback.manifest.previousVersions.some((p) => p.version === '4.0.1'));
			const store3 = new StateStore(path.join(tmpHome, 'state.db'));
			assert.ok(store3.getMissionJson('mission-existing'), 'Persisted SQLite mission must survive rollback');
			store3.close();
		} finally {
			fs.rmSync(tmpHome, { recursive: true, force: true });
		}
	});
});
