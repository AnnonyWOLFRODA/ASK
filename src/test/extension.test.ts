import * as assert from 'assert';
import * as vm from 'vm';
import * as vscode from 'vscode';
import { describe, it } from 'node:test';
import { DEFAULT_CORE_CONFIG } from '../core/config';
import { NotificationHub, shouldTriggerIntrusiveAlert } from '../core/notificationHub';
import { buildShellHtml } from '../sessionPopover';

describe('Extension Test Suite', () => {
	it('Extension API surface is exposed', () => {
		assert.ok(vscode.window);
		assert.ok(vscode.workspace);
		assert.ok(vscode.commands);
	});

	it('Webview HTML script compiles cleanly with zero SyntaxError and handles ready + update', () => {
		const html = buildShellHtml();
		const match = html.match(/<script>([\s\S]*?)<\/script>/);
		assert.ok(match && match[1], 'Expected inline <script> in buildShellHtml()');

		// Compile with vm.Script to catch any template-escaping SyntaxErrors immediately
		const compiled = new vm.Script(match[1], { filename: 'webview-inline.js' });

		const postedMessages: unknown[] = [];
		const messageListeners: Array<(ev: { data: unknown }) => void> = [];
		const makeElement = (id: string) => ({
			id,
			textContent: id === 'updated-at' ? 'Loading...' : '',
			innerHTML: '',
			style: { display: 'block' },
			dataset: {} as Record<string, string>,
			classList: { toggle() {} },
			addEventListener() {},
		});
		const elements = new Map<string, ReturnType<typeof makeElement>>([
			['updated-at', makeElement('updated-at')],
			['daemon-pill', makeElement('daemon-pill')],
			['tabs', makeElement('tabs')],
			['content', makeElement('content')],
			['btn-refresh', makeElement('btn-refresh')],
		]);

		const sandbox = {
			Date,
			Math,
			String,
			Number,
			Boolean,
			Array,
			Object,
			JSON,
			RegExp,
			acquireVsCodeApi: () => ({
				getState: () => null,
				setState: () => {},
				postMessage: (m: unknown) => postedMessages.push(m),
			}),
			document: {
				getElementById: (id: string) => elements.get(id) ?? makeElement(id),
				querySelectorAll: () => [],
			},
			window: {
				addEventListener: (ev: string, fn: (ev: { data: unknown }) => void) => {
					if (ev === 'message') {
						messageListeners.push(fn);
					}
				},
			},
		};
		vm.createContext(sandbox);
		compiled.runInContext(sandbox);

		// Webview script should automatically emit { command: 'ready' }
		assert.strictEqual(JSON.stringify(postedMessages), JSON.stringify([{ command: 'ready' }]));
		assert.strictEqual(messageListeners.length, 1);

		// Dispatch an update payload with providers, exact reset date, repeated notifications & searchable models
		const futureReset = new Date(Date.now() + 2 * 3600_000).toISOString();
		messageListeners[0]({
			data: {
				type: 'update',
				data: {
					providers: [
						{
							id: 'claude',
							label: 'Claude',
							detected: true,
							enabled: true,
							active: true,
							error: null,
							aggregatePercent: 42,
							snapshot: {
								id: 'claude',
								label: 'Claude',
								plan: 'Max',
								fetchedAt: new Date().toISOString(),
								windows: [
									{
										key: '5h',
										label: '5-Hour Window',
										scope: 'short',
										percent: 42,
										resetsAt: futureReset,
									},
								],
								stats: [],
								sections: [],
							},
						},
					],
					aggregate: { mode: 'average', percent: 42, contributors: [] },
					modelMappings: [{ claudeModel: 'claude-opus-4-6', openCodeModel: 'kimi-k3', family: 'opus' }],
					fetchedAt: Date.now(),
					warnT: 60,
					errT: 80,
					supervision: {
						agents: [
							{
								id: 'proc-claude-123',
								name: 'Claude Code Process',
								provider: 'claude',
								source: 'process',
								stateConfidence: 'inferred',
								indicator: 'working',
								pid: 123,
								workspace: 'C:\\repo',
								cwd: 'C:\\repo',
								status: 'executing_tool',
								currentTask: 'claude --resume',
								tokensUsed: 0,
								startedAt: Date.now() - 60000,
								updatedAt: Date.now(),
							},
							{
								id: 'hook-wait-1',
								name: 'Claude Hook',
								provider: 'claude',
								source: 'hook',
								stateConfidence: 'confirmed',
								indicator: 'waiting_input',
								workspace: 'C:\\repo',
								cwd: 'C:\\repo',
								status: 'waiting_approval',
								pendingApproval: { id: 'p1', prompt: 'Approve write?', requestedAt: Date.now() },
								currentTask: 'Edit',
								tokensUsed: 0,
								startedAt: Date.now() - 30000,
								updatedAt: Date.now(),
							},
							{
								id: 'hook-done-1',
								name: 'Codex Hook',
								provider: 'codex',
								source: 'hook',
								stateConfidence: 'confirmed',
								indicator: 'completed_unread',
								unreadCompletion: true,
								workspace: 'C:\\repo',
								cwd: 'C:\\repo',
								status: 'completed',
								currentTask: 'Build checks',
								tokensUsed: 0,
								startedAt: Date.now() - 20000,
								updatedAt: Date.now(),
							},
							{
								id: 'proc-idle-1',
								name: 'Idle Session',
								provider: 'claude',
								source: 'process',
								stateConfidence: 'inferred',
								indicator: 'idle',
								workspace: 'C:\\repo',
								cwd: 'C:\\repo',
								status: 'idle',
								currentTask: 'claude',
								tokensUsed: 0,
								startedAt: Date.now() - 10000,
								updatedAt: Date.now(),
							},
							{
								id: 'hook-blk-1',
								name: 'Blocked Agent',
								provider: 'codex',
								source: 'hook',
								stateConfidence: 'confirmed',
								indicator: 'blocked',
								workspace: 'C:\\repo',
								cwd: 'C:\\repo',
								status: 'blocked',
								currentTask: 'Lock held',
								tokensUsed: 0,
								startedAt: Date.now() - 5000,
								updatedAt: Date.now(),
							},
							{
								id: 'hook-err-1',
								name: 'Failed Agent',
								provider: 'claude',
								source: 'hook',
								stateConfidence: 'confirmed',
								indicator: 'failed',
								workspace: 'C:\\repo',
								cwd: 'C:\\repo',
								status: 'error',
								currentTask: 'Crashed',
								tokensUsed: 0,
								startedAt: Date.now() - 4000,
								updatedAt: Date.now(),
							},
							{
								id: 'proc-disc-1',
								name: 'Exited Agent',
								provider: 'codex',
								source: 'process',
								stateConfidence: 'inferred',
								indicator: 'disconnected',
								workspace: 'C:\\repo',
								cwd: 'C:\\repo',
								status: 'disconnected',
								currentTask: 'codex exec',
								tokensUsed: 0,
								startedAt: Date.now() - 8000,
								updatedAt: Date.now(),
							},
						],
						locks: [],
						kanbanTasks: [
							{
								id: 'ENG-12',
								title: 'Wire ASK 5-tab UI',
								status: 'in_progress',
								source: 'linear',
								project: 'Core',
								labels: ['ui'],
								comments: [],
								commits: [],
								updatedAt: Date.now(),
							},
						],
						kanbanConnectors: [
							{
								id: 'linear',
								label: 'Linear',
								available: true,
								configured: true,
								authMethod: 'VS Code SecretStorage / LINEAR_API_KEY',
								guidance: 'Enter Linear Personal API Key.',
								taskCount: 1,
							},
							{
								id: 'notion',
								label: 'Notion',
								available: false,
								configured: false,
								authMethod: 'VS Code SecretStorage + Database ID',
								guidance: 'Share Notion database with integration.',
								taskCount: 0,
								error: 'Notion returned HTTP 401 — key rejected',
							},
						],
						findings: [],
						availableModels: [
							{
								id: 'gpt-6.1-sol',
								name: 'GPT-6.1-Sol',
								provider: 'OpenAI / Codex',
								origin: 'Codex CLI (models_cache.json)',
								availability: 'connected',
								compatibility: ['codex'],
								family: 'custom',
								connected: true,
							},
							{
								id: 'gemini-3-pro',
								name: 'gemini-3-pro',
								provider: 'Google',
								origin: 'Known Pricing Catalog',
								availability: 'catalog',
								compatibility: ['opencode', 'api'],
								family: 'custom',
								connected: false,
							},
						],
						protection: {
							workspaceConfigured: 0,
							workspaceTotal: 4,
							globalConfigured: 0,
							globalTotal: 4,
							hooksEnforced: false,
							mcpConfigured: false,
							files: [],
						},
						notifications: [
							{
								id: 'n1',
								kind: 'unprotected_file_edit',
								severity: 'info',
								title: 'Unprotected File Activity Observed',
								message: 'File modified while multiple sessions exist.',
								dedupKey: 'concurrent:repo',
								createdAt: Date.now() - 2000,
								acked: false,
							},
							{
								id: 'n2',
								kind: 'unprotected_file_edit',
								severity: 'info',
								title: 'Unprotected File Activity Observed',
								message: 'File modified while multiple sessions exist.',
								dedupKey: 'concurrent:repo',
								createdAt: Date.now() - 1000,
								acked: false,
							},
						],
						daemonUrl: 'http://127.0.0.1:4848',
					},
					config: {
						statusBar: '5h',
						colorFrom: 'max',
						aggregate: 'average',
						clockFmt: '24h',
						minimumNotificationSeverity: 'warning',
						notificationCooldownMinutes: 15,
					},
				},
			},
		});

		assert.strictEqual(elements.get('updated-at')?.textContent, 'Updated just now');
		const tabsHtml = elements.get('tabs')?.innerHTML ?? '';
		assert.ok(tabsHtml.includes('tab-quotas'));
		assert.ok(tabsHtml.includes('tab-agents'));
		assert.ok(tabsHtml.includes('tab-tasks'));
		assert.ok(tabsHtml.includes('tab-activity'));
		assert.ok(tabsHtml.includes('tab-settings'));
		assert.ok(elements.get('daemon-pill')?.innerHTML.includes('127.0.0.1:4848'));

		const contentHtml = elements.get('content')?.innerHTML ?? '';
		assert.ok(contentHtml.includes('Exact reset:'), 'Quota reset countdown should expose exact reset date on hover');
		assert.ok(contentHtml.includes('class="reset-countdown"'), 'Quota reset countdown should use hover tooltip class');
		assert.ok(contentHtml.includes('×2'), 'Repeated notifications should be deduplicated with ×2 badge');
		assert.ok(contentHtml.includes('id="ask-source-models"'), 'Settings should populate searchable model datalist');
		assert.ok(contentHtml.includes('Advanced: Model Family / Tier Override'), 'Advanced family override should be collapsible');

		// 7 session indicators + confidence badges + mark-read UX
		assert.ok(contentHtml.includes('Working'), 'Should render Working indicator');
		assert.ok(contentHtml.includes('Waiting Input'), 'Should render Waiting Input indicator');
		assert.ok(contentHtml.includes('Unread Result'), 'Should render Completed (Unread) indicator');
		assert.ok(contentHtml.includes('Idle'), 'Should render Idle indicator');
		assert.ok(contentHtml.includes('Blocked'), 'Should render Blocked indicator');
		assert.ok(contentHtml.includes('Failed'), 'Should render Failed indicator');
		assert.ok(contentHtml.includes('Disconnected'), 'Should render Disconnected indicator');
		assert.ok(contentHtml.includes('Confirmed') && contentHtml.includes('Inferred'), 'Should show state confidence badges');
		assert.ok(contentHtml.includes('btn-mark-all-read'), 'Should render Mark All Read button');

		// Kanban onboarding & zero credential leakage
		assert.ok(contentHtml.includes('Update Key / Config…') && contentHtml.includes('Connect / Update Key…'));
		assert.ok(contentHtml.includes('Notion returned HTTP 401'), 'Should surface sanitized connector error');
		assert.ok(!contentHtml.includes('lin_api_') && !contentHtml.includes('ntn_'));

		// Connected vs Catalog separation (default 'connected' shows verified models and hides unverified catalog entries until switched)
		assert.ok(contentHtml.includes('Connected &amp; Verified Provider Models'));
		assert.ok(contentHtml.includes('gpt-6.1-sol'));
		assert.ok(!contentHtml.includes('Known Catalog Models (Unverified)'));
		assert.ok(contentHtml.includes('All Catalog (2)'));
	});

	it('NotificationHub suppresses intrusive alerts for low-confidence observations and respects quiet hours & ackAll', async () => {
		const cfg = { ...DEFAULT_CORE_CONFIG, desktopNotifications: true, minimumNotificationSeverity: 'warning' as const };
		assert.strictEqual(
			shouldTriggerIntrusiveAlert({ kind: 'unprotected_file_edit', severity: 'info' }, cfg),
			false,
		);
		assert.strictEqual(
			shouldTriggerIntrusiveAlert({ kind: 'quota_warning', severity: 'warning' }, cfg),
			false,
		);
		assert.strictEqual(
			shouldTriggerIntrusiveAlert({ kind: 'lock_conflict', severity: 'warning' }, cfg),
			true,
		);
		assert.strictEqual(
			shouldTriggerIntrusiveAlert({ kind: 'intervention_required', severity: 'warning' }, cfg),
			true,
		);
		assert.strictEqual(
			shouldTriggerIntrusiveAlert({ kind: 'quota_exhausted', severity: 'critical' }, cfg),
			true,
		);

		const quietCfg = {
			...cfg,
			quietHoursStart: new Date(2026, 0, 1, 22, 0).getHours(),
			quietHoursEnd: 7,
		};
		const atMidnight = new Date(2026, 0, 1, 23, 0).getTime();
		assert.strictEqual(
			shouldTriggerIntrusiveAlert({ kind: 'lock_conflict', severity: 'warning' }, quietCfg, atMidnight),
			false,
		);
		assert.strictEqual(
			shouldTriggerIntrusiveAlert({ kind: 'intervention_required', severity: 'warning' }, quietCfg, atMidnight),
			true,
		);

		const hub = new NotificationHub(() => ({ ...cfg, desktopNotifications: false }));
		await hub.emit({ kind: 'unprotected_file_edit', severity: 'info', title: 'Obs', message: 'edit 1' });
		await hub.emit({ kind: 'quota_exhausted', severity: 'critical', title: 'Exhausted', message: '100%' });
		assert.strictEqual(hub.list().filter((n) => !n.acked).length, 2);
		assert.strictEqual(hub.acknowledgeAll(), 2);
		assert.strictEqual(hub.list().filter((n) => !n.acked).length, 0);
	});
});
