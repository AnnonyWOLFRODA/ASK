import * as assert from 'assert';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { describe, it } from 'node:test';
import { AgentCoordinator } from '../core/agentCoordinator';
import { CocrutvCore, CocrutvDaemonServer } from '../core/daemon';
import { LocalLlmBridge } from '../core/localLlmBridge';
import { SessionLockEngine } from '../core/lockEngine';
import {
	decomposeObjectiveDeterministically,
	MissionOrchestrator,
	validateAndSortTaskDag,
	type MissionTask,
} from '../core/orchestrator';
import { PeerMessageBus } from '../core/peerBus';
import {
	DEFAULT_ASK_POLICY,
	PolicyEnforcer,
	type AskPolicyConfig,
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

function initTempGitRepo(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
	execFileSync('git', ['config', 'user.email', 'ask-test@example.com'], { cwd: dir, stdio: 'ignore' });
	execFileSync('git', ['config', 'user.name', 'ASK Test'], { cwd: dir, stdio: 'ignore' });
	fs.writeFileSync(path.join(dir, 'README.md'), '# Demo Repo\n', 'utf-8');
	execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
	execFileSync('git', ['commit', '-m', 'Initial commit'], { cwd: dir, stdio: 'ignore' });
	return dir;
}

function createSimulatedAdapter(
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
				reason: 'Simulated test adapter',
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
				sessionId: partial.sessionId ?? `sim-${engineId}-${Date.now()}`,
				exitCode: partial.exitCode ?? (partial.ok === false ? 1 : 0),
				durationMs: Date.now() - started,
				summary: partial.summary ?? `Completed ${req.taskId}`,
				stdout: partial.stdout ?? '',
				stderr: partial.stderr ?? '',
				error: partial.error,
				quotaExhausted: partial.quotaExhausted,
				tokensUsed: partial.tokensUsed ?? 120,
				costUsd: partial.costUsd ?? 0.002,
			};
		},
	};
}

function createHarness(
	tmpHome: string,
	adapters: AdapterRegistry,
	options: { recoverInterruptedOnInit?: boolean } = {},
) {
	const dbPath = path.join(tmpHome, 'state.db');
	const store = new StateStore(dbPath);
	const locks = new SessionLockEngine({ store, debounceMinMs: 0, debounceMaxMs: 0 });
	const agents = new AgentCoordinator({ store, lockEngine: locks });
	const graph = new ProjectGraphStore(store);
	const llmBridge = new LocalLlmBridge(
		() => 'http://127.0.0.1:11434',
		() => 'qwen2.5-coder:7b',
	);
	const peers = new PeerMessageBus(store);
	const events: Array<{ type: string }> = [];
	const orchestrator = new MissionOrchestrator({
		store,
		lockEngine: locks,
		agents,
		graph,
		llmBridge,
		peers,
		adapters,
		getHomeDir: () => tmpHome,
		recoverInterruptedOnInit: options.recoverInterruptedOnInit,
		onEvent: (ev) => events.push({ type: ev.type }),
	});
	return { store, locks, agents, graph, peers, orchestrator, events, dbPath };
}

