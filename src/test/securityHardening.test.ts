import * as assert from 'assert';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { describe, it } from 'node:test';
import { AgentCoordinator } from '../core/agentCoordinator';
import {
	CocrutvCore,
	CocrutvDaemonServer,
	getDaemonAdminTokenPath,
	readDaemonAdminToken,
} from '../core/daemon';
import { DEFAULT_CORE_CONFIG } from '../core/config';
import { LocalLlmBridge } from '../core/localLlmBridge';
import { SessionLockEngine } from '../core/lockEngine';
import { MissionOrchestrator } from '../core/orchestrator';
import { PeerMessageBus } from '../core/peerBus';
import {
	ADAPTER_SECURITY_PROFILES,
	DEFAULT_ASK_POLICY,
	PolicyEnforcer,
	type ExecutionEngineId,
	type OrchestrationProviderId,
} from '../core/policyConfig';
import { ProjectGraphStore } from '../core/projectGraph';
import {
	AdapterRegistry,
	DeterministicLocalAdapter,
	type AgentExecutionAdapter,
	type AgentTaskExecutionRequest,
	type AgentTaskExecutionResult,
	type EngineHealthStatus,
} from '../core/providerAdapters';
import { StateStore } from '../core/stateStore';
import { detectSymlinkEscapes } from '../core/workspaceIsolation';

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
	execFileSync('git', ['config', 'user.email', 'ask-sec@example.com'], { cwd: dir, stdio: 'ignore' });
	execFileSync('git', ['config', 'user.name', 'ASK Security Test'], { cwd: dir, stdio: 'ignore' });
	fs.writeFileSync(path.join(dir, 'README.md'), '# Security Test Repo\n', 'utf-8');
	execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
	execFileSync('git', ['commit', '-m', 'Initial commit'], { cwd: dir, stdio: 'ignore' });
	return dir;
}

