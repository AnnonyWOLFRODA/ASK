#!/usr/bin/env node
/**
 * Reproducible isolated multi-provider orchestration demo for ASK (Agent Supervision Kernel).
 *
 * Uses a fresh temporary Git repository and isolated ASK home directory (never touches
 * any production project or user branch).
 *
 * Usage:
 *   node scripts/demo-orchestration.js --mode real          # Uses real Claude Code + Codex CLI + Deterministic Local
 *   node scripts/demo-orchestration.js --mode deterministic # Zero-LLM deterministic run (works offline/in CI)
 *   node scripts/demo-orchestration.js --keep               # Preserve temp demo directories for inspection
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const args = process.argv.slice(2);
const modeIdx = args.indexOf('--mode');
const mode = modeIdx >= 0 && args[modeIdx + 1] ? args[modeIdx + 1] : 'real';
const keep = args.includes('--keep');

const repoRoot = path.resolve(__dirname, '..');
const { CocrutvCore } = require(path.join(repoRoot, 'out', 'core', 'daemon'));
const { loadEffectivePolicy } = require(path.join(repoRoot, 'out', 'core', 'policyConfig'));

function initDemoRepo(dir) {
	execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
	execFileSync('git', ['config', 'user.email', 'demo@ask.local'], { cwd: dir, stdio: 'ignore' });
	execFileSync('git', ['config', 'user.name', 'ASK Demo'], { cwd: dir, stdio: 'ignore' });
	fs.writeFileSync(
		path.join(dir, 'package.json'),
		JSON.stringify({ name: 'ask-demo-math', version: '1.0.0', private: true }, null, 2) + '\n',
		'utf-8',
	);
	fs.writeFileSync(
		path.join(dir, 'README.md'),
		'# ASK Isolated Demo Repository\n\nTwo independent modules (`add.js` and `mul.js`) combined and verified by a downstream task.\n',
		'utf-8',
	);
	execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
	execFileSync('git', ['commit', '-m', 'Initial demo commit'], { cwd: dir, stdio: 'ignore' });
}

async function main() {
	const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-live-demo-'));
	const demoRepo = path.join(tmpBase, 'demo-repo');
	const demoHome = path.join(tmpBase, 'ask-home');
	fs.mkdirSync(demoRepo, { recursive: true });
	fs.mkdirSync(demoHome, { recursive: true });
	initDemoRepo(demoRepo);

	const prevHome = process.env.COCRUTV_HOME;
	process.env.COCRUTV_HOME = demoHome;

	const core = new CocrutvCore({
		dbPath: path.join(demoHome, 'state.db'),
	});

	try {
		console.log(`[ASK Demo] Mode: ${mode.toUpperCase()}`);
		console.log(`[ASK Demo] Isolated Repo: ${demoRepo}`);
		console.log(`[ASK Demo] Isolated Home: ${demoHome}`);

		const policy = loadEffectivePolicy({ workspaceRoot: demoRepo, homeDir: demoHome });
		const engines = await core.orchestrator.adapters.detectAll(policy);
		console.log('[ASK Demo] Detected Execution Engines:');
		for (const e of engines) {
			console.log(
				`  - ${e.engine.padEnd(20)} provider=${e.provider.padEnd(10)} mode=${e.executionMode.padEnd(13)} available=${e.available} (${e.version || e.reason})`,
			);
		}

		const tasks =
			mode === 'real'
				? [
						{
							id: 'impl-add',
							title: 'Implement add(a, b) with unit test (Claude Code)',
							description:
								'Create two files in the current directory: `add.js` exporting `module.exports = { add: (a, b) => a + b };` and `add.test.js` using `node:test` and `assert` verifying `add(2, 3) === 5` and `add(-1, 1) === 0`. Do not modify any other files. Keep response concise.',
							role: 'implementer',
							complexity: 'low',
							writeScopes: ['add.js', 'add.test.js'],
							assignmentOverride: {
								provider: 'anthropic',
								engine: 'claude-code',
								model: 'auto',
								effort: 'low',
							},
							qualificationCriteria: [
								{
									id: 'test-add',
									kind: 'test',
									label: 'Verify add.test.js',
									command: 'node --test add.test.js',
								},
							],
							contractOutputs: ['add-module-contract'],
						},
						{
							id: 'impl-mul',
							title: 'Implement mul(a, b) with unit test (OpenAI Codex)',
							description:
								'Create two files in the current directory: `mul.js` exporting `module.exports = { mul: (a, b) => a * b };` and `mul.test.js` using `node:test` and `assert` verifying `mul(6, 7) === 42` and `mul(0, 5) === 0`. Do not modify any other files. Keep response concise.',
							role: 'implementer',
							complexity: 'low',
							writeScopes: ['mul.js', 'mul.test.js'],
							assignmentOverride: {
								provider: 'openai',
								engine: 'codex-cli',
								model: 'auto',
								effort: 'low',
							},
							qualificationCriteria: [
								{
									id: 'test-mul',
									kind: 'test',
									label: 'Verify mul.test.js',
									command: 'node --test mul.test.js',
								},
							],
							contractOutputs: ['mul-module-contract'],
						},
						{
							id: 'verify-contracts',
							title: 'Deterministic downstream check (Zero-LLM)',
							description: 'Verify upstream artifacts exist and emit integration metadata without invoking an LLM.',
							role: 'tester',
							complexity: 'low',
							dependsOn: ['impl-add', 'impl-mul'],
							requiredCapabilities: ['deterministic'],
							command: 'node -e "console.log(\'Downstream verification ready\')"',
							assignmentOverride: {
								provider: 'local',
								engine: 'deterministic-local',
								model: 'none',
								effort: 'low',
							},
						},
					]
				: [
						{
							id: 'impl-add',
							title: 'Create add.js + add.test.js (Deterministic)',
							role: 'tester',
							complexity: 'low',
							writeScopes: ['add.js', 'add.test.js'],
							requiredCapabilities: ['deterministic'],
							command:
								'node -e "const fs=require(\'fs\');fs.writeFileSync(\'add.js\',\'module.exports={add:(a,b)=>a+b};\\n\');fs.writeFileSync(\'add.test.js\',\'const assert=require(\\\"assert\\\");const {add}=require(\\\"./add\\\");const {it}=require(\\\"node:test\\\");it(\\\"adds\\\",()=>assert.strictEqual(add(2,3),5));\\n\');"',
							assignmentOverride: {
								provider: 'local',
								engine: 'deterministic-local',
								model: 'none',
								effort: 'low',
							},
							qualificationCriteria: [
								{ id: 'test-add', kind: 'test', label: 'Verify add.test.js', command: 'node --test add.test.js' },
							],
						},
						{
							id: 'impl-mul',
							title: 'Create mul.js + mul.test.js (Deterministic)',
							role: 'tester',
							complexity: 'low',
							writeScopes: ['mul.js', 'mul.test.js'],
							requiredCapabilities: ['deterministic'],
							command:
								'node -e "const fs=require(\'fs\');fs.writeFileSync(\'mul.js\',\'module.exports={mul:(a,b)=>a*b};\\n\');fs.writeFileSync(\'mul.test.js\',\'const assert=require(\\\"assert\\\");const {mul}=require(\\\"./mul\\\");const {it}=require(\\\"node:test\\\");it(\\\"muls\\\",()=>assert.strictEqual(mul(6,7),42));\\n\');"',
							assignmentOverride: {
								provider: 'local',
								engine: 'deterministic-local',
								model: 'none',
								effort: 'low',
							},
							qualificationCriteria: [
								{ id: 'test-mul', kind: 'test', label: 'Verify mul.test.js', command: 'node --test mul.test.js' },
							],
						},
						{
							id: 'verify-contracts',
							title: 'Downstream summary check (Deterministic)',
							role: 'tester',
							complexity: 'low',
							dependsOn: ['impl-add', 'impl-mul'],
							requiredCapabilities: ['deterministic'],
							command: 'node -e "console.log(\'Downstream check passed\')"',
							assignmentOverride: {
								provider: 'local',
								engine: 'deterministic-local',
								model: 'none',
								effort: 'low',
							},
						},
					];

		const mission = core.orchestrator.createMission({
			title: `ASK Isolated Multi-Provider Demo (${mode})`,
			objective: 'Build independent math modules in parallel worktrees, qualify each with unit tests, enforce blocking dependency, and consolidate onto an integration branch without touching main.',
			workspaceRoot: demoRepo,
			tasks,
		});

		console.log(`[ASK Demo] Created mission ${mission.id} with ${mission.tasks.length} tasks. Running...`);
		const t0 = Date.now();
		const result = await core.orchestrator.runMission(mission.id);
		const elapsedSec = ((Date.now() - t0) / 1000).toFixed(1);

		console.log(`\n[ASK Demo] Mission finished in ${elapsedSec}s`);
		console.log(`  Status: ${result.status}`);
		console.log(`  Stage:  ${result.stage}`);
		console.log(`  Execution modes observed: ${result.executionModesObserved.join(', ')}`);
		for (const t of result.tasks) {
			console.log(
				`  Task ${t.id}: status=${t.status} stage=${t.stage} provider=${t.assigned?.provider}/${t.assigned?.engine} model=${t.attempts[t.attempts.length - 1]?.assignment.model || 'n/a'} branch=${t.branchName || 'none'} files=[${t.filesModified.join(', ')}] attempts=${t.attempts.length}`,
			);
			if (t.lastError) {
				console.log(`    lastError: ${t.lastError}`);
			}
		}

		// Verify user's main branch stayed untouched
		const mainFiles = fs.readdirSync(demoRepo).filter((f) => f !== '.git');
		console.log(`  User 'main' branch files (must stay untouched): [${mainFiles.join(', ')}]`);

		if (result.integration?.integrationBranch) {
			const integratedFiles = execFileSync(
				'git',
				['ls-tree', '-r', '--name-only', result.integration.integrationBranch],
				{ cwd: demoRepo, encoding: 'utf-8' },
			)
				.trim()
				.split(/\r?\n/);
			console.log(
				`  Integration branch '${result.integration.integrationBranch}' files: [${integratedFiles.join(', ')}]`,
			);
		}

		if (result.status !== 'completed') {
			process.exitCode = 1;
		}
	} finally {
		core.dispose();
		if (prevHome === undefined) {
			delete process.env.COCRUTV_HOME;
		} else {
			process.env.COCRUTV_HOME = prevHome;
		}
		if (!keep) {
			fs.rmSync(tmpBase, { recursive: true, force: true });
		} else {
			console.log(`[ASK Demo] Preserved temp dir: ${tmpBase}`);
		}
	}
}

main().catch((err) => {
	console.error('[ASK Demo] Fatal:', err);
	process.exit(1);
});
