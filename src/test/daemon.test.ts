import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { DEFAULT_CORE_CONFIG, redactSecrets } from '../core/config';
import { CocrutvCore, CocrutvDaemonServer } from '../core/daemon';
import { StateStore } from '../core/stateStore';

function httpJson(
	urlStr: string,
	method: 'GET' | 'POST',
	headers: Record<string, string> = {},
	body?: unknown,
): Promise<{ status: number; data: Record<string, unknown> }> {
	return new Promise((resolve, reject) => {
		const url = new URL(urlStr);
		const payload = body !== undefined ? JSON.stringify(body) : undefined;
		const req = http.request(
			url,
			{
				method,
				headers: {
					...headers,
					...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
				},
			},
			(res) => {
				let raw = '';
				res.on('data', (c) => (raw += c.toString()));
				res.on('end', () => {
					resolve({
						status: res.statusCode ?? 0,
						data: raw ? JSON.parse(raw) : {},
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

describe('daemon: HTTP REST, Auth, Locks, Agents, Kanban & SSE', () => {
	it('serves full status, auth guard, locks, agent approval, kanban, and SSE events', async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocrutv-daemon-'));
		const core = new CocrutvCore({
			dbPath: ':memory:',
			getConfig: () => ({
				...DEFAULT_CORE_CONFIG,
				workspaceRoot: tmpDir,
				kanbanFilePath: path.join(tmpDir, 'kanban.md'),
				daemonToken: 'secret-token',
				lockDebounceMinMs: 1,
				lockDebounceMaxMs: 2,
				desktopNotifications: false,
			}),
		});
		const server = new CocrutvDaemonServer(core, {
			host: '127.0.0.1',
			port: 0,
			token: 'secret-token',
		});

		try {
			const port = await server.start();
			const base = `http://127.0.0.1:${port}`;
			const auth = { Authorization: 'Bearer secret-token' };

			// Health is open; /api/v1/status requires Bearer token
			const health = await httpJson(`${base}/api/v1/health`, 'GET');
			assert.strictEqual(health.status, 200);
			assert.strictEqual(health.data.ok, true);

			const unauth = await httpJson(`${base}/api/v1/status`, 'GET');
			assert.strictEqual(unauth.status, 401);

			// Acquire lock via HTTP
			const lock1 = await httpJson(`${base}/api/v1/locks/acquire`, 'POST', auth, {
				path: 'src/index.ts',
				agentId: 'codex-a',
				immediate: true,
			});
			assert.strictEqual(lock1.status, 200);
			assert.strictEqual(lock1.data.granted, true);

			// Second agent gets 409 Conflict
			const lock2 = await httpJson(`${base}/api/v1/locks/acquire`, 'POST', auth, {
				path: 'src/index.ts',
				agentId: 'claude-b',
				immediate: true,
			});
			assert.strictEqual(lock2.status, 409);

			// Register agent waiting for approval and approve remotely
			await httpJson(`${base}/api/v1/agents/register`, 'POST', auth, {
				id: 'codex-a',
				name: 'Codex CLI',
				status: 'waiting_approval',
				currentTask: 'Run migration',
			});
			const approveRes = await httpJson(`${base}/api/v1/agents/codex-a/action`, 'POST', auth, {
				action: 'approve',
			});
			assert.strictEqual(approveRes.status, 200);
			assert.strictEqual(approveRes.data.updated, true);

			// Create Kanban task via HTTP
			const createdTask = await httpJson(`${base}/api/v1/kanban/tasks`, 'POST', auth, {
				id: 'COCRU-99',
				title: 'Verify mobile daemon',
			});
			assert.strictEqual(createdTask.status, 201);

			// Verify unified /api/v1/status payload
			const status = await httpJson(`${base}/api/v1/status`, 'GET', auth);
			assert.strictEqual(status.status, 200);
			assert.ok(Array.isArray(status.data.providers));
			assert.strictEqual((status.data.locks as unknown[]).length, 1);
			assert.strictEqual((status.data.agents as unknown[]).length, 1);

			// Verify SSE stream receives live notification
			const sseReceived = await new Promise<string>((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error('SSE timeout')), 4000);
				const req = http.get(`${base}/api/v1/events?token=secret-token`, (res) => {
					let buf = '';
					res.on('data', (chunk) => {
						buf += chunk.toString();
						if (buf.includes('event: notification')) {
							clearTimeout(timer);
							req.destroy();
							resolve(buf);
						}
					});
					// Emit a notification after stream connects
					setTimeout(() => {
						void core.notifications.emit({
							kind: 'session_completed',
							severity: 'info',
							title: 'SSE Test',
							message: 'Live alert',
						});
					}, 50);
				});
				req.on('error', (e) => {
					if (!bufIncludes(e)) {
						clearTimeout(timer);
						reject(e);
					}
				});
				function bufIncludes(e: unknown) {
					return String(e).includes('ECONNRESET');
				}
			});
			assert.ok(sseReceived.includes('SSE Test'));
		} finally {
			await server.stop();
			core.dispose();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it('hardens Origin/CSRF, redacts secrets, enforces non-loopback token, and syncs cross-process SSE', async () => {
		const raw = 'Bearer my-secret-jwt sk-proj-abcdef1234567890 ghp_1234567890abcdef apiKey="topsecret999"';
		const sanitized = redactSecrets(raw);
		assert.ok(!sanitized.includes('my-secret-jwt'));
		assert.ok(!sanitized.includes('sk-proj-abcdef1234567890'));
		assert.ok(!sanitized.includes('ghp_1234567890abcdef'));
		assert.ok(!sanitized.includes('topsecret999'));

		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocrutv-sec-'));
		const dbPath = path.join(tmpDir, 'state.db');
		const core = new CocrutvCore({
			dbPath,
			getConfig: () => ({
				...DEFAULT_CORE_CONFIG,
				workspaceRoot: tmpDir,
				desktopNotifications: false,
			}),
		});
		const server = new CocrutvDaemonServer(core, { host: '0.0.0.0', allowWildcardBind: true, port: 0 });
		let externalStore: StateStore | null = null;
		try {
			const port = await server.start();
			const generatedToken = server.getAuthToken();
			assert.strictEqual(generatedToken.length, 48);

			// Unauthenticated request to non-loopback listener returns 401
			const unauth = await httpJson(`http://127.0.0.1:${port}/api/v1/status`, 'GET');
			assert.strictEqual(unauth.status, 401);

			// Non-webview browser Origin without valid token gets 403 Forbidden origin
			const evilOrigin = await httpJson(`http://127.0.0.1:${port}/api/v1/status`, 'GET', {
				Origin: 'https://evil.example',
			});
			assert.strictEqual(evilOrigin.status, 403);

			// vscode-webview:// Origin with valid token gets CORS header + 200
			const webviewResp = await new Promise<{ status: number; allowOrigin: string | undefined }>((resolve, reject) => {
				const req = http.request(
					`http://127.0.0.1:${port}/api/v1/status`,
					{
						method: 'GET',
						headers: {
							Authorization: `Bearer ${generatedToken}`,
							Origin: 'vscode-webview://cocrutv-panel',
						},
					},
					(res) => {
						res.resume();
						res.on('end', () => {
							resolve({
								status: res.statusCode ?? 0,
								allowOrigin: typeof res.headers['access-control-allow-origin'] === 'string'
									? res.headers['access-control-allow-origin']
									: undefined,
							});
						});
					},
				);
				req.on('error', reject);
				req.end();
			});
			assert.strictEqual(webviewResp.status, 200);
			assert.strictEqual(webviewResp.allowOrigin, 'vscode-webview://cocrutv-panel');

			// Reject DNS rebinding Host header, Origin: null, Sec-Fetch-Site: cross-site, and ?token= on POST
			const badHost = await httpJson(`http://127.0.0.1:${port}/api/v1/status`, 'GET', {
				Host: 'evil.example:4848',
			});
			assert.strictEqual(badHost.status, 403);

			const nullOrigin = await httpJson(`http://127.0.0.1:${port}/api/v1/status`, 'GET', {
				Origin: 'null',
			});
			assert.strictEqual(nullOrigin.status, 403);

			const crossSite = await httpJson(`http://127.0.0.1:${port}/api/v1/status`, 'GET', {
				'Sec-Fetch-Site': 'cross-site',
			});
			assert.strictEqual(crossSite.status, 403);

			const queryTokenPost = await httpJson(
				`http://127.0.0.1:${port}/api/v1/locks/release-all?token=${encodeURIComponent(generatedToken)}`,
				'POST',
				{},
				{},
			);
			assert.strictEqual(queryTokenPost.status, 401);

			// Agent approval boundary: approve rejected with 409 unless waiting_approval with open pendingApproval
			core.agents.registerOrUpdateAgent({
				id: 'agent-no-approval',
				name: 'Agent No Approval',
				status: 'thinking',
			});
			const invalidApprove = await httpJson(
				`http://127.0.0.1:${port}/api/v1/agents/agent-no-approval/action`,
				'POST',
				{ Authorization: `Bearer ${generatedToken}` },
				{ action: 'approve' },
			);
			assert.strictEqual(invalidApprove.status, 409);

			core.agents.requestApproval('agent-no-approval', 'Run deploy?');
			const validApprove = await httpJson(
				`http://127.0.0.1:${port}/api/v1/agents/agent-no-approval/action`,
				'POST',
				{ Authorization: `Bearer ${generatedToken}` },
				{ action: 'approve' },
			);
			assert.strictEqual(validApprove.status, 200);
			const duplicateApprove = await httpJson(
				`http://127.0.0.1:${port}/api/v1/agents/agent-no-approval/action`,
				'POST',
				{ Authorization: `Bearer ${generatedToken}` },
				{ action: 'approve' },
			);
			assert.strictEqual(duplicateApprove.status, 409);

			// Cross-process SQLite StateStore write triggers SSE notification & status_updated via getDataVersion()
			const v0 = core.store.getDataVersion();
			externalStore = new StateStore(dbPath);
			let sseFrames = '';
			await new Promise<void>((resolve, reject) => {
				const req = http.get(
					`http://127.0.0.1:${port}/api/v1/events`,
					{ headers: { Authorization: `Bearer ${generatedToken}` } },
					(res) => {
						res.on('data', (chunk) => {
							sseFrames += chunk.toString();
							if (sseFrames.includes('Cross Process Alert') && sseFrames.includes('status_updated')) {
								req.destroy();
								resolve();
							}
						});
						res.on('error', () => resolve());
					},
				);
				req.on('error', (err) => {
					if (!String(err).includes('ECONNRESET')) {
						reject(err);
					}
				});
				setTimeout(() => {
					externalStore!.addNotification({
						id: 'ext-notif-1',
						kind: 'lock_conflict',
						severity: 'warning',
						title: 'Cross Process Alert',
						message: 'Detected external write',
						createdAt: Date.now(),
						acked: false,
					});
				}, 100);
				setTimeout(() => {
					req.destroy();
					resolve();
				}, 3500);
			});
			assert.ok(core.store.getDataVersion() !== v0);
			assert.ok(sseFrames.includes('Cross Process Alert'));
			assert.ok(sseFrames.includes('status_updated'));

			const ackAllRes = await httpJson(
				`http://127.0.0.1:${port}/api/v1/notifications/ack-all`,
				'POST',
				{ Authorization: `Bearer ${generatedToken}` },
				{},
			);
			assert.strictEqual(ackAllRes.status, 200);
			assert.strictEqual(ackAllRes.data.ok, true);
			assert.ok(core.notifications.list().every((n) => n.acked));
		} finally {
			externalStore?.close();
			await server.stop();
			core.dispose();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it('deduplicates quota exhaustion per reset cycle across polls, restarts, and concurrent windows, and rearms on recovery', async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocrutv-quota-dedup-'));
		const dbPath = path.join(tmpDir, 'state.db');

		assert.strictEqual(
			redactSecrets('Linear key lin_api_abc1234567890 and Notion ntn_xyz9876543210 failed'),
			'Linear key [REDACTED] and Notion [REDACTED] failed',
		);

		let codexPercent = 100;
		let cycleResetMs = Date.now() + 2 * 3600_000;

		const makeMockedCore = () => {
			const c = new CocrutvCore({
				version: '3.1.0-test',
				dbPath,
				getConfig: () => ({
					...DEFAULT_CORE_CONFIG,
					workspaceRoot: tmpDir,
					dbPath,
					desktopNotifications: false,
					warningThreshold: 60,
					errorThreshold: 80,
				}),
				getModelMappings: () => [],
			});
			c.getCombinedState = () => ({
				providers: [
					{
						id: 'codex',
						label: 'Codex',
						detected: true,
						enabled: true,
						active: true,
						error: null,
						snapshot: {
							id: 'codex',
							label: 'Codex',
							plan: 'pro',
							windows: [
								{
									key: '5h',
									label: '5-Hour',
									scope: 'short',
									percent: codexPercent,
									resetsAt: new Date(cycleResetMs),
								},
							],
							stats: [],
							fetchedAt: new Date(),
						},
					},
				],
				aggregate: { mode: 'average', percent: codexPercent, contributors: [] },
				cumulativeTokens: 0,
				cumulativeRequests: 0,
				modelMappings: [],
				fetchedAt: new Date(),
			});
			return c;
		};

		const core1 = makeMockedCore();
		let core2: CocrutvCore | undefined;
		let coreWindowB: CocrutvCore | undefined;
		try {
			// Initial exhaustion emits once
			await core1.evaluateQuotaAlerts();
			let quotaNotifs = core1.notifications.list(50).filter((n) => n.kind === 'quota_exhausted');
			assert.strictEqual(quotaNotifs.length, 1);
			const firstNotif = quotaNotifs[0];

			// Repeated polls with small countdown jitter (~3 minutes) stay suppressed
			await core1.evaluateQuotaAlerts();
			cycleResetMs += 2 * 60_000;
			await core1.evaluateQuotaAlerts();
			quotaNotifs = core1.notifications.list(50).filter((n) => n.kind === 'quota_exhausted');
			assert.strictEqual(quotaNotifs.length, 1);

			// VS Code multi-window atomic dispatch claim: first window claims, second is deduplicated
			assert.strictEqual(core1.store.claimIntrusiveDispatch(`vscode:${firstNotif.id}`), true);
			assert.strictEqual(core1.store.claimIntrusiveDispatch(`vscode:${firstNotif.dedupKey}`), true);

			// Concurrent second VS Code / daemon instance sharing state.db neither emits nor re-toasts
			coreWindowB = makeMockedCore();
			await coreWindowB.evaluateQuotaAlerts();
			assert.strictEqual(coreWindowB.notifications.list(50).filter((n) => n.kind === 'quota_exhausted').length, 1);
			assert.strictEqual(coreWindowB.store.claimIntrusiveDispatch(`vscode:${firstNotif.id}`), false);
			assert.strictEqual(coreWindowB.store.claimIntrusiveDispatch(`vscode:${firstNotif.dedupKey}`), false);
			coreWindowB.dispose();
			coreWindowB = undefined;

			// Simulated daemon restart on same SQLite DB must not re-emit
			core1.dispose();
			core2 = makeMockedCore();
			await core2.evaluateQuotaAlerts();
			quotaNotifs = core2.notifications.list(50).filter((n) => n.kind === 'quota_exhausted');
			assert.strictEqual(quotaNotifs.length, 1);

			// Recovery / new cycle (< errorThreshold) rearms the latch
			codexPercent = 12;
			cycleResetMs += 5 * 3600_000;
			await core2.evaluateQuotaAlerts();

			// Subsequent exhaustion in the new cycle emits exactly one new notification
			codexPercent = 100;
			await core2.evaluateQuotaAlerts();
			await core2.evaluateQuotaAlerts();
			quotaNotifs = core2.notifications.list(50).filter((n) => n.kind === 'quota_exhausted');
			assert.strictEqual(quotaNotifs.length, 2);
		} finally {
			coreWindowB?.dispose();
			core2?.dispose();
			core1.dispose();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
