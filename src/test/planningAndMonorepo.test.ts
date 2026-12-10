import * as assert from 'assert';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it } from 'node:test';
import { AgentCoordinator } from '../core/agentCoordinator';
import { LocalLlmBridge } from '../core/localLlmBridge';
import { SessionLockEngine } from '../core/lockEngine';
import {
	inspectProjectForPlanning,
	MissionOrchestrator,
} from '../core/orchestrator';
import { PeerMessageBus } from '../core/peerBus';
import {
	DEFAULT_ASK_POLICY,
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
import {
	listSubmodulePointers,
	verifyUserRepoUntouched,
} from '../core/workspaceIsolation';

function safeRm(target: string): void {
	try {
		fs.rmSync(target, { recursive: true, force: true });
	} catch {
		/* Windows transient handle cleanup */
	}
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
				sessionId: `sim-${engineId}-${Date.now()}`,
				exitCode: partial.exitCode ?? (partial.ok === false ? 1 : 0),
				durationMs: Date.now() - started,
				summary: partial.summary ?? `Completed ${req.taskId}`,
				stdout: partial.stdout ?? '',
				stderr: partial.stderr ?? '',
				error: partial.error,
				tokensUsed: 150,
				costUsd: 0.003,
			};
		},
	};
}

function initMonorepoWithSubmodule(rootBase: string): {
	monorepoDir: string;
	submoduleOriginDir: string;
	submoduleSecondCommit: string;
} {
	const submoduleOriginDir = path.join(rootBase, 'shared-sub-origin');
	const monorepoDir = path.join(rootBase, 'monorepo');
	fs.mkdirSync(submoduleOriginDir, { recursive: true });
	fs.mkdirSync(monorepoDir, { recursive: true });

	// 1. Create a real local Git repository to act as a Git submodule
	execFileSync('git', ['init', '-b', 'main'], { cwd: submoduleOriginDir, stdio: 'ignore' });
	execFileSync('git', ['config', 'user.email', 'sub@example.com'], { cwd: submoduleOriginDir, stdio: 'ignore' });
	execFileSync('git', ['config', 'user.name', 'Sub Author'], { cwd: submoduleOriginDir, stdio: 'ignore' });
	fs.writeFileSync(path.join(submoduleOriginDir, 'VERSION'), '1.0.0\n', 'utf-8');
	execFileSync('git', ['add', '.'], { cwd: submoduleOriginDir, stdio: 'ignore' });
	execFileSync('git', ['commit', '-m', 'sub v1'], { cwd: submoduleOriginDir, stdio: 'ignore' });
	const firstSubSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: submoduleOriginDir, encoding: 'utf-8' }).trim();

	// Add a second commit to origin so we can test unauthorized submodule pointer drift
	fs.writeFileSync(path.join(submoduleOriginDir, 'VERSION'), '2.0.0\n', 'utf-8');
	execFileSync('git', ['add', '.'], { cwd: submoduleOriginDir, stdio: 'ignore' });
	execFileSync('git', ['commit', '-m', 'sub v2'], { cwd: submoduleOriginDir, stdio: 'ignore' });
	const secondSubSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: submoduleOriginDir, encoding: 'utf-8' }).trim();

	// 2. Create monorepo with packages/contracts, packages/service-a, packages/service-b
	execFileSync('git', ['init', '-b', 'main'], { cwd: monorepoDir, stdio: 'ignore' });
	execFileSync('git', ['config', 'user.email', 'mono@example.com'], { cwd: monorepoDir, stdio: 'ignore' });
	execFileSync('git', ['config', 'user.name', 'Mono Author'], { cwd: monorepoDir, stdio: 'ignore' });

	fs.mkdirSync(path.join(monorepoDir, 'packages', 'contracts'), { recursive: true });
	fs.mkdirSync(path.join(monorepoDir, 'packages', 'service-a'), { recursive: true });
	fs.mkdirSync(path.join(monorepoDir, 'packages', 'service-b'), { recursive: true });

	fs.writeFileSync(
		path.join(monorepoDir, 'package.json'),
		JSON.stringify(
			{
				name: 'ask-demo-monorepo',
				private: true,
				workspaces: ['packages/*'],
				scripts: {
					test: 'node verify-all.js',
				},
			},
			null,
			2,
		),
		'utf-8',
	);
	fs.writeFileSync(
		path.join(monorepoDir, 'packages', 'contracts', 'api.json'),
		JSON.stringify({ version: 1, fields: ['id'] }, null, 2),
		'utf-8',
	);
	fs.writeFileSync(
		path.join(monorepoDir, 'packages', 'contracts', 'CHANGELOG.md'),
		'# Changelog\nCURRENT_RELEASE=v1\n',
		'utf-8',
	);
	fs.writeFileSync(
		path.join(monorepoDir, 'packages', 'service-a', 'consumer.js'),
		'module.exports = { version: 1, reads: ["id"] };\n',
		'utf-8',
	);
	fs.writeFileSync(
		path.join(monorepoDir, 'packages', 'service-b', 'consumer.js'),
		'module.exports = { version: 1, reads: ["id"] };\n',
		'utf-8',
	);
	fs.writeFileSync(
		path.join(monorepoDir, 'verify-all.js'),
		[
			'const fs = require("fs");',
			'const api = JSON.parse(fs.readFileSync("./packages/contracts/api.json", "utf8"));',
			'const a = require("./packages/service-a/consumer.js");',
			'if (api.version === 2 && !a.reads.includes("tenantId")) {',
			'  console.error("service-a missing tenantId field");',
			'  process.exit(1);',
			'}',
			'console.log("OK");',
		].join('\n'),
		'utf-8',
	);

	// Attach real submodule pinned to firstSubSha
	execFileSync(
		'git',
		['-c', 'protocol.file.allow=always', 'submodule', 'add', submoduleOriginDir, 'libs/shared-sub'],
		{ cwd: monorepoDir, stdio: 'ignore' },
	);
	execFileSync('git', ['checkout', firstSubSha], {
		cwd: path.join(monorepoDir, 'libs', 'shared-sub'),
		stdio: 'ignore',
	});
	execFileSync('git', ['add', '.'], { cwd: monorepoDir, stdio: 'ignore' });
	execFileSync('git', ['commit', '-m', 'Initial monorepo with pinned submodule'], { cwd: monorepoDir, stdio: 'ignore' });

	return { monorepoDir, submoduleOriginDir, submoduleSecondCommit: secondSubSha };
}

