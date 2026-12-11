import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { describe, it } from 'node:test';
import { AgentCoordinator } from '../core/agentCoordinator';
import { LocalLlmBridge } from '../core/localLlmBridge';
import { SessionLockEngine } from '../core/lockEngine';
import {
	buildExampleDevAutonomyMandates,
	MandateManager,
	NON_DELEGATABLE_MANDATE_CONSTRAINTS,
} from '../core/mandateManager';
import { classifyTaskFailure, MissionOrchestrator, type TaskFailureCategory } from '../core/orchestrator';
import { PeerMessageBus } from '../core/peerBus';
import { ProjectGraphStore } from '../core/projectGraph';
import { StateStore } from '../core/stateStore';
import type { AgentTaskExecutionResult } from '../core/providerAdapters';
import type { QualificationRunReport } from '../core/qualificationLoop';

function makeExecRes(overrides: Partial<AgentTaskExecutionResult> = {}): AgentTaskExecutionResult {
	return {
		ok: false,
		executionMode: 'deterministic',
		provider: 'local',
		engine: 'deterministic-local',
		modelRequested: 'none',
		effort: 'low',
		exitCode: 1,
		durationMs: 50,
		summary: 'failed',
		stdout: '',
		stderr: '',
		...overrides,
	};
}

function createHarness(workspaceRoot: string) {
	void workspaceRoot;
	const store = new StateStore(':memory:');
	const lockEngine = new SessionLockEngine({ store, debounceMinMs: 5, debounceMaxMs: 10 });
	const agents = new AgentCoordinator({ store, lockEngine });
	const graph = new ProjectGraphStore(store);
	const llmBridge = new LocalLlmBridge(() => '', () => '');
	const peers = new PeerMessageBus(store);
	const orchestrator = new MissionOrchestrator({ store, lockEngine, agents, graph, llmBridge, peers });
	return { store, lockEngine, agents, graph, peers, orchestrator };
}

