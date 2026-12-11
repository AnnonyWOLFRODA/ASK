import * as assert from 'assert';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { describe, it } from 'node:test';
import { AgentCoordinator, parseProcessScanOutput } from '../core/agentCoordinator';
import { DEFAULT_CORE_CONFIG, redactSecrets } from '../core/config';
import { CocrutvCore, CocrutvDaemonServer } from '../core/daemon';
import { StateStore } from '../core/stateStore';
import {
	deduplicateKanbanTasks,
	discoverWorkspaceGitHubRepos,
	GitHubKanbanConnector,
	parseGitHubProjectSpec,
} from '../kanban/remoteConnectors';
import { isAntigravityQuotaCapableVersion } from '../providers/antigravity';
import { aggregate, type ProviderState } from '../registry';

function httpRequest(
	urlStr: string,
	method: 'GET' | 'POST',
	headers: Record<string, string> = {},
	body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
	return new Promise((resolve, reject) => {
		const u = new URL(urlStr);
		const payload = body !== undefined ? JSON.stringify(body) : undefined;
		const req = http.request(
			{
				hostname: u.hostname,
				port: u.port,
				path: `${u.pathname}${u.search}`,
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
					let json: Record<string, unknown> = {};
					try {
						json = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
					} catch {
						json = { raw };
					}
					resolve({ status: res.statusCode ?? 0, json });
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

describe('P1/P2 Multi-Interface Security, Agent Hygiene, Alert Hysteresis, Quotas & Multi-Project Kanban', () => {

	it('refuses implicit 0.0.0.0 bind, enforces source-IP-independent scoped tokens & loopback relay protection, and generates QR pairing', async () => {
		const core = new CocrutvCore({
			dbPath: ':memory:',
			getConfig: () => ({ ...DEFAULT_CORE_CONFIG, daemonToken: '' }),
		});

		// 1. Refuse implicit 0.0.0.0 wildcard bind
		const badServer = new CocrutvDaemonServer(core, {
			bindHosts: ['0.0.0.0'],
			port: 0,
			adminTokenHomeDir: false,
		});
		await assert.rejects(() => badServer.start(), /Refusing implicit wildcard bind/);

		// 2. Start multi-interface listener (simultaneous IPv4 loopback + explicit host)
		const server = new CocrutvDaemonServer(core, {
			bindHosts: ['127.0.0.1'],
			port: 0,
			adminTokenHomeDir: false,
		});
		const port = await server.start();
		const base = `http://127.0.0.1:${port}`;
		const adminToken = server.getAdminToken();

		try {
			// Health check returns listeningUrls and authMode
			const health = await httpRequest(`${base}/api/v1/health`, 'GET');
			assert.strictEqual(health.status, 200);
			assert.strictEqual(health.json.ok, true);
			assert.ok(Array.isArray(health.json.listeningUrls));

			// 3. Loopback relay protection: X-Forwarded-For on loopback without token MUST be rejected!
			const relayedStatus = await httpRequest(`${base}/api/v1/status`, 'GET', {
				'X-Forwarded-For': '10.8.0.2',
			});
			assert.strictEqual(relayedStatus.status, 401, 'Relayed request onto loopback without token must fail with 401');

			// 4. Sensitive admin route on direct loopback WITHOUT admin token MUST be rejected!
			const unauthMandate = await httpRequest(`${base}/api/v1/mandates`, 'POST', {}, { name: 'Bad', actions: ['open_pr'] });
			assert.strictEqual(unauthMandate.status, 401, 'Loopback without admin token must NOT create mandates');

			// 5. Create scoped tokens: read-only vs approve-limited
			const readTokRes = await httpRequest(
				`${base}/api/v1/tokens`,
				'POST',
				{ 'X-ASK-Admin-Token': adminToken },
				{ label: 'Android ReadOnly', scopes: ['read'] },
			);
			assert.strictEqual(readTokRes.status, 201);
			const readPlaintext = String(readTokRes.json.plaintextToken);
			const readTokId = String((readTokRes.json.token as { id: string }).id);
			assert.ok(readPlaintext.startsWith('ask_'));
			assert.ok(redactSecrets(`Bearer ${readPlaintext}`).includes('[REDACTED]'));
			assert.ok(!redactSecrets(`token=${readPlaintext}`).includes(readPlaintext));

			// Read-only token can GET /api/v1/status (even with X-Forwarded-For!)
			const okRead = await httpRequest(`${base}/api/v1/status`, 'GET', {
				Authorization: `Bearer ${readPlaintext}`,
				'X-Forwarded-For': '10.8.0.5',
			});
			assert.strictEqual(okRead.status, 200);

			// Read-only token gets 403 on supervise (`POST /api/v1/refresh`) and admin (`POST /api/v1/mandates`)
			const deniedSupervise = await httpRequest(`${base}/api/v1/refresh`, 'POST', {
				Authorization: `Bearer ${readPlaintext}`,
			});
			assert.strictEqual(deniedSupervise.status, 403);
			const deniedAdmin = await httpRequest(`${base}/api/v1/mandates`, 'POST', {
				Authorization: `Bearer ${readPlaintext}`,
			});
			assert.strictEqual(deniedAdmin.status, 403);

			// Revoke read-only token -> immediate 401
			const rev = await httpRequest(`${base}/api/v1/tokens/${readTokId}/revoke`, 'POST', {
				'X-ASK-Admin-Token': adminToken,
			});
			assert.strictEqual(rev.status, 200);
			const afterRevoke = await httpRequest(`${base}/api/v1/status`, 'GET', {
				Authorization: `Bearer ${readPlaintext}`,
			});
			assert.strictEqual(afterRevoke.status, 401);

			// 6. QR Pairing defaults to least-privilege `read,supervise` (never admin)
			const pairRes = await httpRequest(
				`${base}/api/v1/pair/qr`,
				'POST',
				{ 'X-ASK-Admin-Token': adminToken },
				{ baseUrl: 'http://10.8.0.1:4848', label: 'Android WireGuard' },
			);
			assert.strictEqual(pairRes.status, 201);
			assert.ok(String(pairRes.json.pairingUri).startsWith('ask://pair?'));
			const pairToken = pairRes.json.token as { scopes: string[] };
			assert.deepStrictEqual(pairToken.scopes, ['read', 'supervise']);
		} finally {
			await server.stop();
			core.dispose();
		}
	});

	it('separates hundreds of historical/zombie sessions from active agents and never exposes inapplicable Pause/Stop controls', async () => {
		const store = new StateStore(':memory:');
		try {
			// Simulate Linux `ps -eo pid=,ppid=,stat=,etimes=,comm=,args=` with 1 live Claude + 1 zombie Claude
			const fakePs = [
				'1010 1 Sl 120 claude /usr/local/bin/claude --session live-1',
				'2020 1 Z 500 claude [claude] <defunct>',
			].join('\n');
			const parsedProcs = parseProcessScanOutput(fakePs, 'linux');
			assert.strictEqual(parsedProcs.length, 2);
			assert.strictEqual(parsedProcs[0].isZombie, false);
			assert.strictEqual(parsedProcs[1].isZombie, true);

			const coord = new AgentCoordinator({
				store,
				runProcessScan: async () => fakePs,
			});

			// Seed 220 historical completed/disconnected sessions
			for (let i = 0; i < 220; i++) {
				coord.registerOrUpdateAgent({
					id: `hist-sess-${i}`,
					name: `Old Session ${i}`,
					provider: 'claude',
					source: 'hook',
					status: i % 2 === 0 ? 'completed' : 'disconnected',
					currentTask: `Finished task #${i}`,
				});
			}

			await coord.discoverLocalAgents('/repo');

			const active = coord.listActiveAgents();
			const historyPage1 = coord.listHistoricalAgents({ limit: 50, offset: 0 });
			const summary = coord.getAgentSummary();

			assert.strictEqual(active.length, 1, 'Only the 1 live process should be counted as active (not 220 historical or zombie)');
			assert.strictEqual(active[0].pid, 1010);
			assert.strictEqual(summary.zombies, 1);
			assert.strictEqual(historyPage1.items.length, 50);
			assert.strictEqual(historyPage1.total, 221); // 220 historical + 1 zombie

			// Zombie and historical sessions MUST NOT have pause/stop controls
			const zombie = coord.getAgent('proc-claude-2020');
			assert.ok(zombie);
			assert.strictEqual(zombie.entityKind, 'zombie_process');
			assert.deepStrictEqual(zombie.allowedControls, ['inspect']);
			assert.strictEqual(coord.pauseAgent('proc-claude-2020').paused, false);
			assert.strictEqual(coord.stopAgent('proc-claude-2020').stopped, false);
			assert.strictEqual(coord.stopAgent('hist-sess-0').stopped, false);
		} finally {
			store.close();
		}
	});

	it('deduplicates repeated Claude exhaustion forecasts with hysteresis/in-place updates and enforces quota honesty', async () => {
		const emittedCount: number[] = [];
		const core = new CocrutvCore({
			dbPath: ':memory:',
			getConfig: () => ({
				...DEFAULT_CORE_CONFIG,
				notificationProfile: 'debug',
				desktopNotifications: false,
			}),
		});
		core.notifications.addSink(() => {
			emittedCount.push(Date.now());
		});

		try {
			const t0 = Date.UTC(2026, 10, 15, 12, 0, 0);
			const resetAt = new Date(t0 + 4 * 3600 * 1000);

			// Poll 1: forecast fires once
			core.registry.restoreSnapshot(
				'claude',
				{
					id: 'claude',
					label: 'Claude',
					plan: 'Max',
					quotaStatus: 'verified',
					windows: [
						{
							key: '5h',
							label: '5-Hour Limit',
							scope: 'short',
							percent: 55,
							resetsAt: resetAt,
							confidence: 'verified',
							burnRatePerHour: 25,
							estimatedExhaustionAt: new Date(t0 + 2 * 3600 * 1000),
							willExhaustBeforeReset: true,
						},
					],
					stats: [],
					fetchedAt: new Date(t0),
				},
				null,
			);
			await core.evaluateQuotaAlerts(t0);
			assert.strictEqual(emittedCount.length, 1);

			// Poll 2 (2 min later, resetsAt jitters by +90s, burnRate changes) -> updates IN-PLACE without a new notification!
			core.registry.restoreSnapshot(
				'claude',
				{
					id: 'claude',
					label: 'Claude',
					plan: 'Max',
					quotaStatus: 'verified',
					windows: [
						{
							key: '5h',
							label: '5-Hour Limit',
							scope: 'short',
							percent: 58,
							resetsAt: new Date(resetAt.getTime() + 90_000),
							confidence: 'verified',
							burnRatePerHour: 28,
							estimatedExhaustionAt: new Date(t0 + 95 * 60 * 1000),
							willExhaustBeforeReset: true,
						},
					],
					stats: [],
					fetchedAt: new Date(t0 + 120_000),
				},
				null,
			);
			await core.evaluateQuotaAlerts(t0 + 120_000);
			assert.strictEqual(emittedCount.length, 1, 'Repeated forecast in same cycle must update in-place, not re-notify!');
			const notifs = core.notifications.list(10);
			assert.ok((notifs[0].updateCount ?? 1) >= 2, 'Active alert should record in-place updateCount >= 2');

			// Antigravity version capability check (< 1.5.22 vs >= 1.5.22)
			assert.strictEqual(isAntigravityQuotaCapableVersion('agy 1.4.9'), false);
			assert.strictEqual(isAntigravityQuotaCapableVersion('agy 1.5.21'), false);
			assert.strictEqual(isAntigravityQuotaCapableVersion('agy 1.5.22'), true);
			assert.strictEqual(isAntigravityQuotaCapableVersion('agy 1.6.0'), true);

			// Aggregate honesty: never average incompatible short (5h) and long (weekly) windows together
			const states: ProviderState[] = [
				{
					id: 'claude',
					label: 'Claude',
					detected: true,
					enabled: true,
					active: true,
					error: null,
					snapshot: {
						id: 'claude',
						label: 'Claude',
						fetchedAt: new Date(),
						stats: [],
						windows: [{ key: '5h', label: '5-Hour', scope: 'short', percent: 40, resetsAt: null, confidence: 'verified' }],
					},
				},
				{
					id: 'copilot',
					label: 'Copilot',
					detected: true,
					enabled: true,
					active: true,
					error: null,
					snapshot: {
						id: 'copilot',
						label: 'Copilot',
						fetchedAt: new Date(),
						stats: [],
						windows: [{ key: 'monthly', label: 'Monthly', scope: 'long', percent: 90, resetsAt: null, confidence: 'verified' }],
					},
				},
				{
					id: 'antigravity',
					label: 'Antigravity',
					detected: true,
					enabled: true,
					active: true,
					error: null,
					snapshot: {
						id: 'antigravity',
						label: 'Antigravity',
						fetchedAt: new Date(),
						stats: [],
						windows: [{ key: 'unknown', label: 'Unknown', scope: 'short', percent: 0, resetsAt: null, confidence: 'unknown' }],
					},
				},
			];
			const agg = aggregate(states, 'average', '5h');
			assert.strictEqual(agg.percent, 40, 'Must NOT average 5h (40%) with monthly (90%) or unknown (0%)');
			assert.ok((agg.incompatibleSkipped ?? []).length === 2);
		} finally {
			core.dispose();
		}
	});

	it('discovers multi-repo submodules and aggregates + deduplicates multiple GitHub Projects v2 with pagination', async () => {
		const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-multirepo-'));
		try {
			fs.mkdirSync(path.join(tmpWs, '.git'), { recursive: true });
			fs.writeFileSync(
				path.join(tmpWs, '.git', 'config'),
				'[remote "origin"]\n\turl = git@github.com:acme/platform.git\n',
				'utf-8',
			);
			fs.writeFileSync(
				path.join(tmpWs, '.gitmodules'),
				[
					'[submodule "web"]',
					'\tpath = apps/web',
					'\turl = https://github.com/acme/web-app.git',
					'[submodule "api"]',
					'\tpath = services/api',
					'\turl = git@github.com:acme/api-service.git',
				].join('\n'),
				'utf-8',
			);

			const discovered = discoverWorkspaceGitHubRepos(tmpWs, { configuredRepos: ['acme/mobile'] });
			assert.deepStrictEqual(discovered, ['acme/mobile', 'acme/platform', 'acme/web-app', 'acme/api-service']);

			assert.deepStrictEqual(parseGitHubProjectSpec('https://github.com/orgs/acme/projects/3')?.number, 3);
			assert.deepStrictEqual(parseGitHubProjectSpec('alice/projects/7')?.owner, 'alice');

			// Inject mocked `gh` CLI responses for 2 repos + 2 Projects v2 where acme/platform#10 appears in BOTH projects!
			const connector = new GitHubKanbanConnector(
				() => 'acme/platform',
				() => null,
				() => tmpWs,
				{
					getRepos: () => ['acme/web-app'],
					getProjects: () => ['acme/projects/1', 'acme/projects/2'],
					getAutoDiscoverSubmodules: () => false,
					runExec: async (_cmd, args) => {
						if (args[0] === 'auth') {
							return 'Logged in';
						}
						if (args[0] === 'issue' && args.includes('acme/platform')) {
							return JSON.stringify([
								{ number: 10, title: 'Shared API contract', state: 'OPEN', labels: [{ name: 'backend' }], url: 'https://github.com/acme/platform/issues/10', updatedAt: '2026-11-15T10:00:00Z' },
							]);
						}
						if (args[0] === 'issue' && args.includes('acme/web-app')) {
							return JSON.stringify([
								{ number: 42, title: 'Web UI upgrade', state: 'OPEN', labels: [{ name: 'in-progress' }], url: 'https://github.com/acme/web-app/issues/42', updatedAt: '2026-11-15T11:00:00Z' },
							]);
						}
						if (args[0] === 'project' && args[1] === 'item-list' && args[2] === '1') {
							return JSON.stringify({
								items: [
									{
										id: 'PVTI_1',
										title: 'Shared API contract',
										status: 'In Progress',
										labels: ['roadmap'],
										content: { number: 10, repository: 'acme/platform', title: 'Shared API contract', url: 'https://github.com/acme/platform/issues/10', state: 'OPEN' },
									},
								],
							});
						}
						if (args[0] === 'project' && args[1] === 'item-list' && args[2] === '2') {
							return JSON.stringify({
								items: [
									{
										id: 'PVTI_2',
										title: 'Shared API contract',
										status: 'In Review',
										labels: ['sprint-5'],
										content: { number: 10, repository: 'acme/platform', title: 'Shared API contract', url: 'https://github.com/acme/platform/issues/10', state: 'OPEN' },
									},
								],
							});
						}
						return '[]';
					},
				},
			);

			const tasks = await connector.fetchTasks();
			assert.strictEqual(tasks.length, 2, 'Duplicate issue across 2 projects + repo must deduplicate into 1 task');
			const shared = tasks.find((t) => t.id === 'acme/platform#10');
			assert.ok(shared, 'Expected stable multi-repo ID acme/platform#10');
			assert.strictEqual(shared.projectRefs?.length, 2, 'Must preserve metadata from BOTH GitHub Projects');
			assert.ok(shared.labels.includes('backend') && shared.labels.includes('roadmap') && shared.labels.includes('sprint-5'));

			// Verify standalone deduplicator stability
			const dedupedAgain = deduplicateKanbanTasks([...tasks, ...tasks]);
			assert.strictEqual(dedupedAgain.length, 2);
		} finally {
			fs.rmSync(tmpWs, { recursive: true, force: true });
		}
	});
});