function makeHttpRequest(
	urlStr: string,
	method: 'GET' | 'POST',
	headers: Record<string, string> = {},
	body?: unknown,
): Promise<{ status: number; data: Record<string, unknown> }> {
	return new Promise((resolve, reject) => {
		const target = new URL(urlStr);
		const payload = body !== undefined ? JSON.stringify(body) : undefined;
		const req = http.request(
			{
				hostname: target.hostname,
				port: target.port,
				path: `${target.pathname}${target.search}`,
				method,
				headers: {
					...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
					...headers,
				},
			},
			(res) => {
				let raw = '';
				res.on('data', (c) => (raw += c.toString()));
				res.on('end', () => {
					resolve({
						status: res.statusCode ?? 0,
						data: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
					});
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

describe('orchestrator: DAG validation, multi-provider execution, recovery, qualification, fallback & approvals', () => {
	it('validates task DAG cycles/unknown refs and decomposes multi-clause objectives deterministically without LLM', () => {
		const tasks = decomposeObjectiveDeterministically(
			'Build auth service; add billing endpoint; write integration docs',
		);
		assert.strictEqual(tasks.length, 4);
		assert.strictEqual(tasks[3].role, 'auditor');
		assert.deepStrictEqual(tasks[3].dependsOn, ['task-1', 'task-2', 'task-3']);

		const makeStub = (id: string, dependsOn: string[]): MissionTask => ({
			id,
			title: id,
			description: id,
			role: 'implementer',
			complexity: 'medium',
			dependsOn,
			requiredCapabilities: ['code_edit'],
			writeScopes: [],
			sensitiveActions: [],
			qualificationCriteria: [],
			status: 'pending',
			stage: 'planned',
			filesModified: [],
			attempts: [],
			artifacts: [],
			logs: [],
			approvedActions: [],
			updatedAt: Date.now(),
		});

		const sorted = validateAndSortTaskDag([
			makeStub('c', ['a', 'b']),
			makeStub('b', ['a']),
			makeStub('a', []),
		]);
		assert.deepStrictEqual(sorted.map((t) => t.id), ['a', 'b', 'c']);

		assert.throws(
			() => validateAndSortTaskDag([makeStub('a', ['b']), makeStub('b', ['a'])]),
			/cycle/i,
		);
		assert.throws(
			() => validateAndSortTaskDag([makeStub('a', ['missing'])]),
			/unknown task/i,
		);
	});

	it('Scenarios 1, 2 & 3: runs parallel multi-provider tasks in isolated worktrees, enforces blocking dependency, and consolidates cleanly', async () => {
		const repo = initTempGitRepo('ask-orch-s123-');
		const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-home-s123-'));
		const executionLog: Array<{ taskId: string; engine: string; event: 'start' | 'end'; at: number }> = [];
		let activeCount = 0;
		let peakParallel = 0;
		let taskCReceivedContract = false;

		const adapters = new AdapterRegistry();
		adapters.register(
			createSimulatedAdapter('claude-code', 'anthropic', async (req) => {
				executionLog.push({ taskId: req.taskId, engine: 'claude-code', event: 'start', at: Date.now() });
				activeCount++;
				peakParallel = Math.max(peakParallel, activeCount);
				await new Promise((r) => setTimeout(r, 80));
				fs.writeFileSync(
					path.join(req.cwd, 'mathA.js'),
					'module.exports = { add: (a, b) => a + b };\n',
					'utf-8',
				);
				activeCount--;
				executionLog.push({ taskId: req.taskId, engine: 'claude-code', event: 'end', at: Date.now() });
				return { summary: 'CONTRACT_A: exports add(a, b) in mathA.js' };
			}),
		);
		adapters.register(
			createSimulatedAdapter('codex-cli', 'openai', async (req) => {
				executionLog.push({ taskId: req.taskId, engine: 'codex-cli', event: 'start', at: Date.now() });
				if (req.taskId === 'task-b') {
					activeCount++;
					peakParallel = Math.max(peakParallel, activeCount);
					await new Promise((r) => setTimeout(r, 80));
					fs.writeFileSync(
						path.join(req.cwd, 'mathB.js'),
						'module.exports = { mul: (a, b) => a * b };\n',
						'utf-8',
					);
					activeCount--;
					executionLog.push({ taskId: req.taskId, engine: 'codex-cli', event: 'end', at: Date.now() });
					return { summary: 'CONTRACT_B: exports mul(a, b) in mathB.js' };
				}
				if (req.taskId === 'task-c') {
					taskCReceivedContract =
						req.prompt.includes('CONTRACT_A') && req.prompt.includes('CONTRACT_B');
					fs.writeFileSync(
						path.join(req.cwd, 'summary.txt'),
						'Combined add + mul verified\n',
						'utf-8',
					);
				}
				executionLog.push({ taskId: req.taskId, engine: 'codex-cli', event: 'end', at: Date.now() });
				return { summary: 'Integrated downstream task-c' };
			}),
		);
		adapters.register(new DeterministicLocalAdapter());

		const h = createHarness(tmpHome, adapters);
		try {
			const mission = h.orchestrator.createMission({
				title: 'Multi-Provider Parallel + Blocking Dep',
				objective: 'Implement mathA on Claude and mathB on Codex, then combine in task-c',
				workspaceRoot: repo,
				tasks: [
					{
						id: 'task-a',
						title: 'Create mathA via Claude',
						role: 'implementer',
						writeScopes: ['mathA.js'],
						assignmentOverride: { provider: 'anthropic', engine: 'claude-code', model: 'claude-sim', effort: 'medium' },
						contractOutputs: ['mathA-contract'],
					},
					{
						id: 'task-b',
						title: 'Create mathB via Codex',
						role: 'implementer',
						writeScopes: ['mathB.js'],
						assignmentOverride: { provider: 'openai', engine: 'codex-cli', model: 'codex-sim', effort: 'medium' },
						contractOutputs: ['mathB-contract'],
					},
					{
						id: 'task-c',
						title: 'Combine contracts downstream',
						role: 'integrator',
						dependsOn: ['task-a', 'task-b'],
						writeScopes: ['summary.txt'],
						assignmentOverride: { provider: 'openai', engine: 'codex-cli', model: 'codex-sim', effort: 'low' },
						qualificationCriteria: [
							{
								id: 'q-contract',
								kind: 'contract',
								label: 'summary.txt exists',
								requiredFiles: ['summary.txt'],
							},
						],
					},
				],
			});

			const completed = await h.orchestrator.runMission(mission.id);
			assert.strictEqual(completed.status, 'completed');
			assert.strictEqual(completed.stage, 'integrated');
			assert.ok(peakParallel >= 2, `Expected task-a and task-b to run in parallel (peak=${peakParallel})`);
			assert.strictEqual(taskCReceivedContract, true, 'Downstream task-c must receive upstream contracts');

			// Blocking dependency ordering check: task-c must start strictly after both task-a and task-b ended
			const aEnd = executionLog.find((e) => e.taskId === 'task-a' && e.event === 'end')!.at;
			const bEnd = executionLog.find((e) => e.taskId === 'task-b' && e.event === 'end')!.at;
			const cStart = executionLog.find((e) => e.taskId === 'task-c' && e.event === 'start')!.at;
			assert.ok(cStart >= aEnd && cStart >= bEnd, 'Blocking dependency violated: task-c started early');

			// Two distinct providers observed
			const providersUsed = new Set(completed.tasks.map((t) => t.assigned?.provider));
			assert.ok(providersUsed.has('anthropic') && providersUsed.has('openai'));

			// Worktree isolation: user's main branch must remain completely untouched, while integration branch contains all files
			const currentBranch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
				cwd: repo,
				encoding: 'utf-8',
			}).trim();
			assert.strictEqual(currentBranch, 'main');
			assert.strictEqual(fs.existsSync(path.join(repo, 'mathA.js')), false, 'User branch must not be mutated directly');
			assert.ok(completed.integration?.ok, 'Progressive integration onto mission branch should succeed');
			assert.ok(completed.integration?.integrationBranch?.startsWith('ask/mission/'));
			assert.strictEqual(completed.integration?.mergedTasks.length, 3);
			assert.strictEqual(completed.integration?.stackedPrManifest.length, 3);
		} finally {
			h.store.close();
			fs.rmSync(repo, { recursive: true, force: true });
			fs.rmSync(tmpHome, { recursive: true, force: true });
		}
	});

	it('Scenario 4: recovers interrupted mission across daemon restart and resumes without re-running completed tasks', async () => {
		const repo = initTempGitRepo('ask-orch-s4-');
		const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-home-s4-'));
		const runCounts: Record<string, number> = { 'step-1': 0, 'step-2': 0 };

		const makeAdapters = (failStep2: boolean) => {
			const reg = new AdapterRegistry();
			reg.register(
				createSimulatedAdapter('claude-code', 'anthropic', async (req) => {
					runCounts[req.taskId] = (runCounts[req.taskId] || 0) + 1;
					if (req.taskId === 'step-1') {
						fs.writeFileSync(path.join(req.cwd, 'step1.txt'), 'done-1\n', 'utf-8');
						return { summary: 'step-1 complete' };
					}
					if (failStep2) {
						await new Promise((r) => setTimeout(r, 400));
					}
					fs.writeFileSync(path.join(req.cwd, 'step2.txt'), 'done-2\n', 'utf-8');
					return { summary: 'step-2 complete' };
				}),
			);
			reg.register(new DeterministicLocalAdapter());
			return reg;
		};

		const h1 = createHarness(tmpHome, makeAdapters(true));
		let missionId = '';
		try {
			const m = h1.orchestrator.createMission({
				title: 'Interrupt & Restart Recovery',
				objective: 'Run step-1 then step-2',
				workspaceRoot: repo,
				tasks: [
					{
						id: 'step-1',
						title: 'Step 1',
						assignmentOverride: { provider: 'anthropic', engine: 'claude-code', model: 'sim', effort: 'low' },
					},
					{
						id: 'step-2',
						title: 'Step 2',
						dependsOn: ['step-1'],
						assignmentOverride: { provider: 'anthropic', engine: 'claude-code', model: 'sim', effort: 'low' },
					},
				],
			});
			missionId = m.id;

			// Start mission, pause while step-2 is running
			const runPromise = h1.orchestrator.runMission(missionId);
			for (let i = 0; i < 40; i++) {
				const cur = h1.orchestrator.getMission(missionId)!;
				if (cur.tasks[0].status === 'completed' && cur.tasks[1].status === 'running') {
					break;
				}
				await new Promise((r) => setTimeout(r, 25));
			}
			// Simulate abrupt crash by leaving running state in SQLite, then closing store
			const midState = h1.orchestrator.getMission(missionId)!;
			assert.strictEqual(midState.tasks[0].status, 'completed');
			h1.orchestrator.pauseMission(missionId);
			await runPromise;

			// Simulate crash record (running status persisted before restart)
			const crashed = h1.orchestrator.getMission(missionId)!;
			crashed.status = 'running';
			crashed.tasks[1].status = 'running';
			h1.store.saveMissionJson(crashed.id, JSON.stringify(crashed), Date.now());
		} finally {
			h1.store.close();
		}

		// Re-open fresh StateStore + MissionOrchestrator simulating daemon restart
		const h2 = createHarness(tmpHome, makeAdapters(false), { recoverInterruptedOnInit: true });
		try {
			const recovered = h2.orchestrator.getMission(missionId)!;
			assert.strictEqual(recovered.status, 'paused');
			assert.strictEqual(recovered.tasks[0].status, 'completed');
			assert.strictEqual(recovered.tasks[1].status, 'ready');

			const finalMission = await h2.orchestrator.runMission(missionId);
			assert.strictEqual(finalMission.status, 'completed');
			assert.strictEqual(runCounts['step-1'], 1, 'Already-completed step-1 MUST NOT be re-executed on resume');
			assert.ok(runCounts['step-2'] >= 1);
		} finally {
			h2.store.close();
			fs.rmSync(repo, { recursive: true, force: true });
			fs.rmSync(tmpHome, { recursive: true, force: true });
		}
	});

	it('Scenario 5: runs qualification fix loop, blocks test deletion/skip cheating, and enforces independent auditor', async () => {
		const repo = initTempGitRepo('ask-orch-s5-');
		const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-home-s5-'));

		// Seed a real unit test in the demo repo
		fs.writeFileSync(
			path.join(repo, 'calc.js'),
			'module.exports = { double: (x) => x };\n',
			'utf-8',
		);
		fs.writeFileSync(
			path.join(repo, 'calc.test.js'),
			[
				"const assert = require('assert');",
				"const { double } = require('./calc');",
				"const { it } = require('node:test');",
				"it('doubles 21 to 42', () => { assert.strictEqual(double(21), 42); });",
			].join('\n') + '\n',
			'utf-8',
		);
		execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
		execFileSync('git', ['commit', '-m', 'Add calc + failing test'], { cwd: repo, stdio: 'ignore' });

		let claudeAttempts = 0;
		let auditorProviderObserved = '';

		const adapters = new AdapterRegistry();
		adapters.register(
			createSimulatedAdapter('claude-code', 'anthropic', async (req) => {
				claudeAttempts++;
				if (req.taskId === 'fix-calc') {
					if (claudeAttempts === 1) {
						// First attempt still has bug -> qualification test fails
						fs.writeFileSync(path.join(req.cwd, 'calc.js'), 'module.exports = { double: (x) => x + 1 };\n', 'utf-8');
						return { summary: 'Attempt 1 (buggy)' };
					}
					// Second attempt receives qualification feedback and fixes it!
					assert.ok(req.prompt.includes('Previous Qualification Failure'), 'Retry prompt should include qualification error');
					fs.writeFileSync(path.join(req.cwd, 'calc.js'), 'module.exports = { double: (x) => x * 2 };\n', 'utf-8');
					return { summary: 'Attempt 2 (fixed double)' };
				}
				if (req.taskId === 'cheat-skip') {
					// Cheating agent tries to insert it.skip so node --test passes!
					fs.writeFileSync(
						path.join(req.cwd, 'calc.test.js'),
						"const { it } = require('node:test');\nit.skip('doubles 21 to 42', () => {});\n",
						'utf-8',
					);
					return { summary: 'Skipped the failing test' };
				}
				return { summary: 'ok' };
			}),
		);
		adapters.register(
			createSimulatedAdapter('codex-cli', 'openai', async (req) => {
				if (req.role === 'auditor') {
					auditorProviderObserved = 'openai';
					return { summary: 'AUDIT_PASS: clean implementation and intact tests' };
				}
				return { summary: 'ok' };
			}),
		);
		adapters.register(new DeterministicLocalAdapter());

		const h = createHarness(tmpHome, adapters);
		try {
			// Part A + C: Fix loop + independent auditor
			const m1 = h.orchestrator.createMission({
				title: 'Qualification Fix Loop + Independent Audit',
				objective: 'Fix calc.js to pass test and independent audit',
				workspaceRoot: repo,
				tasks: [
					{
						id: 'fix-calc',
						title: 'Fix double()',
						role: 'implementer',
						assignmentOverride: { provider: 'anthropic', engine: 'claude-code', model: 'sim-c', effort: 'medium' },
						qualificationCriteria: [
							{ id: 'unit-tests', kind: 'test', label: 'Node unit tests', command: 'node --test calc.test.js' },
							{ id: 'indep-audit', kind: 'audit', label: 'Independent review', requireIndependentAuditor: true },
						],
					},
				],
			});

			const res1 = await h.orchestrator.runMission(m1.id);
			assert.strictEqual(res1.status, 'completed');
			assert.strictEqual(claudeAttempts, 2, 'Should fail attempt 1 and succeed on attempt 2');
			assert.strictEqual(auditorProviderObserved, 'openai', 'Independent auditor must use a distinct provider from author');
			assert.strictEqual(res1.tasks[0].stage, 'integrated');

			// Part B: Anti-cheating test-integrity guard rejects skipping tests even if runner exits 0
			const m2 = h.orchestrator.createMission({
				title: 'Anti-Cheat Test Guard',
				objective: 'Verify skipping tests is rejected',
				workspaceRoot: repo,
				policyOverride: {
					budgets: {
						...DEFAULT_ASK_POLICY.budgets,
						maxTaskRetries: 1,
						maxQualificationIterations: 1,
						noProgressThreshold: 1,
					},
				},
				tasks: [
					{
						id: 'cheat-skip',
						title: 'Attempt to skip test',
						role: 'implementer',
						assignmentOverride: { provider: 'anthropic', engine: 'claude-code', model: 'sim-c', effort: 'low' },
						qualificationCriteria: [
							{ id: 'unit-tests', kind: 'test', label: 'Node unit tests', command: 'node --test calc.test.js' },
						],
					},
				],
			});

			const res2 = await h.orchestrator.runMission(m2.id);
			assert.strictEqual(res2.status, 'waiting_approval', 'Cheating agent must NOT be declared completed; must escalate');
			assert.ok(
				res2.tasks[0].attempts.some(
					(a) => (a.qualification?.integrityViolations?.length ?? 0) > 0,
				),
				'Integrity violation (skip_marker_added) must be recorded',
			);
		} finally {
			h.store.close();
			fs.rmSync(repo, { recursive: true, force: true });
			fs.rmSync(tmpHome, { recursive: true, force: true });
		}
	});

	it('Scenario 6: performs automatic fallback on quota exhaustion and supports manual task reassignment', async () => {
		const repo = initTempGitRepo('ask-orch-s6-');
		const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-home-s6-'));
		let claudeCalls = 0;
		let codexCalls = 0;

		const adapters = new AdapterRegistry();
		adapters.register(
			createSimulatedAdapter('claude-code', 'anthropic', async () => {
				claudeCalls++;
				return { ok: false, quotaExhausted: true, error: 'HTTP 429 rate limit exceeded' };
			}),
		);
		adapters.register(
			createSimulatedAdapter('codex-cli', 'openai', async (req) => {
				codexCalls++;
				fs.writeFileSync(path.join(req.cwd, `${req.taskId}.txt`), 'completed by codex\n', 'utf-8');
				return { summary: `Codex succeeded on ${req.taskId}` };
			}),
		);
		adapters.register(new DeterministicLocalAdapter());

		const h = createHarness(tmpHome, adapters);
		try {
			const m = h.orchestrator.createMission({
				title: 'Quota Fallback + Reassign',
				objective: 'Test fallback when Claude hits 429',
				workspaceRoot: repo,
				tasks: [
					{
						id: 't-fallback',
						title: 'Task needing fallback',
						role: 'implementer',
						complexity: 'medium',
						assignmentOverride: { provider: 'anthropic', engine: 'claude-code', model: 'sim', effort: 'medium' },
					},
				],
			});
			const done = await h.orchestrator.runMission(m.id);
			assert.strictEqual(done.status, 'completed');
			assert.ok(claudeCalls >= 1, 'Primary provider should be attempted first');
			assert.strictEqual(codexCalls, 1, 'Fallback provider should complete the task');
			assert.strictEqual(done.tasks[0].assigned?.provider, 'openai');

			// Manual reassignment test
			const m2 = h.orchestrator.createMission({
				title: 'Manual Reassignment',
				objective: 'Reassign draft task before running',
				workspaceRoot: repo,
				tasks: [
					{
						id: 't-reassign',
						title: 'Reassignable task',
						assignmentOverride: { provider: 'anthropic', engine: 'claude-code', model: 'sim', effort: 'low' },
					},
				],
			});
			const reassigned = h.orchestrator.reassignTask(m2.id, 't-reassign', {
				provider: 'openai',
				engine: 'codex-cli',
				model: 'codex-reassigned',
				effort: 'high',
			});
			assert.strictEqual(reassigned.assignmentOverride?.engine, 'codex-cli');
			const done2 = await h.orchestrator.runMission(m2.id);
			assert.strictEqual(done2.status, 'completed');
			assert.strictEqual(done2.tasks[0].assigned?.model, 'codex-reassigned');
		} finally {
			h.store.close();
			fs.rmSync(repo, { recursive: true, force: true });
			fs.rmSync(tmpHome, { recursive: true, force: true });
		}
	});

	it('Scenario 7: blocks sensitive actions at runtime until human approval and hard-blocks destructive git commands', async () => {
		const repo = initTempGitRepo('ask-orch-s7-');
		const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-home-s7-'));
		let executedAfterApproval = false;

		const adapters = new AdapterRegistry();
		adapters.register(
			createSimulatedAdapter('codex-cli', 'openai', async (req) => {
				executedAfterApproval = true;
				fs.writeFileSync(path.join(req.cwd, 'release.txt'), 'ready to push\n', 'utf-8');
				return { summary: 'Executed gated task after human approval' };
			}),
		);
		adapters.register(new DeterministicLocalAdapter());

		const policy: AskPolicyConfig = DEFAULT_ASK_POLICY;
		const enforcer = new PolicyEnforcer(policy);
		assert.strictEqual(enforcer.evaluateShellCommand('git reset --hard HEAD~1').allowed, false);
		assert.strictEqual(enforcer.evaluateShellCommand('git push --force origin main').allowed, false);
		assert.strictEqual(enforcer.evaluateShellCommand('git clean -fd').allowed, false);

		const h = createHarness(tmpHome, adapters);
		try {
			const m = h.orchestrator.createMission({
				title: 'Sensitive Action Gate',
				objective: 'Prepare and push release',
				workspaceRoot: repo,
				tasks: [
					{
						id: 't-push',
						title: 'Push release branch',
						sensitiveActions: ['git_push'],
						assignmentOverride: { provider: 'openai', engine: 'codex-cli', model: 'sim', effort: 'low' },
					},
				],
			});

			const gated = await h.orchestrator.runMission(m.id);
			assert.strictEqual(gated.status, 'waiting_approval');
			assert.strictEqual(executedAfterApproval, false, 'Gated task MUST NOT execute before approval');
			const pending = h.orchestrator.listApprovals('pending');
			assert.strictEqual(pending.length, 1);
			assert.strictEqual(pending[0].kind, 'git_push');

			const decided = await h.orchestrator.decideApproval(pending[0].id, 'approved', 'Approved by maintainer', true);
			assert.strictEqual(decided.approval.status, 'approved');
			assert.strictEqual(decided.mission?.status, 'completed');
			assert.strictEqual(executedAfterApproval, true);
		} finally {
			h.store.close();
			fs.rmSync(repo, { recursive: true, force: true });
			fs.rmSync(tmpHome, { recursive: true, force: true });
		}
	});

	it('exposes Mission, Approval, Peer Bus, Policy & Kit endpoints over HTTP Daemon and MCP tools', async () => {
		const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-daemon-orch-'));
		const prevHome = process.env.COCRUTV_HOME;
		process.env.COCRUTV_HOME = tmpHome;
		const core = new CocrutvCore({ dbPath: path.join(tmpHome, 'state.db') });
		const server = new CocrutvDaemonServer(core, { host: '127.0.0.1', port: 0, token: 'test-tok' });
		try {
			await server.start();
			const baseUrl = server.getUrl()!;
			const auth = { Authorization: 'Bearer test-tok' };

			// Create a deterministic local mission via REST API
			const created = await makeHttpRequest(`${baseUrl}/api/v1/missions`, 'POST', auth, {
				title: 'Deterministic REST Mission',
				objective: 'Echo check',
				workspaceRoot: tmpHome,
				tasks: [
					{
						id: 'det-1',
						title: 'Run deterministic node check',
						role: 'tester',
						command: 'node -e "console.log(40 + 2)"',
						assignmentOverride: { provider: 'local', engine: 'deterministic-local', model: 'local', effort: 'low' },
					},
				],
			});
			assert.strictEqual(created.status, 201);
			const missionId = (created.data.mission as { id: string }).id;
			assert.ok(missionId.startsWith('mission-'));

			// Start and wait for deterministic completion
			const started = await makeHttpRequest(
				`${baseUrl}/api/v1/missions/${missionId}/start`,
				'POST',
				auth,
				{ wait: true },
			);
			assert.strictEqual(started.status, 200);
			assert.strictEqual((started.data.mission as { status: string }).status, 'completed');

			// Policy, Engines, Profiles & Peer Bus REST checks
			const polRes = await makeHttpRequest(`${baseUrl}/api/v1/policy`, 'GET', auth);
			assert.strictEqual(polRes.status, 200);
			assert.ok((polRes.data.validation as { valid: boolean }).valid);

			const profRes = await makeHttpRequest(`${baseUrl}/api/v1/kit/profiles`, 'GET', auth);
			assert.strictEqual(profRes.status, 200);

			// MCP tools: ask_mission_status & ask_send_peer & ask_read_inbox
			core.peers.registerPeer({
				identity: 'agent-alpha',
				alias: 'alpha',
				provider: 'claude',
				engine: 'claude-code',
				role: 'implementer',
			});
			const sendResp = await core.mcp.handleRequest({
				jsonrpc: '2.0',
				id: 1,
				method: 'tools/call',
				params: {
					name: 'ask_send_peer',
					arguments: { fromId: 'agent-beta', to: 'alpha', subject: 'Contract ready', body: 'Schema v1 done' },
				},
			});
			assert.ok(!sendResp?.error);
			const inboxResp = await core.mcp.handleRequest({
				jsonrpc: '2.0',
				id: 2,
				method: 'tools/call',
				params: { name: 'ask_read_inbox', arguments: { peerId: 'alpha' } },
			});
			const inboxText = ((inboxResp?.result as { content?: Array<{ text?: string }> })?.content?.[0]?.text) || '';
			assert.ok(inboxText.includes('Contract ready'));
			assert.ok(inboxText.includes('peer_agent_untrusted'));
		} finally {
			await server.stop();
			core.dispose();
			if (prevHome === undefined) {
				delete process.env.COCRUTV_HOME;
			} else {
				process.env.COCRUTV_HOME = prevHome;
			}
			fs.rmSync(tmpHome, { recursive: true, force: true });
		}
	});
});