describe('P0/P1 Failure Taxonomy, External Reconciliation, Clean Closure & Persistent Mandates', () => {

	it('classifies all 10 TaskFailureCategory values accurately without conflating exit 1 or exit 0 unqualified with adapter_unavailable', () => {
		const cases: Array<{ label: string; input: Parameters<typeof classifyTaskFailure>[0]; expected: TaskFailureCategory }> = [
			{
				label: 'adapter_unavailable',
				input: { noAdapterFromStart: true },
				expected: 'adapter_unavailable',
			},
			{
				label: 'interrupted',
				input: { aborted: true },
				expected: 'interrupted',
			},
			{
				label: 'timeout',
				input: { execRes: makeExecRes({ error: 'Command timed out after 30000ms' }) },
				expected: 'timeout',
			},
			{
				label: 'quota_exhausted',
				input: { execRes: makeExecRes({ quotaExhausted: true, error: '429 rate limit exceeded' }) },
				expected: 'quota_exhausted',
			},
			{
				label: 'invalid_command',
				input: { execRes: makeExecRes({ exitCode: 127, stderr: 'foo: command not found' }) },
				expected: 'invalid_command',
			},
			{
				label: 'parse_error',
				input: { execRes: makeExecRes({ exitCode: 1, error: 'Unexpected token in JSON output' }) },
				expected: 'parse_error',
			},
			{
				label: 'test_failed',
				input: { execRes: makeExecRes({ exitCode: 1, stdout: '2 failing tests in mocha suite' }) },
				expected: 'test_failed',
			},
			{
				label: 'process_failed',
				input: { execRes: makeExecRes({ exitCode: 1, stderr: 'Runtime crash: ECONNREFUSED' }) },
				expected: 'process_failed',
			},
			{
				label: 'invalid_contract',
				input: {
					execRes: makeExecRes({ ok: true, exitCode: 0 }),
					qualReport: {
						iteration: 1,
						passed: false,
						summary: 'Contract schema mismatch',
						failureSignature: 'contract:fail',
						timestamp: Date.now(),
						outcomes: [{ criterionId: 'c1', kind: 'contract', label: 'API Contract', passed: false, durationMs: 10, output: 'missing field' }],
						integrityViolations: [],
					} as QualificationRunReport,
				},
				expected: 'invalid_contract',
			},
			{
				label: 'execution_succeeded_unqualified',
				input: {
					execRes: makeExecRes({ ok: true, exitCode: 0 }),
					qualReport: {
						iteration: 1,
						passed: false,
						summary: 'Lint failed',
						failureSignature: 'lint:fail',
						timestamp: Date.now(),
						outcomes: [{ criterionId: 'l1', kind: 'lint', label: 'ESLint', passed: false, durationMs: 10, output: 'unused var' }],
						integrityViolations: [],
					} as QualificationRunReport,
				},
				expected: 'execution_succeeded_unqualified',
			},
		];

		for (const c of cases) {
			const res = classifyTaskFailure(c.input);
			assert.strictEqual(res.category, c.expected, `Case '${c.label}' classified as '${res.category}' instead of '${c.expected}'`);
		}
	});

	it('never masks real exit-code-1 or exit-code-0-unqualified failures as "No available execution adapter"', async () => {
		const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-fail-tax-'));
		const { orchestrator, store } = createHarness(tmpWs);
		try {
			const mission = orchestrator.createMission({
				title: 'Reproduce v5.0.0 bug',
				objective: 'Ensure exit 1 and exit 0 unqualified produce accurate arbitrations',
				workspaceRoot: tmpWs,
				policyOverride: {
					budgets: { maxTaskRetries: 0, maxQualificationIterations: 1, noProgressThreshold: 1, maxMissionDurationMs: 60000 },
					git: { strategy: 'shared_locked', autoCommitVerifiedTasks: false, branchPrefix: 'ask/' },
				},
				tasks: [
					{
						id: 't-exit1',
						title: 'Fails with exit code 1',
						executionKind: 'deterministic_mechanical',
						command: 'node -e "console.error(\'boom failure\'); process.exit(1)"',
						assignmentOverride: { provider: 'local', engine: 'deterministic-local', model: 'none', effort: 'low' },
					},
					{
						id: 't-exit0-unqual',
						title: 'Exits 0 but fails qualification check',
						executionKind: 'deterministic_mechanical',
						command: 'node -e "console.log(\'done\')"',
						assignmentOverride: { provider: 'local', engine: 'deterministic-local', model: 'none', effort: 'low' },
						qualificationCriteria: [
							{ id: 'crit-lint-1', kind: 'lint', label: 'Must check marker', command: 'node -e "process.exit(1)"' },
						],
					},
				],
			});

			const after = await orchestrator.runMission(mission.id);
			assert.strictEqual(after.status, 'waiting_approval');

			const approvals = orchestrator.listApprovals('pending');
			const ap1 = approvals.find((a) => a.taskId === 't-exit1');
			const ap2 = approvals.find((a) => a.taskId === 't-exit0-unqual');

			assert.ok(ap1, 'Expected arbitration for t-exit1');
			assert.strictEqual(ap1.failureCategory, 'process_failed');
			assert.ok(!ap1.reason.includes('No available execution adapter'), `Must NOT mask exit 1: ${ap1.reason}`);

			assert.ok(ap2, 'Expected arbitration for t-exit0-unqual');
			assert.strictEqual(ap2.failureCategory, 'execution_succeeded_unqualified');
			assert.ok(!ap2.reason.includes('No available execution adapter'), `Must NOT mask exit 0 unqualified: ${ap2.reason}`);
			assert.ok((ap2.risksAndConsequences ?? []).length > 0, 'Rich arbitration must include risksAndConsequences');
			assert.ok((ap2.actionChoices ?? []).length >= 3, 'Rich arbitration must include understandable actionChoices');
		} finally {
			store.close();
			fs.rmSync(tmpWs, { recursive: true, force: true });
		}
	});

	it('reconciles externally completed tasks ONLY with verifiable Git/artifact/command proof and cleanly closes missions', async () => {
		const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-reconcile-'));
		execFileSync('git', ['init'], { cwd: tmpWs, stdio: 'pipe' });
		execFileSync('git', ['config', 'user.email', 'test@ask.local'], { cwd: tmpWs, stdio: 'pipe' });
		execFileSync('git', ['config', 'user.name', 'ASK Test'], { cwd: tmpWs, stdio: 'pipe' });
		fs.writeFileSync(path.join(tmpWs, 'deliverable.txt'), 'verified output\n', 'utf-8');
		execFileSync('git', ['add', 'deliverable.txt'], { cwd: tmpWs, stdio: 'pipe' });
		execFileSync('git', ['commit', '-m', 'feat: external completion'], { cwd: tmpWs, stdio: 'pipe' });
		const realSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tmpWs, encoding: 'utf-8' }).trim();

		const { orchestrator, store } = createHarness(tmpWs);
		try {
			const mission = orchestrator.createMission({
				title: 'External Reconciliation & Clean Closure',
				objective: 'Verify proof-backed reconciliation and honest closure',
				workspaceRoot: tmpWs,
				policyOverride: {
					git: { strategy: 'shared_locked', autoCommitVerifiedTasks: false, branchPrefix: 'ask/' },
				},
				tasks: [
					{ id: 't1', title: 'External task', executionKind: 'deterministic_mechanical', command: 'node -e "process.exit(1)"' },
					{ id: 't2', title: 'Downstream task', dependsOn: ['t1'], executionKind: 'deterministic_mechanical', command: 'node -e "console.log(42)"' },
				],
			});

			// 1. Refuse fake proof (never falsifies DAG!)
			await assert.rejects(
				() =>
					orchestrator.reconcileExternalTask(mission.id, 't1', {
						note: 'Trust me it is done',
						commitSha: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
					}),
				/commit|proof|does not exist/i,
			);

			// 2. Accept ONLY verified commit SHA + real artifact SHA-256 + passing verification command
			const rec = await orchestrator.reconcileExternalTask(mission.id, 't1', {
				note: 'Completed externally and verified',
				actorId: 'human-operator',
				commitSha: realSha,
				artifactPaths: ['deliverable.txt'],
				verificationCommand: 'node -e "process.exit(0)"',
			});
			assert.strictEqual(rec.task.status, 'completed');
			assert.strictEqual(rec.reconciliation.verifiedCommitSha, realSha);
			assert.strictEqual(rec.reconciliation.verifiedArtifacts?.length, 1);

			// 3. Clean closure on another partially completed mission without falsifying incomplete tasks
			const m2 = orchestrator.createMission({
				title: 'Superseded Mission',
				objective: 'Close cleanly with partial progress',
				workspaceRoot: tmpWs,
				tasks: [
					{ id: 'a', title: 'Done step', command: 'node -v' },
					{ id: 'b', title: 'Pending step', dependsOn: ['a'], command: 'node -v' },
				],
			});
			const closed = orchestrator.closeMission(m2.id, {
				reason: 'abandoned',
				note: 'Replaced by new plan',
				closedBy: 'human',
			});
			assert.strictEqual(closed.status, 'abandoned');
			assert.strictEqual(closed.closureReport?.incompleteTaskIds.length, 2);
			assert.ok(closed.tasks.every((t) => t.status !== 'completed'), 'Clean closure must NEVER falsify incomplete tasks as completed');
		} finally {
			store.close();
			fs.rmSync(tmpWs, { recursive: true, force: true });
		}
	});

	it('enforces persistent revocable mandates, blocks self-privilege-elevation, and preserves non-delegatable human boundaries', async () => {
		const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-mandates-'));
		const { orchestrator, store } = createHarness(tmpWs);
		try {
			const mm = new MandateManager(store);

			// 1. Agents/orchestrators/peers can NEVER self-grant mandates
			assert.throws(
				() =>
					mm.grantMandate(
						{ name: 'Self grant', actions: ['git_push_work_branch'], repo: tmpWs, environment: 'dev' },
						{ authority: 'orchestrator', actorId: 'orch-1' },
					),
				/Privilege escalation blocked/,
			);

			// 2. Non-delegatable constraints (main, prod, secrets, release_publish, destructive_real_data) are ALWAYS rejected
			for (const forbidden of NON_DELEGATABLE_MANDATE_CONSTRAINTS) {
				assert.throws(
					() =>
						mm.grantMandate(
							{ name: `Try ${forbidden}`, actions: [forbidden], repo: tmpWs, environment: 'dev' },
							{ authority: 'human', actorId: 'human-1' },
						),
					/Non-delegatable/,
				);
			}
			assert.throws(
				() =>
					mm.grantMandate(
						{ name: 'Try prod env', actions: ['deploy_preprod'], repo: tmpWs, environment: 'prod' },
						{ authority: 'human', actorId: 'human-1' },
					),
				/Non-delegatable/,
			);
			assert.throws(
				() =>
					mm.grantMandate(
						{ name: 'Try main branch', actions: ['merge_to_dev'], repo: tmpWs, targetBranchPattern: 'main', environment: 'dev' },
						{ authority: 'human', actorId: 'human-1' },
					),
				/Non-delegatable/,
			);

			// 3. Install example configurable dev autonomy preset -> working branch push, PR open, qualified merge to dev succeed without re-prompting!
			const presets = buildExampleDevAutonomyMandates(tmpWs);
			const granted = presets.map((p) => mm.grantMandate(p, { authority: 'human', actorId: 'human-1' }));
			assert.ok(granted.length >= 3);

			const pushCheck = mm.evaluate({
				actorIdentity: 'orch-1',
				actorRole: 'orchestrator',
				action: 'git_push_work_branch',
				repo: tmpWs,
				sourceBranch: 'ask/task-1',
				environment: 'dev',
			});
			assert.strictEqual(pushCheck.authorized, true);

			const devMergeQualified = mm.evaluate({
				actorIdentity: 'orch-1',
				actorRole: 'orchestrator',
				action: 'merge_to_dev',
				repo: tmpWs,
				targetBranch: 'dev',
				environment: 'preprod',
				qualificationPassed: true,
			});
			assert.strictEqual(devMergeQualified.authorized, true);

			// Precondition failure (qualificationPassed = false) is NOT authorized!
			const devMergeUnqualified = mm.evaluate({
				actorIdentity: 'orch-1',
				actorRole: 'orchestrator',
				action: 'merge_to_dev',
				repo: tmpWs,
				targetBranch: 'dev',
				environment: 'preprod',
				qualificationPassed: false,
			});
			assert.strictEqual(devMergeUnqualified.authorized, false);

			// 4. Revocation immediately removes authorization
			mm.revokeMandate(granted[0].id, { authority: 'human', actorId: 'human-1' }, 'Done with sprint');
			const afterRevoke = mm.evaluate({
				actorIdentity: 'orch-1',
				actorRole: 'orchestrator',
				action: 'git_push_work_branch',
				repo: tmpWs,
				sourceBranch: 'ask/task-1',
				environment: 'dev',
			});
			assert.strictEqual(afterRevoke.authorized, false);

			// 5. Simultaneous parallel missions execute independently without blocking each other
			const [mA, mB] = [
				orchestrator.createMission({
					title: 'Parallel A',
					objective: 'Run A',
					workspaceRoot: tmpWs,
					policyOverride: { git: { strategy: 'shared_locked', autoCommitVerifiedTasks: false, branchPrefix: 'ask/' } },
					tasks: [{ id: 'a1', title: 'Task A1', command: 'node -e "console.log(\'A\')"' }],
				}),
				orchestrator.createMission({
					title: 'Parallel B',
					objective: 'Run B',
					workspaceRoot: tmpWs,
					policyOverride: { git: { strategy: 'shared_locked', autoCommitVerifiedTasks: false, branchPrefix: 'ask/' } },
					tasks: [{ id: 'b1', title: 'Task B1', command: 'node -e "console.log(\'B\')"' }],
				}),
			];
			const [resA, resB] = await Promise.all([orchestrator.runMission(mA.id), orchestrator.runMission(mB.id)]);
			assert.strictEqual(resA.status, 'completed');
			assert.strictEqual(resB.status, 'completed');
		} finally {
			store.close();
			fs.rmSync(tmpWs, { recursive: true, force: true });
		}
	});
});
