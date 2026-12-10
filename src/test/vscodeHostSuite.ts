import * as assert from 'assert';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import * as vscode from 'vscode';
import type { CocrutvCore } from '../core/daemon';
import type { DoctorReport } from '../core/integrationManager';
import type { UsagePanel } from '../sessionPopover';
import type { StatusBarManager } from '../statusBar';

interface ExtensionInspectionApi {
	core: CocrutvCore;
	statusBar: StatusBarManager;
	panel: UsagePanel;
	refresh: () => Promise<void>;
	getDaemonUrl: () => string | null;
}

function getHttpJson(
	urlStr: string,
	headers: Record<string, string> = {},
): Promise<{ status: number; data: Record<string, unknown> }> {
	return new Promise((resolve, reject) => {
		const req = http.get(urlStr, { headers, timeout: 4000 }, (res) => {
			let raw = '';
			res.on('data', (c) => (raw += c.toString()));
			res.on('end', () => {
				resolve({
					status: res.statusCode ?? 0,
					data: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
				});
			});
		});
		req.on('error', reject);
	});
}

export async function run(): Promise<void> {
	// 1. Confirm we are running inside the real VS Code Extension Development Host
	assert.ok(typeof vscode.version === 'string' && vscode.version.length > 0, 'Expected real vscode.version');
	assert.ok(typeof vscode.extensions?.getExtension === 'function', 'Expected real vscode.extensions API');

	const ext = vscode.extensions.getExtension<ExtensionInspectionApi>(
		'ProjetResurgence.claude-opencode-usage-tracker',
	);
	assert.ok(ext, 'COCRUTV extension should be discovered in Extension Development Host');

	const api = await ext.activate();
	assert.ok(api && api.core && api.statusBar && api.panel, 'Extension activate() should return inspection API');

	// 2. Verify all contributed commands are registered
	const allCommands = await vscode.commands.getCommands(true);
	const expectedCommands = [
		'claude-usage-monitor.showPopup',
		'claude-usage-monitor.refresh',
		'claude-usage-monitor.toggleProviders',
		'claude-usage-monitor.editMappings',
		'claude-usage-monitor.openSettings',
		'claude-usage-monitor.releaseAllLocks',
		'claude-usage-monitor.syncKanban',
		'claude-usage-monitor.copyMcpConfig',
		'claude-usage-monitor.startDaemon',
		'claude-usage-monitor.runDoctor',
		'claude-usage-monitor.configureIntegration',
		'claude-usage-monitor.createMission',
		'claude-usage-monitor.selectProfile',
	];
	for (const cmd of expectedCommands) {
		assert.ok(allCommands.includes(cmd), `Expected registered VS Code command: ${cmd}`);
	}

	// 3. Verify refresh + StatusBar display
	await vscode.commands.executeCommand('claude-usage-monitor.refresh');
	const sbText = api.statusBar.getText();
	const sbTooltip = api.statusBar.getTooltip();
	assert.ok(sbText.includes('$(claude-icon)'), `Status bar text should contain icon: ${sbText}`);
	assert.ok(sbTooltip.length > 10, `Status bar tooltip should be populated: ${sbTooltip}`);

	// 4. Verify Webview Panel creation, HTML shell, real Webview ready handshake & simulated user interactions
	await vscode.commands.executeCommand('claude-usage-monitor.showPopup');
	assert.strictEqual(api.panel.isVisible(), true, 'UsagePanel webview should be visible');
	const html = api.panel.getHtml();
	assert.ok(html.includes('ASK — Agent Supervision Kernel'), 'Webview HTML should contain ASK title');
	assert.ok(
		html.includes('tab-quotas') &&
			html.includes('tab-missions') &&
			html.includes('tab-activity') &&
			html.includes('tab-settings'),
		'Webview HTML should contain ASK tabs including Missions',
	);
	assert.ok(html.includes('Content-Security-Policy'), 'Webview HTML should enforce Content-Security-Policy');
	assert.ok(html.includes('agentAction'), 'Webview HTML should wire agent supervision actions');

	// Wait for the real Chromium Webview script to execute vscode.postMessage({ command: 'ready' })
	for (let i = 0; i < 40 && api.panel.getReadyCount() === 0; i++) {
		await new Promise((r) => setTimeout(r, 150));
	}
	assert.ok(
		api.panel.getReadyCount() >= 1,
		'Real Webview script should execute and post { command: "ready" } automatically',
	);
	const lastMsg = api.panel.getLastMessage() as {
		type?: string;
		data?: { providers?: unknown[]; supervision?: { agents?: unknown[]; kanbanTasks?: unknown[] } };
	};
	assert.strictEqual(lastMsg?.type, 'update');
	assert.ok(Array.isArray(lastMsg?.data?.providers), 'Webview payload should include providers');
	assert.ok(lastMsg?.data?.supervision, 'Webview payload should include supervision object');

	// Exercise Kanban creation from Webview
	await api.panel.simulateMessage({ command: 'createTask', title: 'Extension Host Kanban Verification' });
	const tasks = api.core.kanban.getCachedTasks();
	assert.ok(
		tasks.some((t) => t.title === 'Extension Host Kanban Verification'),
		'Creating task via Webview should persist to core Kanban',
	);

	// Exercise Mission supervision & Human Arbitration from Webview (Scenario 8)
	await api.panel.simulateMessage({
		command: 'createMission',
		title: 'Host Supervision Mission',
		objective: 'Analyze repo; verify host supervision',
		startImmediately: false,
	});
	const hostMissions = api.core.orchestrator.listMissions(20);
	assert.ok(
		hostMissions.some((m) => m.title === 'Host Supervision Mission'),
		'Creating mission via Webview should persist to orchestrator',
	);
	const wsRootForProfile = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
	assert.ok(wsRootForProfile, 'Expected workspace root for profile sync');
	await vscode.commands.executeCommand('claude-usage-monitor.selectProfile', 'minimal');
	assert.ok(
		fs.existsSync(path.join(wsRootForProfile, '.ask-kit-state.json')),
		'selectProfile command should sync profile state to workspace',
	);

	// Exercise Agent approval & Notifications inside Extension Host
	api.core.agents.registerOrUpdateAgent({
		id: 'host-test-agent',
		name: 'Host Test Agent',
		provider: 'claude',
		source: 'daemon',
		status: 'waiting_approval',
		currentTask: 'Approve host migration',
	});
	await api.core.notifications.emit({
		kind: 'intervention_required',
		severity: 'warning',
		title: 'Host Approval Required',
		message: 'Agent host-test-agent waiting for decision',
		payload: { agentId: 'host-test-agent' },
	});
	await api.panel.simulateMessage({
		command: 'agentAction',
		agentId: 'host-test-agent',
		action: 'approve',
	});
	const approvedAgent = api.core.agents.getAgent('host-test-agent');
	assert.strictEqual(approvedAgent?.status, 'executing_tool', 'Agent should transition on approval');

	// Exercise Lock release all command
	await api.core.locks.acquireLock({
		path: 'host-check.ts',
		agentId: 'host-test-agent',
		workspace: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || process.cwd(),
		immediate: true,
	});
	assert.strictEqual(api.core.locks.listActiveLocks().length, 1);
	await vscode.commands.executeCommand('claude-usage-monitor.releaseAllLocks');
	assert.strictEqual(api.core.locks.listActiveLocks().length, 0);

	// 5. Verify embedded Core Daemon responds over HTTP with Bearer token
	await vscode.commands.executeCommand('claude-usage-monitor.startDaemon');
	// Wait briefly if daemon started asynchronously
	for (let i = 0; i < 15 && !api.getDaemonUrl(); i++) {
		await new Promise((r) => setTimeout(r, 150));
	}
	const daemonUrl = api.getDaemonUrl();
	assert.ok(daemonUrl, 'Extension should expose active daemon URL');
	const health = await getHttpJson(`${daemonUrl}/api/v1/health`);
	assert.strictEqual(health.status, 200);
	assert.strictEqual(health.data.ok, true);

	// 6. Verify Doctor and Safe Integration commands (Apply + Rollback in isolated temp workspace)
	const doctorReport = (await vscode.commands.executeCommand(
		'claude-usage-monitor.runDoctor',
		true,
	)) as DoctorReport;
	assert.ok(doctorReport && Array.isArray(doctorReport.checks) && doctorReport.checks.length >= 5);

	const wsRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
	assert.ok(wsRoot, 'Expected isolated temp workspace opened in Extension Host');
	await vscode.commands.executeCommand('claude-usage-monitor.configureIntegration', 'apply-workspace');
	assert.ok(fs.existsSync(path.join(wsRoot, '.claude', 'settings.json')), 'Workspace Claude hook created');
	assert.ok(fs.existsSync(path.join(wsRoot, '.mcp.json')), 'Workspace Claude MCP created');
	assert.ok(fs.existsSync(path.join(wsRoot, '.codex', 'hooks.json')), 'Workspace Codex hook created');
	assert.ok(fs.existsSync(path.join(wsRoot, '.codex', 'config.toml')), 'Workspace Codex MCP created');

	await vscode.commands.executeCommand('claude-usage-monitor.configureIntegration', 'rollback-latest');
	assert.strictEqual(
		fs.existsSync(path.join(wsRoot, '.claude', 'settings.json')),
		false,
		'Rollback should remove newly created workspace .claude/settings.json',
	);

	// Clean up webview before closing host
	api.panel.dispose();
	console.log('[COCRUTV Extension Host Suite] All assertions passed cleanly.');
}