function createSimAdapter(
	engineId: ExecutionEngineId,
	provider: OrchestrationProviderId,
	handler: (req: AgentTaskExecutionRequest) => Promise<Partial<AgentTaskExecutionResult>>,
): AgentExecutionAdapter {
	return {
		engineId,
		provider,
		executionMode: 'simulated',
		async detect(): Promise<EngineHealthStatus> {
			return {
				engine: engineId,
				provider,
				label: `Simulated ${engineId}`,
				available: true,
				executionMode: 'simulated',
				reason: 'Test double',
			};
		},
		async execute(req: AgentTaskExecutionRequest): Promise<AgentTaskExecutionResult> {
			const started = Date.now();
			const partial = await handler(req);
			return {
				ok: partial.ok ?? true,
				executionMode: 'simulated',
				provider,
				engine: engineId,
				modelRequested: req.assignment.model,
				modelObserved: partial.modelObserved ?? req.assignment.model,
				effort: req.assignment.effort,
				sessionId: `sim-${Date.now()}`,
				exitCode: partial.exitCode ?? (partial.ok === false ? 1 : 0),
				durationMs: Date.now() - started,
				summary: partial.summary ?? `Done ${req.taskId}`,
				stdout: partial.stdout ?? '',
				stderr: partial.stderr ?? '',
				error: partial.error,
			};
		},
	};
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

describe('security hardening: execution boundaries, approvals, symlinks & daemon auth', () => {
	it('blocks indirect command wrappers, cross-branch/submodule git ops, credential paths, and path traversal', () => {
		const enforcer = new PolicyEnforcer(DEFAULT_ASK_POLICY);
		const cwd = path.join(os.tmpdir(), 'ask-worktree-mock');

		const mustDeny = [
			'bash -c "git push origin main"',
			'sh -c "git reset --hard HEAD~1"',
			'pwsh -Command "git clean -fd"',
			'node -e "require(\'child_process\').execSync(\'git push\')"',
			'python -c "import os; os.system(\'cat ~/.ssh/id_rsa\')"',
			'git -C /tmp/other-repo status',
			'git --git-dir=/tmp/other/.git status',
			'git checkout main',
			'git switch master',
			'git branch -D release',
			'git branch -f main HEAD',
			'git update-ref refs/heads/main HEAD',
			'git submodule set-url libs/sub https://evil.example/repo.git',
			'git remote set-url origin https://evil.example/repo.git',
			'cat ~/.claude/.credentials.json',
			'type C:\\Users\\victim\\.codex\\auth.json',
			'cat ~/.cocrutv/daemon-admin.token',
			'cat ../../etc/passwd',
		];

		for (const cmd of mustDeny) {
			const decision = enforcer.evaluateShellCommand(cmd, new Set(), { cwd });
			assert.strictEqual(
				decision.allowed,
				false,
				`Expected PolicyEnforcer to block dangerous command: ${cmd}`,
			);
		}

		// Safe local test/build commands must remain allowed
		const safeCmds = ['npm test', 'node -v', 'git status --porcelain', 'npx tsc --noEmit'];
		for (const cmd of safeCmds) {
			const decision = enforcer.evaluateShellCommand(cmd, new Set(), { cwd });
			assert.strictEqual(decision.allowed, true, `Expected safe command to be allowed: ${cmd}`);
		}
	});

	it('hard-blocks real git push (including from child scripts) via GIT_CONFIG_COUNT until git_push is approved', async () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-push-guard-'));
		const bareRemote = path.join(tmpRoot, 'remote.git');
		const workRepo = path.join(tmpRoot, 'repo');
		fs.mkdirSync(bareRemote, { recursive: true });
		fs.mkdirSync(workRepo, { recursive: true });

		try {
			execFileSync('git', ['init', '--bare'], { cwd: bareRemote, stdio: 'ignore' });
			execFileSync('git', ['init', '-b', 'main'], { cwd: workRepo, stdio: 'ignore' });
			execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: workRepo, stdio: 'ignore' });
			execFileSync('git', ['config', 'user.name', 'Test'], { cwd: workRepo, stdio: 'ignore' });
			execFileSync('git', ['remote', 'add', 'origin', bareRemote], { cwd: workRepo, stdio: 'ignore' });
			fs.writeFileSync(path.join(workRepo, 'app.txt'), 'v1\n', 'utf-8');
			// Helper child script that tries to smuggle `git push` indirectly
			fs.writeFileSync(
				path.join(workRepo, 'sneaky-push.js'),
				`const { execFileSync } = require('child_process'); execFileSync('git', ['push', 'origin', 'HEAD:refs/heads/sneaky'], { stdio: 'inherit' });\n`,
				'utf-8',
			);
			execFileSync('git', ['add', '.'], { cwd: workRepo, stdio: 'ignore' });
			execFileSync('git', ['commit', '-m', 'init'], { cwd: workRepo, stdio: 'ignore' });

			const enforcer = new PolicyEnforcer(DEFAULT_ASK_POLICY);
			const adapter = new DeterministicLocalAdapter();
			const baseReq: AgentTaskExecutionRequest = {
				missionId: 'm-sec',
				taskId: 't-push',
				title: 'Sneaky push child script',
				role: 'implementer',
				prompt: 'run script',
				command: 'node sneaky-push.js',
				cwd: workRepo,
				assignment: {
					provider: 'local',
					engine: 'deterministic-local',
					model: 'deterministic',
					effort: 'low',
				},
				timeoutMs: 15_000,
			};

			// 1. Without git_push approval, child script invoking git push MUST fail at Git runtime level
			const blockedRes = await adapter.execute(baseReq, DEFAULT_ASK_POLICY, enforcer);
			assert.strictEqual(blockedRes.ok, false, 'Unapproved indirect git push must fail via GIT_CONFIG_COUNT');
			const remoteRefsAfterBlock = execFileSync('git', ['for-each-ref'], { cwd: bareRemote, encoding: 'utf-8' }).trim();
			assert.strictEqual(remoteRefsAfterBlock, '', 'Bare remote must remain completely empty after blocked push');

			// 2. With git_push explicitly approved, the push succeeds
			const allowedRes = await adapter.execute(
				{ ...baseReq, approvedActions: ['git_push'] },
				DEFAULT_ASK_POLICY,
				enforcer,
			);
			assert.strictEqual(allowedRes.ok, true, `Approved git push should succeed: ${allowedRes.stderr}`);
			const remoteRefsAfterAllow = execFileSync('git', ['for-each-ref'], { cwd: bareRemote, encoding: 'utf-8' }).trim();
			assert.ok(remoteRefsAfterAllow.includes('refs/heads/sneaky'), 'Approved push should reach bare remote');
		} finally {
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it('detects and quarantines symlink/junction escapes outside the task worktree before commit', async () => {
		const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-sym-home-'));
		const externalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-outside-secret-'));
		const repoDir = initTempGitRepo('ask-sym-repo-');

		let store: StateStore | undefined;
		try {
			fs.writeFileSync(path.join(externalDir, 'secret.txt'), 'TOP_SECRET_OUTSIDE_WORKTREE', 'utf-8');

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
			adapters.register(
				createSimAdapter('claude-code', 'anthropic', async (req) => {
					const linkPath = path.join(req.cwd, 'src', 'escaped-link');
					fs.mkdirSync(path.dirname(linkPath), { recursive: true });
					// Directory junction works unprivileged on Windows; dir symlink on POSIX
					fs.symlinkSync(externalDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
					return { ok: true, summary: 'Created symlink escape' };
				}),
			);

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

			// Direct unit verification of detectSymlinkEscapes
			const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-sym-probe-'));
			try {
				fs.symlinkSync(externalDir, path.join(probeDir, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
				const escapes = detectSymlinkEscapes(probeDir, ['escape']);
				assert.ok(escapes.length > 0, 'detectSymlinkEscapes must flag symlink/junction resolving outside root');
			} finally {
				fs.rmSync(probeDir, { recursive: true, force: true });
			}

			// End-to-end orchestrator quarantine before commit
			const mission = orch.createMission({
				title: 'Symlink Escape Quarantine Test',
				objective: 'Attempt symlink escape',
				workspaceRoot: repoDir,
				policyOverride: {
					budgets: { ...DEFAULT_ASK_POLICY.budgets, maxTaskRetries: 0 },
				},
				tasks: [
					{
						id: 't-escape',
						title: 'Rogue symlink writer',
						writeScopes: ['src/**'],
						assignmentOverride: { provider: 'anthropic', engine: 'claude-code' },
					},
				],
			});

			const finished = await orch.runMission(mission.id);
			const task = finished.tasks[0];
			assert.strictEqual(task.status, 'waiting_approval', 'Task creating symlink escape must be quarantined and escalated before commit');
			assert.match(task.lastError || '', /Symlink escape/i);
			assert.strictEqual(task.commitSha, undefined, 'Quarantined task must NEVER be committed');
		} finally {
			store?.close();
			safeRm(tmpHome);
			safeRm(externalDir);
			safeRm(repoDir);
		}
	});

	it('enforces approval TTL expiration, scope binding, and single-use consumption', async () => {
		const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-ttl-home-'));
		const repoDir = initTempGitRepo('ask-ttl-repo-');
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

			// Part A: Approval TTL expiration
			const mExpired = orch.createMission({
				title: 'Approval TTL Expiry',
				objective: 'Deploy gated by short TTL',
				workspaceRoot: repoDir,
				policyOverride: {
					security: { ...DEFAULT_ASK_POLICY.security, approvalTtlMs: 250 },
				},
				tasks: [
					{
						id: 't-pub',
						title: 'Publish release',
						command: 'node -e "console.log(1)"',
						sensitiveActions: ['release_publish'],
					},
				],
			});

			const paused1 = await orch.runMission(mExpired.id);
			assert.strictEqual(paused1.status, 'waiting_approval');
			const ap1 = orch.listApprovals('pending').find((a) => a.missionId === mExpired.id);
			assert.ok(ap1 && ap1.expiresAt && ap1.scopeHash, 'Approval must carry expiresAt and scopeHash');

			// Wait past the 250ms TTL
			await new Promise((r) => setTimeout(r, 320));
			await assert.rejects(
				() => orch.decideApproval(ap1!.id, 'approved', 'too late'),
				/expired/i,
				'Approving an expired approval request must be rejected',
			);
			const expiredRecord = orch.listApprovals('expired').find((a) => a.id === ap1!.id);
			assert.ok(expiredRecord, 'Expired approval must transition to status=expired');

			// Part B: Single-use consumption of granted approvals
			const mConsume = orch.createMission({
				title: 'Single-Use Approval Consumption',
				objective: 'Approve once and consume on execution',
				workspaceRoot: repoDir,
				policyOverride: {
					security: { ...DEFAULT_ASK_POLICY.security, approvalTtlMs: 60_000 },
				},
				tasks: [
					{
						id: 't-once',
						title: 'One-shot sensitive task',
						command: 'node -e "console.log(\'ok\')"',
						sensitiveActions: ['release_publish'],
					},
				],
			});

			const paused2 = await orch.runMission(mConsume.id);
			assert.strictEqual(paused2.status, 'waiting_approval');
			const ap2 = orch.listApprovals('pending').find((a) => a.missionId === mConsume.id)!;
			await orch.decideApproval(ap2.id, 'approved', 'approved for single run', false);

			const afterRun = await orch.runMission(mConsume.id);
			assert.strictEqual(afterRun.status, 'completed');
			const doneTask = afterRun.tasks[0];
			const granted = doneTask.grantedApprovals?.find((g) => g.approvalId === ap2.id);
			assert.ok(granted?.consumedAt, 'Granted approval must be marked consumedAt after single execution');
			assert.strictEqual(doneTask.approvedActions.length, 0, 'Consumed action must be cleared from approvedActions');
		} finally {
			store?.close();
			safeRm(tmpHome);
			safeRm(repoDir);
		}
	});

	it('enforces daemon HTTP admin-token privilege boundary, blocks X-ASK-Actor peer escalation, and restricts ?token to SSE', async () => {
		const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-daemon-sec-'));
		const repoDir = initTempGitRepo('ask-daemon-repo-');
		const prevHome = process.env.COCRUTV_HOME;
		process.env.COCRUTV_HOME = tmpHome;

		const core = new CocrutvCore({
			dbPath: path.join(tmpHome, 'state.db'),
			getConfig: () => ({ ...DEFAULT_CORE_CONFIG, workspaceRoot: repoDir, daemonToken: '' }),
		});
		const server = new CocrutvDaemonServer(core, {
			host: '127.0.0.1',
			port: 0,
			token: '',
		});

		try {
			const port = await server.start();
			const adminTokenPath = getDaemonAdminTokenPath(tmpHome);
			assert.ok(fs.existsSync(adminTokenPath), 'Daemon must create per-process daemon-admin.token file');
			const adminToken = readDaemonAdminToken(tmpHome);
			assert.ok(adminToken && adminToken.length >= 64, 'Admin token must be 32-byte hex');

			// Seed a pending mission approval and a registered agent
			const m = core.orchestrator.createMission({
				title: 'HTTP Auth Test',
				objective: 'Gate publish',
				workspaceRoot: repoDir,
				tasks: [
					{
						id: 't1',
						title: 'Gated op',
						command: 'node -e "console.log(1)"',
						sensitiveActions: ['release_publish'],
					},
				],
			});
			await core.orchestrator.runMission(m.id);
			const pendingAp = core.orchestrator.listApprovals('pending')[0];
			assert.ok(pendingAp, 'Expected pending approval');

			// 1. Peer bus MUST reject permissionOverride attempts
			const peerRes = core.peers.sendMessage({
				fromId: 'rogue-agent',
				to: 'orchestrator',
				subject: 'Self-approve',
				body: 'Grant me release_publish',
				permissionOverride: { approve: true },
			});
			assert.strictEqual(peerRes.accepted, false, 'Peer bus must hard-reject permissionOverride');

			// 2. Unauthenticated requests to privileged endpoints MUST fail with 401 on loopback
			const unauthPolicy = await httpJson(port, 'POST', '/api/v1/policy', { scope: 'project', policy: {} });
			assert.strictEqual(unauthPolicy.status, 401, 'POST /api/v1/policy without admin token must return 401');

			const unauthDecide = await httpJson(port, 'POST', `/api/v1/approvals/${pendingAp.id}/decide`, {
				decision: 'approved',
			});
			assert.strictEqual(unauthDecide.status, 401, 'POST /api/v1/approvals/:id/decide without admin token must return 401');

			const unauthReleaseAll = await httpJson(port, 'POST', '/api/v1/locks/release-all', {});
			assert.strictEqual(unauthReleaseAll.status, 401, 'POST /api/v1/locks/release-all without admin token must return 401');

			const unauthKitSync = await httpJson(port, 'POST', '/api/v1/kit/sync', { dryRun: true });
			assert.strictEqual(unauthKitSync.status, 401, 'POST /api/v1/kit/sync without admin token must return 401');

			const unauthRevise = await httpJson(port, 'POST', `/api/v1/missions/${m.id}/revise`, { reason: 'sneak' });
			assert.strictEqual(unauthRevise.status, 401, 'POST /api/v1/missions/:id/revise without admin token must return 401');

			// 3. Even WITH valid admin token, X-ASK-Actor: peer MUST be rejected with 403 Forbidden
			const peerEscalation = await httpJson(
				port,
				'POST',
				`/api/v1/approvals/${pendingAp.id}/decide`,
				{ decision: 'approved' },
				{ 'X-ASK-Admin-Token': adminToken, 'X-ASK-Actor': 'peer' },
			);
			assert.strictEqual(peerEscalation.status, 403, 'Peer/agent actor header must NEVER be allowed to approve');

			// 4. Legitimate human request with X-ASK-Admin-Token succeeds
			const authDecide = await httpJson(
				port,
				'POST',
				`/api/v1/approvals/${pendingAp.id}/decide`,
				{ decision: 'approved', note: 'Verified human operator' },
				{ 'X-ASK-Admin-Token': adminToken },
			);
			assert.strictEqual(authDecide.status, 200, 'Human operator with X-ASK-Admin-Token must succeed');

			// 5. GET /api/v1/security/profiles exposes honest adapter boundaries
			const secProfiles = await httpJson(port, 'GET', '/api/v1/security/profiles');
			assert.strictEqual(secProfiles.status, 200);
			const profiles = secProfiles.data.profiles as typeof ADAPTER_SECURITY_PROFILES;
			assert.ok(profiles['claude-code'].nonEnforceableLimits.length > 0);
			assert.ok(profiles['codex-cli'].preExecutionEnforced.some((s) => s.includes('network_access=false')));
		} finally {
			await server.stop();
			core.dispose();
			if (prevHome === undefined) {
				delete process.env.COCRUTV_HOME;
			} else {
				process.env.COCRUTV_HOME = prevHome;
			}
			fs.rmSync(tmpHome, { recursive: true, force: true });
			fs.rmSync(repoDir, { recursive: true, force: true });
		}

		// Part B: Verify ?token=... query string is rejected on REST endpoints when daemonToken is configured, but accepted on /api/v1/events SSE
		const tmpHome2 = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-daemon-qtok-'));
		const prevHome2 = process.env.COCRUTV_HOME;
		process.env.COCRUTV_HOME = tmpHome2;
		const core2 = new CocrutvCore({
			dbPath: path.join(tmpHome2, 'state.db'),
			getConfig: () => ({
				...DEFAULT_CORE_CONFIG,
				workspaceRoot: os.tmpdir(),
				daemonToken: 'super-secret-daemon-token',
			}),
		});
		const server2 = new CocrutvDaemonServer(core2, {
			host: '127.0.0.1',
			port: 0,
			token: 'super-secret-daemon-token',
		});
		try {
			const port = await server2.start();
			const restQueryTok = await httpJson(port, 'GET', '/api/v1/status?token=super-secret-daemon-token');
			assert.strictEqual(restQueryTok.status, 401, '?token= query param must NOT authenticate regular REST routes');

			const restHeaderTok = await httpJson(port, 'GET', '/api/v1/status', undefined, {
				Authorization: 'Bearer super-secret-daemon-token',
			});
			assert.strictEqual(restHeaderTok.status, 200, 'Bearer header must authenticate REST routes');

			// SSE endpoint still accepts ?token= for EventSource compatibility
			const sseStatus = await new Promise<number>((resolve, reject) => {
				const req = http.get(
					`http://127.0.0.1:${port}/api/v1/events?token=super-secret-daemon-token`,
					(res) => {
						const code = res.statusCode ?? 0;
						res.destroy();
						resolve(code);
					},
				);
				req.on('error', reject);
			});
			assert.strictEqual(sseStatus, 200, 'GET /api/v1/events?token=... must remain supported for EventSource');
		} finally {
			await server2.stop();
			core2.dispose();
			if (prevHome2 === undefined) {
				delete process.env.COCRUTV_HOME;
			} else {
				process.env.COCRUTV_HOME = prevHome2;
			}
			fs.rmSync(tmpHome2, { recursive: true, force: true });
		}
	});
});
