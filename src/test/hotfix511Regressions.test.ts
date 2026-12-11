import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { DEFAULT_CORE_CONFIG, loadCoreConfig } from '../core/config';
import { CocrutvCore, CocrutvDaemonServer } from '../core/daemon';
import { StateStore } from '../core/stateStore';
import { parseRetryAfterMs } from '../providers/claude';
import {
	ProviderRateLimitError,
	type ProviderSnapshot,
	type UsageProvider,
} from '../providers/types';
import { ProviderRegistry } from '../registry';

const execFileAsync = promisify(execFile);

function rawHttpRequest(opts: {
	connectHost: string;
	port: number;
	path: string;
	method?: 'GET' | 'POST';
	headers?: Record<string, string>;
	body?: unknown;
}): Promise<{ status: number; rawBody: string; data: Record<string, unknown> }> {
	return new Promise((resolve, reject) => {
		const payload = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
		const req = http.request(
			{
				host: opts.connectHost,
				port: opts.port,
				path: opts.path,
				method: opts.method ?? 'GET',
				headers: {
					...(opts.headers ?? {}),
					...(payload
						? {
								'Content-Type': 'application/json',
								'Content-Length': String(Buffer.byteLength(payload)),
							}
						: {}),
				},
			},
			(res) => {
				let raw = '';
				res.on('data', (c) => (raw += c.toString()));
				res.on('end', () => {
					let data: Record<string, unknown> = {};
					try {
						data = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
					} catch {
						data = {};
					}
					resolve({ status: res.statusCode ?? 0, rawBody: raw, data });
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

describe('v5.1.1 hotfix: multi-interface Host/Origin, token log leak, 429 backoff & rotation', () => {
	it('enforces per-listener Host/Origin validation, scoped auth & SSE across real multi-interface sockets', async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-v511-multi-'));
		const core = new CocrutvCore({
			dbPath: path.join(tmpDir, 'state.db'),
			getConfig: () => ({
				...DEFAULT_CORE_CONFIG,
				workspaceRoot: tmpDir,
				desktopNotifications: false,
				daemonToken: '',
			}),
		});

		// Bind two distinct local addresses in one daemon process:
		// - 127.0.0.1 is classified as loopback (allows direct local read/supervise)
		// - 127.0.0.2 is classified as an explicit non-loopback interface (behaves identically to WireGuard 10.8.0.1)
		const secondaryHost = '127.0.0.2';
		const server = new CocrutvDaemonServer(core, {
			bindHosts: ['127.0.0.1', secondaryHost],
			port: 0,
			adminTokenHomeDir: tmpDir,
		});

		try {
			const port = await server.start();
			const urls = server.getListeningUrls();
			assert.strictEqual(urls.length, 2);
			assert.ok(urls.includes(`http://127.0.0.1:${port}`));
			assert.ok(urls.includes(`http://${secondaryHost}:${port}`));

			// Create Android-style scoped pairing bundle (read,supervise) and a read-only token
			const paired = core.tokens.generatePairingBundle({
				baseUrl: `http://${secondaryHost}:${port}`,
				label: 'Android WireGuard Test',
				scopes: ['read', 'supervise'],
				createdBy: 'test',
			});
			const readOnly = core.tokens.createToken({
				label: 'Read Only Viewer',
				scopes: ['read'],
				createdBy: 'test',
			});
			assert.ok(paired.pairingUri.startsWith('ask://pair?'));

			// 1. Secondary interface (natural Host, NO token, NO Origin): MUST return 401 (NOT 403!)
			const secUnauthRoot = await rawHttpRequest({
				connectHost: secondaryHost,
				port,
				path: '/',
				headers: { Host: `${secondaryHost}:${port}` },
			});
			assert.strictEqual(secUnauthRoot.status, 401);
			assert.match(String(secUnauthRoot.data.error), /authorization token/i);

			// 2. Cross-interface Host spoofing MUST return 403 (even WITH a valid scoped token!)
			const spoofLoopbackOnSec = await rawHttpRequest({
				connectHost: secondaryHost,
				port,
				path: '/api/v1/status',
				headers: {
					Host: `127.0.0.1:${port}`,
					Authorization: `Bearer ${paired.payload.token}`,
				},
			});
			assert.strictEqual(spoofLoopbackOnSec.status, 403);
			assert.match(String(spoofLoopbackOnSec.data.error), /Forbidden origin or Host/i);

			const spoofSecOnLoopback = await rawHttpRequest({
				connectHost: '127.0.0.1',
				port,
				path: '/api/v1/status',
				headers: {
					Host: `${secondaryHost}:${port}`,
					Authorization: `Bearer ${paired.payload.token}`,
				},
			});
			assert.strictEqual(spoofSecOnLoopback.status, 403);

			// 3. DNS rebinding Host, wrong port, evil Origin, null Origin, cross-site Sec-Fetch-Site -> ALWAYS 403
			const evilHost = await rawHttpRequest({
				connectHost: secondaryHost,
				port,
				path: '/api/v1/status',
				headers: {
					Host: `evil.attacker.example:${port}`,
					Authorization: `Bearer ${paired.payload.token}`,
				},
			});
			assert.strictEqual(evilHost.status, 403);

			const wrongPortHost = await rawHttpRequest({
				connectHost: secondaryHost,
				port,
				path: '/api/v1/status',
				headers: {
					Host: `${secondaryHost}:${port + 1}`,
					Authorization: `Bearer ${paired.payload.token}`,
				},
			});
			assert.strictEqual(wrongPortHost.status, 403);

			const evilOrigin = await rawHttpRequest({
				connectHost: secondaryHost,
				port,
				path: '/api/v1/status',
				headers: {
					Host: `${secondaryHost}:${port}`,
					Origin: 'https://evil.attacker.example',
					Authorization: `Bearer ${paired.payload.token}`,
				},
			});
			assert.strictEqual(evilOrigin.status, 403);

			const nullOrigin = await rawHttpRequest({
				connectHost: secondaryHost,
				port,
				path: '/api/v1/status',
				headers: {
					Host: `${secondaryHost}:${port}`,
					Origin: 'null',
					Authorization: `Bearer ${paired.payload.token}`,
				},
			});
			assert.strictEqual(nullOrigin.status, 403);

			const crossSite = await rawHttpRequest({
				connectHost: secondaryHost,
				port,
				path: '/api/v1/status',
				headers: {
					Host: `${secondaryHost}:${port}`,
					'Sec-Fetch-Site': 'cross-site',
					Authorization: `Bearer ${paired.payload.token}`,
				},
			});
			assert.strictEqual(crossSite.status, 403);

			// 4. Native HTTP client (NO Origin) on secondary interface WITH valid scoped token -> 200 REST + live SSE
			const secStatus = await rawHttpRequest({
				connectHost: secondaryHost,
				port,
				path: '/api/v1/status',
				headers: {
					Host: `${secondaryHost}:${port}`,
					Authorization: `Bearer ${paired.payload.token}`,
				},
			});
			assert.strictEqual(secStatus.status, 200);
			assert.deepStrictEqual(secStatus.data.authScopes, ['read', 'supervise']);

			const ssePayload = await new Promise<string>((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error('SSE timeout on secondary interface')), 4000);
				const req = http.request(
					{
						host: secondaryHost,
						port,
						path: '/api/v1/events',
						method: 'GET',
						headers: {
							Host: `${secondaryHost}:${port}`,
							Authorization: `Bearer ${paired.payload.token}`,
							Accept: 'text/event-stream',
						},
					},
					(res) => {
						assert.strictEqual(res.statusCode, 200);
						let buf = '';
						res.on('data', (chunk) => {
							buf += chunk.toString();
							if (buf.includes('event: connected') && buf.includes('Multi-Interface SSE OK')) {
								clearTimeout(timer);
								req.destroy();
								resolve(buf);
							}
						});
						setTimeout(() => {
							void core.notifications.emit({
								kind: 'session_completed',
								severity: 'info',
								title: 'Multi-Interface SSE OK',
								message: 'Verified over secondary interface',
							});
						}, 40);
					},
				);
				req.on('error', (err) => {
					if (!String(err).includes('ECONNRESET')) {
						clearTimeout(timer);
						reject(err);
					}
				});
				req.end();
			});
			assert.ok(ssePayload.includes('Multi-Interface SSE OK'));

			// 5. Loopback listener preserves direct local read/supervise (without static daemonToken),
			//    still blocks admin/approve without explicit token, and rejects bad Bearer tokens with 401
			const localStatus = await rawHttpRequest({
				connectHost: '127.0.0.1',
				port,
				path: '/api/v1/status',
				headers: { Host: `127.0.0.1:${port}` },
			});
			assert.strictEqual(localStatus.status, 200);
			assert.deepStrictEqual(localStatus.data.authScopes, ['read', 'supervise']);

			const localAdminBlocked = await rawHttpRequest({
				connectHost: '127.0.0.1',
				port,
				path: '/api/v1/tokens',
				headers: { Host: `127.0.0.1:${port}` },
			});
			assert.strictEqual(localAdminBlocked.status, 401);

			const localBadBearer = await rawHttpRequest({
				connectHost: '127.0.0.1',
				port,
				path: '/api/v1/status',
				headers: {
					Host: `127.0.0.1:${port}`,
					Authorization: 'Bearer definitely-invalid-token',
				},
			});
			assert.strictEqual(localBadBearer.status, 401);

			// 6. Scoped token boundaries & instant revocation on both REST and SSE
			const readOnlyRefresh = await rawHttpRequest({
				connectHost: secondaryHost,
				port,
				path: '/api/v1/refresh',
				method: 'POST',
				headers: {
					Host: `${secondaryHost}:${port}`,
					Authorization: `Bearer ${readOnly.plaintextToken}`,
				},
				body: {},
			});
			assert.strictEqual(readOnlyRefresh.status, 403);
			assert.match(String(readOnlyRefresh.data.error), /Insufficient token scope/i);

			assert.strictEqual(core.tokens.revokeToken(paired.token.id), true);
			const revokedRest = await rawHttpRequest({
				connectHost: secondaryHost,
				port,
				path: '/api/v1/status',
				headers: {
					Host: `${secondaryHost}:${port}`,
					Authorization: `Bearer ${paired.payload.token}`,
				},
			});
			assert.strictEqual(revokedRest.status, 401);
			assert.match(String(revokedRest.data.error), /revoked/i);

			const revokedSse = await rawHttpRequest({
				connectHost: secondaryHost,
				port,
				path: '/api/v1/events',
				headers: {
					Host: `${secondaryHost}:${port}`,
					Authorization: `Bearer ${paired.payload.token}`,
				},
			});
			assert.strictEqual(revokedSse.status, 401);
			assert.match(String(revokedSse.data.error), /revoked/i);
		} finally {
			await server.stop();
			core.dispose();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it('never leaks plaintext Bearer tokens to daemon.log and rotates primary token without losing SQLite state or scoped tokens', async () => {
		const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-v511-rotate-'));
		const dbPath = path.join(tmpHome, 'state.db');
		const cliDist = path.resolve(__dirname, '..', '..', 'dist', 'cli.js');
		assert.ok(fs.existsSync(cliDist), 'dist/cli.js must be built before running CLI tests');

		// Seed SQLite with a mission and a revocable scoped token
		const core = new CocrutvCore({
			dbPath,
			getConfig: () => ({
				...DEFAULT_CORE_CONFIG,
				workspaceRoot: tmpHome,
				desktopNotifications: false,
			}),
		});
		const mission = core.orchestrator.createMission({
			title: 'Preserve across token rotation',
			objective: 'Task A; Task B',
			workspaceRoot: tmpHome,
		});
		const scoped = core.tokens.createToken({
			label: 'Android Preserved Token',
			scopes: ['read', 'supervise'],
			createdBy: 'test',
		});
		core.dispose();

		try {
			const env = { ...process.env, ASK_HOME: tmpHome };

			// 1. Start background daemon on multi-interface without static daemonToken -> verify ZERO token leak in daemon.log
			const startRes = await execFileAsync(
				process.execPath,
				[cliDist, 'daemon', 'start', '--background', '--bind-hosts', '127.0.0.1,127.0.0.2', '--port', '4891', '--json'],
				{ env, timeout: 15000 },
			);
			const started = JSON.parse(startRes.stdout) as { running: boolean; healthy: boolean; logPath: string };
			assert.strictEqual(started.healthy, true);

			const logContent = fs.readFileSync(started.logPath, 'utf-8');
			assert.ok(!logContent.includes('Generated Bearer token'), 'daemon.log must never log generated Bearer token');
			assert.ok(!/\b[0-9a-f]{48,}\b/i.test(logContent), 'daemon.log must not contain any 48+ hex secret token');
			assert.ok(!/\bask_[A-Za-z0-9_-]{8,}/.test(logContent), 'daemon.log must not contain any ask_* token');

			await execFileAsync(process.execPath, [cliDist, 'daemon', 'stop', '--force'], { env, timeout: 10000 });

			// 2. Rotate primary token -> updates config.json without touching SQLite missions or scoped tokens
			const rotateRes = await execFileAsync(
				process.execPath,
				[cliDist, 'daemon', 'rotate-token', '--json'],
				{ env, timeout: 10000 },
			);
			const rotated = JSON.parse(rotateRes.stdout) as {
				rotated: boolean;
				primaryToken: string;
				sqlitePreserved: boolean;
				scopedTokensPreserved: number;
			};
			assert.strictEqual(rotated.rotated, true);
			assert.strictEqual(rotated.primaryToken.length, 64);
			assert.strictEqual(rotated.sqlitePreserved, true);
			assert.strictEqual(rotated.scopedTokensPreserved, 1);

			// Verify config.json persisted the rotated token
			const savedCfg = JSON.parse(fs.readFileSync(path.join(tmpHome, 'config.json'), 'utf-8')) as {
				daemonToken?: string;
			};
			assert.strictEqual(savedCfg.daemonToken, rotated.primaryToken);

			// Verify SQLite mission & scoped token are intact, and scoped token remains individually revocable
			const verifyCore = new CocrutvCore({ dbPath });
			try {
				const loadedMission = verifyCore.orchestrator.getMission(mission.id);
				assert.ok(loadedMission);
				assert.strictEqual(loadedMission.title, 'Preserve across token rotation');
				const verifyScoped = verifyCore.tokens.verifyToken(scoped.plaintextToken);
				assert.strictEqual(verifyScoped.valid, true);
				assert.strictEqual(verifyCore.tokens.revokeToken(scoped.token.id), true);
				assert.strictEqual(verifyCore.tokens.verifyToken(scoped.plaintextToken).valid, false);
			} finally {
				verifyCore.dispose();
			}

			// 3. Clearing primary token also preserves state cleanly
			const clearRes = await execFileAsync(
				process.execPath,
				[cliDist, 'daemon', 'rotate-token', '--clear', '--json'],
				{ env, timeout: 10000 },
			);
			const cleared = JSON.parse(clearRes.stdout) as { cleared: boolean; primaryToken?: string };
			assert.strictEqual(cleared.cleared, true);
			assert.strictEqual(cleared.primaryToken, undefined);
			const cfgAfterClear = loadCoreConfig(tmpHome);
			assert.strictEqual(typeof cfgAfterClear.daemonPort, 'number');
		} finally {
			try {
				await execFileAsync(process.execPath, [cliDist, 'daemon', 'stop', '--force'], {
					env: { ...process.env, ASK_HOME: tmpHome },
					timeout: 5000,
				});
			} catch {
				/* ignore */
			}
			fs.rmSync(tmpHome, { recursive: true, force: true });
		}
	});

	it('handles HTTP 429 Retry-After, exponential backoff, shared cross-process cache, log dedup & preserves last snapshot', async () => {
		const baseNow = Date.UTC(2026, 11, 11, 17, 0, 0);
		assert.strictEqual(parseRetryAfterMs('90', baseNow), 90_000);
		assert.strictEqual(parseRetryAfterMs('0', baseNow), 1_000);
		assert.strictEqual(
			parseRetryAfterMs(new Date(baseNow + 180_000).toUTCString(), baseNow),
			180_000,
		);
		assert.strictEqual(parseRetryAfterMs('invalid-header', baseNow), null);

		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-v511-429-'));
		const dbPath = path.join(tmpDir, 'state.db');
		const storeA = new StateStore(dbPath);
		const storeB = new StateStore(dbPath);

		let fakeNow = baseNow;
		let fetchCalls = 0;
		let mode: 'ok' | '429_retry_after' | '429_no_header' = 'ok';
		const loggedMessages: string[] = [];

		const stubClaude: UsageProvider = {
			id: 'claude',
			label: 'Claude',
			async detect() {
				return { detected: true };
			},
			async fetch(): Promise<ProviderSnapshot> {
				fetchCalls++;
				if (mode === '429_retry_after') {
					throw new ProviderRateLimitError('HTTP 429', 180_000, 'claude');
				}
				if (mode === '429_no_header') {
					throw new ProviderRateLimitError('HTTP 429', null, 'claude');
				}
				return {
					id: 'claude',
					label: 'Claude',
					windows: [
						{
							key: '5h',
							label: '5-Hour',
							scope: 'short',
							percent: 42,
							resetsAt: new Date(fakeNow + 3 * 3600_000),
							confidence: 'verified',
						},
					],
					stats: [],
					plan: 'Max',
					quotaStatus: 'verified',
					source: 'Claude OAuth Usage API',
					availability: 'available',
					fetchedAt: new Date(fakeNow),
				};
			},
		};

		const cfg = {
			...DEFAULT_CORE_CONFIG,
			enabled: { ...DEFAULT_CORE_CONFIG.enabled, claude: true },
		};

		const registryA = new ProviderRegistry('5.1.1', {
			getConfig: () => cfg,
			store: storeA,
			providers: [stubClaude],
			now: () => fakeNow,
			logError: (m) => loggedMessages.push(m),
		});
		const registryB = new ProviderRegistry('5.1.1', {
			getConfig: () => cfg,
			store: storeB,
			providers: [stubClaude],
			now: () => fakeNow,
			logError: (m) => loggedMessages.push(m),
		});

		try {
			// 1. First poll fetches live & persists cache
			assert.strictEqual(await registryA.refresh(), false);
			storeA.setMeta('latest_provider_snapshots', JSON.stringify(registryA.snapshotsForCache()));
			assert.strictEqual(fetchCalls, 1);

			// 2. Poll within 120s TTL on BOTH registryA and separate-process registryB -> ZERO additional live fetches!
			fakeNow += 45_000;
			assert.strictEqual(await registryA.refresh(), false);
			assert.strictEqual(await registryB.refresh(), false);
			assert.strictEqual(fetchCalls, 1);
			assert.strictEqual(registryB.states()[0].snapshot?.windows[0].percent, 42);

			// 3. Advance past 120s TTL and receive HTTP 429 with Retry-After: 180s
			fakeNow += 80_000;
			mode = '429_retry_after';
			assert.strictEqual(await registryA.refresh(), true);
			assert.strictEqual(fetchCalls, 2);
			assert.strictEqual(loggedMessages.length, 1);

			// Snapshot preserves last known 42% (NEVER 100% exhaustion!) and marks telemetryRateLimited
			const snapAfter429 = registryA.states()[0].snapshot;
			assert.ok(snapAfter429);
			assert.strictEqual(snapAfter429.windows[0].percent, 42);
			assert.strictEqual(snapAfter429.telemetryRateLimited, true);
			assert.strictEqual(snapAfter429.rateLimitedUntil, fakeNow + 180_000);

			// 4. Subsequent polls during the 180s backoff on BOTH A and B make ZERO HTTP requests and ZERO log spam!
			fakeNow += 60_000;
			assert.strictEqual(await registryA.refresh(), false);
			assert.strictEqual(await registryB.refresh(), false);
			assert.strictEqual(fetchCalls, 2);
			assert.strictEqual(loggedMessages.length, 1);

			// 5. After Retry-After expires, a second HTTP 429 doubles backoff to 240s and STILL deduplicates error logs!
			fakeNow += 125_000;
			mode = '429_no_header';
			assert.strictEqual(await registryA.refresh(), true);
			assert.strictEqual(fetchCalls, 3);
			assert.strictEqual(loggedMessages.length, 1, 'consecutive 429 within 10m must be log-deduplicated');
			assert.strictEqual(registryA.getPollGuard('claude').consecutiveRateLimits, 2);
			assert.strictEqual(registryA.getPollGuard('claude').nextAllowedFetchAt, fakeNow + 240_000);

			// 6. After backoff expires and upstream recovers, snapshot updates & backoff clears
			fakeNow += 245_000;
			mode = 'ok';
			assert.strictEqual(await registryA.refresh(), false);
			assert.strictEqual(fetchCalls, 4);
			assert.strictEqual(registryA.states()[0].snapshot?.telemetryRateLimited, false);
			assert.strictEqual(registryA.getPollGuard('claude').consecutiveRateLimits, 0);
		} finally {
			storeA.close();
			storeB.close();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
