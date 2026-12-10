import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DEFAULT_CORE_CONFIG } from '../core/config';
import { ProjectGraphStore } from '../core/projectGraph';
import { StateStore } from '../core/stateStore';
import { KanbanSyncHub } from '../kanban/hub';
import {
	LocalKanbanConnector,
	parseKanbanMarkdown,
	serializeKanbanMarkdown,
} from '../kanban/localMarkdown';
import { detectGitHubRepoFromGitConfig, mapGitHubIssueToStatus } from '../kanban/remoteConnectors';

describe('kanban: markdown parser, local connector, and sync hub', () => {
	it('parses and serializes kanban.md columns, IDs, agents, priorities, and comments', () => {
		const md = `# Sprint 1

## Todo
- [ ] **COCRU-10** Implement MCP server P0 #backend @agent:claude

## In Progress
- [ ] [COCRU-11] Lock engine debounce @agent:codex
  - Working on 300ms jitter

## In Review
- [ ] **COCRU-12** Android widgets

## Done
- [x] **COCRU-9** SQLite direct reader
`;
		const tasks = parseKanbanMarkdown(md);
		assert.strictEqual(tasks.length, 4);
		assert.strictEqual(tasks[0].id, 'COCRU-10');
		assert.strictEqual(tasks[0].priority, 'P0');
		assert.deepStrictEqual(tasks[0].labels, ['backend']);
		assert.strictEqual(tasks[0].assignedAgentId, 'claude');
		assert.strictEqual(tasks[1].status, 'in_progress');
		assert.strictEqual(tasks[1].comments[0], 'Working on 300ms jitter');
		assert.strictEqual(tasks[2].status, 'in_review');
		assert.strictEqual(tasks[3].status, 'done');

		const out = serializeKanbanMarkdown(tasks);
		const reparsed = parseKanbanMarkdown(out);
		assert.strictEqual(reparsed.length, 4);
		assert.strictEqual(reparsed[1].comments[0], 'Working on 300ms jitter');
	});

	it('creates, assigns, and transitions tasks to in_review on agent completion', async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocrutv-kanban-'));
		const kbPath = path.join(tmpDir, 'kanban.md');
		const store = new StateStore(':memory:');
		try {
			const graph = new ProjectGraphStore(store);
			const hub = new KanbanSyncHub(
				() => ({ ...DEFAULT_CORE_CONFIG, workspaceRoot: tmpDir, kanbanFilePath: kbPath }),
				graph,
			);

			const created = await hub.createTask('Add Copilot telemetry', 'todo', 'COCRU-21');
			assert.strictEqual(created.id, 'COCRU-21');

			const assigned = await hub.assignTask('COCRU-21', 'claude-1');
			assert.strictEqual(assigned?.status, 'in_progress');
			assert.strictEqual(assigned?.assignedAgentId, 'claude-1');

			const reviewed = await hub.onAgentTaskCompleted(
				'COCRU-21',
				'claude-1',
				'claude',
				true,
				'Added Copilot quota parser + tests',
				['src/providers/copilot.ts'],
				42000,
			);
			assert.strictEqual(reviewed?.status, 'in_review');
			assert.ok(reviewed?.comments.some((c) => c.includes('Tests: PASS')));

			const local = new LocalKanbanConnector(() => kbPath);
			const loaded = await local.fetchTasks();
			assert.strictEqual(loaded[0].status, 'in_review');

			const usage = graph.getTaskTokenUsage('COCRU-21');
			assert.strictEqual(usage.totalTokens, 42000);
		} finally {
			store.close();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it('maps GitHub issue states and labels to Kanban statuses', () => {
		assert.strictEqual(mapGitHubIssueToStatus('closed', []), 'done');
		assert.strictEqual(mapGitHubIssueToStatus('open', ['in-review']), 'in_review');
		assert.strictEqual(mapGitHubIssueToStatus('open', ['in-progress']), 'in_progress');
		assert.strictEqual(mapGitHubIssueToStatus('open', ['bug']), 'todo');
	});

	it('detects GitHub owner/repo from standard HTTPS and SSH host-alias git configs', () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocrutv-gitcfg-'));
		try {
			fs.mkdirSync(path.join(tmpDir, '.git'), { recursive: true });
			fs.writeFileSync(
				path.join(tmpDir, '.git', 'config'),
				'[remote "origin"]\n\turl = git@github-annony:AnnonyWOLFRODA/COCRUTV/\n',
			);
			assert.strictEqual(detectGitHubRepoFromGitConfig(tmpDir), 'AnnonyWOLFRODA/COCRUTV');

			fs.writeFileSync(
				path.join(tmpDir, '.git', 'config'),
				'[remote "origin"]\n\turl = https://github.com/octocat/Hello-World.git\n',
			);
			assert.strictEqual(detectGitHubRepoFromGitConfig(tmpDir), 'octocat/Hello-World');
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