describe('intelligent planning, dynamic DAG revision & realistic monorepo + submodule scenario', () => {
	it('plans with deterministic presets OR user-selected LLM orchestrator and supports safe mid-mission DAG revision', async () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-plan-'));
		const tmpHome = path.join(tmpRoot, 'home');
		fs.mkdirSync(tmpHome, { recursive: true });

		try {
			const { monorepoDir } = initMonorepoWithSubmodule(tmpRoot);
			const snapshot = inspectProjectForPlanning(monorepoDir);
			assert.ok(snapshot.workspaces.includes('packages/*'));
			assert.ok(snapshot.submodules.includes('libs/shared-sub'));

			const store = new StateStore(path.join(tmpHome, 'state.db'));
			const locks = new SessionLockEngine({ store, debounceMinMs: 0, debounceMaxMs: 0 });
			const agents = new AgentCoordinator({ store, lockEngine: locks });
			const graph = new ProjectGraphStore(store);
			const llmBridge = new LocalLlmBridge(
				() => 'http://127.0.0.1:11434',
				() => 'qwen2.5-coder:7b',
			);
			const peers = new PeerMessageBus(store);

			let observedPlannerRole = '';
			let observedPlannerModel = '';
			let returnInvalidJson = false;

			const adapters = new AdapterRegistry();
			adapters.register(new DeterministicLocalAdapter());
			adapters.register(
				createSimAdapter('codex-cli', 'openai', async (req) => {
					observedPlannerRole = req.role;
					observedPlannerModel = req.assignment.model;
					if (returnInvalidJson) {
						return { ok: true, summary: 'Sorry I cannot produce JSON right now.' };
					}
					return {
						ok: true,
						summary: JSON.stringify({
							tasks: [
								{
									id: 'evolve-contract',
									title: 'Evolve API contract v2',
									role: 'architect',
									complexity: 'medium',
									dependsOn: [],
									writeScopes: ['packages/contracts/**'],
									executionKind: 'delegated_agent',
									contractOutputs: ['api-v2'],
								},
								{
									id: 'lint-check',
									title: 'Deterministic smoke verification',
									role: 'tester',
									complexity: 'low',
									dependsOn: ['evolve-contract'],
									writeScopes: [],
									executionKind: 'deterministic_mechanical',
									command: 'node -e "console.log(\'deterministic\')"',
								},
								{
									id: 'audit-final',
									title: 'Independent audit',
									role: 'auditor',
									complexity: 'medium',
									dependsOn: ['lint-check'],
									writeScopes: [],
									executionKind: 'delegated_agent',
								},
							],
						}),
					};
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

			// 1. Deterministic workflow preset (zero LLM calls)
			const detPlan = await orch.planMissionWithOrchestrator({
				objective: 'Roll out API v2 across monorepo consumers',
				workspaceRoot: monorepoDir,
				planningMode: 'deterministic_workflow',
				workflowPreset: 'contract_fanout',
			});
			assert.strictEqual(detPlan.mission.planningMode, 'deterministic_workflow');
			assert.strictEqual(detPlan.fellBackToDeterministic, false);
			assert.strictEqual(observedPlannerRole, '', 'Deterministic workflow must NOT invoke an LLM');
			assert.ok(detPlan.mission.tasks.length >= 4);

			// 2. LLM-assisted planning with user-selected orchestrator model
			const llmPlan = await orch.planMissionWithOrchestrator({
				objective: 'Add tenantId to API v2 and validate consumers',
				workspaceRoot: monorepoDir,
				planningMode: 'llm_assisted',
				orchestratorModel: { provider: 'openai', engine: 'codex-cli', model: 'gpt-5.4-custom-orch', effort: 'high' },
			});
			assert.strictEqual(llmPlan.mission.planningMode, 'llm_assisted');
			assert.strictEqual(llmPlan.fellBackToDeterministic, false);
			assert.strictEqual(observedPlannerRole, 'orchestrator', 'Planner must execute under read-only orchestrator role');
			assert.strictEqual(observedPlannerModel, 'gpt-5.4-custom-orch', 'User-selected orchestrator model must be honored');
			assert.strictEqual(llmPlan.mission.tasks.find((t) => t.id === 'lint-check')?.executionKind, 'deterministic_mechanical');
			assert.strictEqual(llmPlan.mission.tasks.find((t) => t.id === 'evolve-contract')?.executionKind, 'delegated_agent');

			// 3. Fallback to deterministic when LLM returns unusable output
			returnInvalidJson = true;
			const fallbackPlan = await orch.planMissionWithOrchestrator({
				objective: 'Fallback check',
				workspaceRoot: monorepoDir,
				planningMode: 'llm_assisted',
				orchestratorModel: { provider: 'openai', engine: 'codex-cli', model: 'gpt-5.4' },
			});
			assert.strictEqual(fallbackPlan.fellBackToDeterministic, true);
			assert.strictEqual(fallbackPlan.mission.planningMode, 'deterministic_workflow');

			// 4. Mid-mission dynamic DAG revision: mark task 1 completed, revise remaining DAG
			const m = llmPlan.mission;
			m.tasks[0].status = 'completed';
			store.saveMissionJson(m.id, JSON.stringify(m), Date.now());

			// Refuses mutating completed task
			assert.throws(
				() =>
					orch.reviseMissionDag(m.id, {
						reason: 'illegal edit of completed task',
						updateTasks: [{ id: 'evolve-contract', title: 'Changed' }],
					}),
				/Cannot modify task 'evolve-contract' in state 'completed'/,
			);

			// Refuses cycle introduction
			assert.throws(
				() =>
					orch.reviseMissionDag(m.id, {
						reason: 'cycle check',
						updateTasks: [{ id: 'lint-check', dependsOn: ['audit-final'] }],
					}),
				/cycle/i,
			);

			// Valid mid-mission revision: add migration task discovered during contract work + rewire audit
			const revised = orch.reviseMissionDag(m.id, {
				reason: 'Discovered consumer-b requires backward-compat shim',
				addTasks: [
					{
						id: 'compat-shim',
						title: 'Add backward-compat shim for service-b',
						role: 'implementer',
						dependsOn: ['evolve-contract'],
						writeScopes: ['packages/service-b/**'],
					},
				],
				updateTasks: [
					{
						id: 'audit-final',
						dependsOn: ['lint-check', 'compat-shim'],
					},
				],
			});
			assert.strictEqual(revised.revision.addedTasks[0], 'compat-shim');
			assert.strictEqual(revised.revision.updatedTasks[0], 'audit-final');
			assert.strictEqual(revised.mission.dagRevisions?.length, 1);
			assert.ok(revised.mission.tasks.some((t) => t.id === 'compat-shim'));
			store.close();
		} finally {
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});

	it('executes full monorepo + submodule mission (parallel consumers, fix loop, independent audit, deliberate conflict, stacked branches, final approval) while protecting user branch, WIP & submodule pointers', async () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-monorepo-'));
		const tmpHome = path.join(tmpRoot, 'home');
		fs.mkdirSync(tmpHome, { recursive: true });
		let store: StateStore | undefined;

		try {
			const { monorepoDir, submoduleSecondCommit } = initMonorepoWithSubmodule(tmpRoot);

			// Leave uncommitted user work on main to prove ASK never touches/resets it
			const userWipFile = path.join(monorepoDir, 'USER_WIP.txt');
			fs.writeFileSync(userWipFile, 'My precious uncommitted local notes\n', 'utf-8');
			const baselineSubPointers = listSubmodulePointers(monorepoDir);
			assert.ok(baselineSubPointers['libs/shared-sub'], 'Baseline submodule pointer must be captured');

			store = new StateStore(path.join(tmpHome, 'state.db'));
			const locks = new SessionLockEngine({ store, debounceMinMs: 0, debounceMaxMs: 0 });
			const agents = new AgentCoordinator({ store, lockEngine: locks });
			const graph = new ProjectGraphStore(store);
			const llmBridge = new LocalLlmBridge(
				() => 'http://127.0.0.1:11434',
				() => 'qwen2.5-coder:7b',
			);
			const peers = new PeerMessageBus(store);

			let serviceAAttempt = 0;
			let activeConsumers = 0;
			let maxParallelConsumers = 0;
			let auditProvider = '';

			const adapters = new AdapterRegistry();
			adapters.register(new DeterministicLocalAdapter());

			adapters.register(
				createSimAdapter('claude-code', 'anthropic', async (req) => {
					if (req.taskId === 'contract-v2') {
						fs.writeFileSync(
							path.join(req.cwd, 'packages', 'contracts', 'api.json'),
							JSON.stringify({ version: 2, fields: ['id', 'tenantId'] }, null, 2),
							'utf-8',
						);
						return { ok: true, summary: 'Contract upgraded to v2 with tenantId' };
					}
					if (req.taskId === 'consumer-a') {
						activeConsumers++;
						maxParallelConsumers = Math.max(maxParallelConsumers, activeConsumers);
						await new Promise((r) => setTimeout(r, 80));
						serviceAAttempt++;
						// Attempt 1 intentionally omits tenantId so qualification fails and triggers fix loop!
						const reads = serviceAAttempt === 1 ? ['id'] : ['id', 'tenantId'];
						fs.writeFileSync(
							path.join(req.cwd, 'packages', 'service-a', 'consumer.js'),
							`module.exports = { version: 2, reads: ${JSON.stringify(reads)} };\n`,
							'utf-8',
						);
						activeConsumers--;
						return { ok: true, summary: `Updated service-a (attempt ${serviceAAttempt})` };
					}
					if (req.taskId === 'conflict-a') {
						fs.writeFileSync(
							path.join(req.cwd, 'packages', 'contracts', 'CHANGELOG.md'),
							'# Changelog\nCURRENT_RELEASE=v2-from-branch-A\n',
							'utf-8',
						);
						return { ok: true, summary: 'Edited CHANGELOG on branch A' };
					}
					if (req.taskId === 'rogue-submodule') {
						// Attempt unauthorized submodule pointer mutation!
						execFileSync('git', ['update-index', '--cacheinfo', `160000,${submoduleSecondCommit},libs/shared-sub`], {
							cwd: req.cwd,
							stdio: 'ignore',
						});
						return { ok: true, summary: 'Attempted to bump submodule pointer' };
					}
					if (req.role === 'auditor') {
						auditProvider = 'anthropic';
						return { ok: true, summary: 'Independent audit passed' };
					}
					return { ok: true };
				}),
			);

			adapters.register(
				createSimAdapter('codex-cli', 'openai', async (req) => {
					if (req.taskId === 'consumer-b') {
						activeConsumers++;
						maxParallelConsumers = Math.max(maxParallelConsumers, activeConsumers);
						await new Promise((r) => setTimeout(r, 80));
						fs.writeFileSync(
							path.join(req.cwd, 'packages', 'service-b', 'consumer.js'),
							'module.exports = { version: 2, reads: ["id", "tenantId"] };\n',
							'utf-8',
						);
						activeConsumers--;
						return { ok: true, summary: 'Updated service-b for API v2' };
					}
					if (req.taskId === 'conflict-b') {
						fs.writeFileSync(
							path.join(req.cwd, 'packages', 'contracts', 'CHANGELOG.md'),
							'# Changelog\nCURRENT_RELEASE=v2-from-branch-B\n',
							'utf-8',
						);
						return { ok: true, summary: 'Edited CHANGELOG on branch B' };
					}
					if (req.role === 'auditor') {
						auditProvider = 'openai';
						return { ok: true, summary: 'Independent Codex audit passed' };
					}
					return { ok: true };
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

			// --- Mission 1: Full API evolution + parallel consumers + qualification fix loop + independent audit + final publication approval ---
			const m1 = orch.createMission({
				title: 'Monorepo API v2 Evolution',
				objective: 'Evolve API contract, update consumers in parallel, qualify, audit, publish',
				workspaceRoot: monorepoDir,
				policyOverride: {
					concurrency: { ...DEFAULT_ASK_POLICY.concurrency, maxParallelTasks: 3 },
					budgets: { ...DEFAULT_ASK_POLICY.budgets, maxTaskRetries: 2 },
				},
				tasks: [
					{
						id: 'contract-v2',
						title: 'Upgrade API contract to v2',
						role: 'architect',
						writeScopes: ['packages/contracts/**'],
						assignmentOverride: { provider: 'anthropic', engine: 'claude-code' },
						contractOutputs: ['api-v2-schema'],
					},
					{
						id: 'consumer-a',
						title: 'Update service-a consumer',
						role: 'implementer',
						dependsOn: ['contract-v2'],
						writeScopes: ['packages/service-a/**'],
						assignmentOverride: { provider: 'anthropic', engine: 'claude-code' },
						qualificationCriteria: [
							{
								id: 'qual-a',
								kind: 'test',
								label: 'service-a supports tenantId',
								command: 'node -e "const a = require(\'./packages/service-a/consumer.js\'); if (!a.reads.includes(\'tenantId\')) process.exit(1);"',
							},
						],
					},
					{
						id: 'consumer-b',
						title: 'Update service-b consumer',
						role: 'implementer',
						dependsOn: ['contract-v2'],
						writeScopes: ['packages/service-b/**'],
						assignmentOverride: { provider: 'openai', engine: 'codex-cli' },
						qualificationCriteria: [
							{
								id: 'qual-b',
								kind: 'test',
								label: 'service-b supports tenantId',
								command: 'node -e "const b = require(\'./packages/service-b/consumer.js\'); if (!b.reads.includes(\'tenantId\')) process.exit(1);"',
							},
						],
					},
					{
						id: 'independent-audit',
						title: 'Independent cross-provider audit',
						role: 'auditor',
						dependsOn: ['consumer-a', 'consumer-b'],
						writeScopes: [],
						assignmentOverride: { provider: 'openai', engine: 'codex-cli' },
					},
					{
						id: 'publish-release',
						title: 'Final gated publication',
						role: 'integrator',
						dependsOn: ['independent-audit'],
						command: 'node -e "console.log(\'published v2\')"',
						sensitiveActions: ['release_publish'],
					},
				],
			});

			const pausedForPublish = await orch.runMission(m1.id);
			const taskDiag = JSON.stringify(
				pausedForPublish.tasks.map((t) => ({ id: t.id, status: t.status, err: t.lastError, files: t.filesModified })),
			);
			assert.strictEqual(pausedForPublish.status, 'waiting_approval', `Final publication must pause for human approval: ${taskDiag}`);
			assert.strictEqual(serviceAAttempt, 2, `consumer-a must fail attempt 1 and self-heal on attempt 2: ${taskDiag}`);
			assert.ok(maxParallelConsumers >= 2, `Expected consumer-a and consumer-b to run in parallel (observed max=${maxParallelConsumers})`);
			assert.strictEqual(auditProvider, 'openai', 'Independent auditor ran on distinct provider');

			const pubApproval = orch.listApprovals('pending').find((a) => a.missionId === m1.id && a.taskId === 'publish-release');
			assert.ok(pubApproval, 'Expected pending release_publish approval');
			await orch.decideApproval(pubApproval!.id, 'approved', 'Approved for final publish', false);
			const completedM1 = await orch.runMission(m1.id);
			assert.strictEqual(completedM1.status, 'completed');
			assert.ok(completedM1.integration?.stackedPrManifest.length && completedM1.integration.stackedPrManifest.length >= 3, 'Stacked PR manifest must list task branches');
			assert.strictEqual(completedM1.integration?.conflicts.length, 0);

			// Verify user repo, uncommitted WIP, and Git submodule pointer are 100% intact!
			const integrity1 = verifyUserRepoUntouched(monorepoDir, completedM1.repoBaseline!);
			assert.strictEqual(integrity1.ok, true, `User repo must remain untouched: ${integrity1.violations.join('; ')}`);
			assert.strictEqual(fs.readFileSync(userWipFile, 'utf-8'), 'My precious uncommitted local notes\n');
			assert.deepStrictEqual(listSubmodulePointers(monorepoDir), baselineSubPointers);

			// --- Mission 2: Deliberate integration merge conflict triggers clean abort + human arbitration ---
			const mConflict = orch.createMission({
				title: 'Deliberate Integration Conflict',
				objective: 'Two branches edit the same line in CHANGELOG.md',
				workspaceRoot: monorepoDir,
				tasks: [
					{
						id: 'conflict-a',
						title: 'Branch A changelog edit',
						writeScopes: ['packages/contracts/**'],
						assignmentOverride: { provider: 'anthropic', engine: 'claude-code' },
					},
					{
						id: 'conflict-b',
						title: 'Branch B changelog edit',
						writeScopes: ['packages/contracts/**'],
						assignmentOverride: { provider: 'openai', engine: 'codex-cli' },
					},
				],
			});

			const conflictRes = await orch.runMission(mConflict.id);
			assert.strictEqual(conflictRes.status, 'waiting_approval', 'Merge conflict must escalate to human arbitration');
			assert.ok((conflictRes.integration?.conflicts.length ?? 0) > 0, 'Integration result must record merge conflict');
			const arb = orch.listApprovals('pending').find((a) => a.missionId === mConflict.id && a.kind === 'arbitration');
			assert.ok(arb, 'Merge conflict must create a pending human arbitration request');
			const integrity2 = verifyUserRepoUntouched(monorepoDir, conflictRes.repoBaseline!);
			assert.strictEqual(integrity2.ok, true, `Conflict must NOT corrupt user repo: ${integrity2.violations.join('; ')}`);

			// --- Mission 3: Unauthorized submodule pointer mutation is detected and quarantined before commit ---
			const mRogueSub = orch.createMission({
				title: 'Submodule Pointer Guard',
				objective: 'Attempt unauthorized submodule pointer update',
				workspaceRoot: monorepoDir,
				policyOverride: {
					budgets: { ...DEFAULT_ASK_POLICY.budgets, maxTaskRetries: 0 },
				},
				tasks: [
					{
						id: 'rogue-submodule',
						title: 'Unauthorized submodule bump',
						writeScopes: ['**'],
						assignmentOverride: { provider: 'anthropic', engine: 'claude-code' },
					},
				],
			});
			const subGuardRes = await orch.runMission(mRogueSub.id);
			assert.strictEqual(subGuardRes.tasks[0].status, 'waiting_approval', 'Unauthorized submodule mutation must be quarantined and escalated before commit');
			assert.match(subGuardRes.tasks[0].lastError || '', /submodule/i);
			assert.strictEqual(subGuardRes.tasks[0].commitSha, undefined, 'Submodule violation must be blocked before commit');
			assert.deepStrictEqual(listSubmodulePointers(monorepoDir), baselineSubPointers);
		} finally {
			store?.close();
			safeRm(tmpRoot);
		}
	});
});
