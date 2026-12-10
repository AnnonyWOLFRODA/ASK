import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runCli } from '../cli';
import { DEFAULT_CORE_CONFIG } from '../core/config';
import { CocrutvCore } from '../core/daemon';

describe('mcp: server tools & resources protocol compliance', () => {
	it('handles initialize, tools/list, tools/call, and resources/read end-to-end', async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocrutv-mcp-'));
		const kbPath = path.join(tmpDir, 'kanban.md');
		const core = new CocrutvCore({
			dbPath: ':memory:',
			getConfig: () => ({
				...DEFAULT_CORE_CONFIG,
				workspaceRoot: tmpDir,
				kanbanFilePath: kbPath,
				lockDebounceMinMs: 1,
				lockDebounceMaxMs: 2,
				desktopNotifications: false,
			}),
		});

		try {
			await core.kanban.createTask('Wire MCP lock tool', 'todo', 'COCRU-50');

			const init = await core.mcp.handleRequest({
				jsonrpc: '2.0',
				id: 1,
				method: 'initialize',
				params: {},
			});
			assert.ok(init?.result);

			const listTools = await core.mcp.handleRequest({
				jsonrpc: '2.0',
				id: 2,
				method: 'tools/list',
			});
			const tools = (listTools?.result as { tools: Array<{ name: string }> }).tools;
			assert.ok(tools.some((t) => t.name === 'ask_get_quotas'));
			assert.ok(tools.some((t) => t.name === 'ask_acquire_lock'));
			assert.ok(tools.some((t) => t.name === 'ask_post_agent_result'));
			assert.ok(tools.some((t) => t.name === 'ask_list_decisions'));
			assert.ok(!tools.some((t) => t.name.startsWith('cocrutv_')), 'Legacy cocrutv_ aliases must remain invisible in tools/list');

			// 1. Report agent status (canonical ask_ name)
			await core.mcp.handleRequest({
				jsonrpc: '2.0',
				id: 3,
				method: 'tools/call',
				params: {
					name: 'ask_report_status',
					arguments: {
						agentId: 'claude-mcp',
						name: 'Claude Code',
						provider: 'claude',
						status: 'executing_tool',
						currentTask: 'Implementing auth',
						taskId: 'COCRU-50',
					},
				},
			});

			// 2. Acquire & release lock (canonical ask_ name)
			const acq = await core.mcp.handleRequest({
				jsonrpc: '2.0',
				id: 4,
				method: 'tools/call',
				params: {
					name: 'ask_acquire_lock',
					arguments: { path: 'src/auth.ts', agentId: 'claude-mcp', workspace: tmpDir },
				},
			});
			const acqPayload = JSON.parse(
				(acq?.result as { content: Array<{ text: string }> }).content[0].text,
			);
			assert.strictEqual(acqPayload.granted, true);
			assert.ok(acqPayload.fencingToken >= 1);

			// 3. Post agent result -> updates Project Graph + advances Kanban ticket to in_review
			await core.mcp.handleRequest({
				jsonrpc: '2.0',
				id: 5,
				method: 'tools/call',
				params: {
					name: 'ask_post_agent_result',
					arguments: {
						agentId: 'claude-mcp',
						provider: 'claude',
						workspace: tmpDir,
						taskId: 'COCRU-50',
						title: 'Auth refactor finished',
						summary: 'Refactored OAuth token loader',
						files: ['src/auth.ts'],
						testsPassed: true,
						tokensUsed: 9500,
					},
				},
			});

			// 4. Read resources (canonical ask:// and silent legacy cocrutv:// compatibility)
			const kbRes = await core.mcp.handleRequest({
				jsonrpc: '2.0',
				id: 6,
				method: 'resources/read',
				params: { uri: 'ask://kanban/board' },
			});
			const tasks = JSON.parse(
				(kbRes?.result as { contents: Array<{ text: string }> }).contents[0].text,
			) as Array<{ id: string; status: string }>;
			assert.strictEqual(tasks[0].id, 'COCRU-50');
			assert.strictEqual(tasks[0].status, 'in_review');

			const legacyKbRes = await core.mcp.handleRequest({
				jsonrpc: '2.0',
				id: 7,
				method: 'resources/read',
				params: { uri: 'cocrutv://kanban/board' },
			});
			const legacyTasks = JSON.parse(
				(legacyKbRes?.result as { contents: Array<{ text: string }> }).contents[0].text,
			) as Array<{ id: string; status: string }>;
			assert.strictEqual(legacyTasks[0].id, 'COCRU-50');
		} finally {
			core.dispose();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it('enforces cocrutv_guarded_write, cocrutv_check_lock, post_agent_result locks & CLI hooks pre/post-tool', async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocrutv-mcp-guard-'));
		const dbPath = path.join(tmpDir, 'state.db');
		const core = new CocrutvCore({
			dbPath,
			getConfig: () => ({
				...DEFAULT_CORE_CONFIG,
				workspaceRoot: tmpDir,
				lockDebounceMinMs: 1,
				lockDebounceMaxMs: 2,
				desktopNotifications: false,
			}),
		});

		try {
			// Path traversal is rejected as MCP isError: true
			const traversal = await core.mcp.handleRequest({
				jsonrpc: '2.0',
				id: 10,
				method: 'tools/call',
				params: {
					name: 'cocrutv_guarded_write',
					arguments: { path: '../escape.txt', agentId: 'claude-1', workspace: tmpDir, content: 'x', immediate: true },
				},
			});
			assert.strictEqual((traversal?.result as { isError?: boolean }).isError, true);

			// Auto-acquire + atomic write + retain lock (releaseAfterWrite = false)
			const okWrite = await core.mcp.handleRequest({
				jsonrpc: '2.0',
				id: 11,
				method: 'tools/call',
				params: {
					name: 'cocrutv_guarded_write',
					arguments: {
						path: 'src/app.ts',
						agentId: 'claude-1',
						workspace: tmpDir,
						content: 'export const ok = 1;\n',
						immediate: true,
					},
				},
			});
			assert.notStrictEqual((okWrite?.result as { isError?: boolean }).isError, true);
			assert.strictEqual(fs.readFileSync(path.join(tmpDir, 'src', 'app.ts'), 'utf-8'), 'export const ok = 1;\n');

			// Competing agent blocked by cocrutv_check_lock, cocrutv_guarded_write, cocrutv_post_agent_result, and CLI pre-tool hook
			const checkBlocked = await core.mcp.handleRequest({
				jsonrpc: '2.0',
				id: 12,
				method: 'tools/call',
				params: {
					name: 'cocrutv_check_lock',
					arguments: { path: 'src/app.ts', agentId: 'codex-2', workspace: tmpDir },
				},
			});
			const checkPayload = JSON.parse(
				(checkBlocked?.result as { content: Array<{ text: string }> }).content[0].text,
			) as { allowed: boolean };
			assert.strictEqual(checkPayload.allowed, false);

			const writeBlocked = await core.mcp.handleRequest({
				jsonrpc: '2.0',
				id: 13,
				method: 'tools/call',
				params: {
					name: 'cocrutv_guarded_write',
					arguments: { path: 'src/app.ts', agentId: 'codex-2', workspace: tmpDir, content: 'overwrite', immediate: true },
				},
			});
			assert.strictEqual((writeBlocked?.result as { isError?: boolean }).isError, true);

			const postBlocked = await core.mcp.handleRequest({
				jsonrpc: '2.0',
				id: 14,
				method: 'tools/call',
				params: {
					name: 'cocrutv_post_agent_result',
					arguments: {
						agentId: 'codex-2',
						workspace: tmpDir,
						title: 'Unauthorized edit',
						summary: 'Should fail lock check',
						files: ['src/app.ts'],
					},
				},
			});
			assert.strictEqual((postBlocked?.result as { isError?: boolean }).isError, true);
			assert.strictEqual(fs.readFileSync(path.join(tmpDir, 'src', 'app.ts'), 'utf-8'), 'export const ok = 1;\n');

			// CLI hooks pre-tool returns exit code 2 on conflict for codex-2, exit 0 for holder/unlocked
			const hookStdinBlocked = JSON.stringify({
				session_id: 'codex-2',
				cwd: tmpDir,
				tool_name: 'Edit',
				tool_input: { file_path: path.join(tmpDir, 'src', 'app.ts') },
			});
			const blockedCode = await runCli(
				['hooks', 'pre-tool', '--db', dbPath, '--workspace', tmpDir, '--immediate'],
				{ stdinText: hookStdinBlocked },
			);
			assert.strictEqual(blockedCode, 2);

			const hookStdinFree = JSON.stringify({
				session_id: 'codex-2',
				cwd: tmpDir,
				tool_name: 'Write',
				tool_input: { file_path: path.join(tmpDir, 'src', 'other.ts') },
			});
			const freeCode = await runCli(
				['hooks', 'pre-tool', '--db', dbPath, '--workspace', tmpDir, '--immediate'],
				{ stdinText: hookStdinFree },
			);
			assert.strictEqual(freeCode, 0);
			assert.strictEqual(core.locks.checkWriteAccess('src/other.ts', 'claude-1', undefined, tmpDir).allowed, false);

			const postHookCode = await runCli(
				['hooks', 'post-tool', '--db', dbPath, '--workspace', tmpDir],
				{ stdinText: hookStdinFree },
			);
			assert.strictEqual(postHookCode, 0);
			// Without --release, post-tool renews heartbeat and keeps lock active for multi-edit sessions
			assert.strictEqual(core.locks.checkWriteAccess('src/other.ts', 'claude-1', undefined, tmpDir).allowed, false);

			const postReleaseCode = await runCli(
				['hooks', 'post-tool', '--release', '--db', dbPath, '--workspace', tmpDir],
				{ stdinText: hookStdinFree },
			);
			assert.strictEqual(postReleaseCode, 0);
			assert.strictEqual(core.locks.checkWriteAccess('src/other.ts', 'claude-1', undefined, tmpDir).allowed, true);
		} finally {
			core.dispose();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
