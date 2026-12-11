import * as fs from 'fs';
import * as path from 'path';
import { cocrutvHomeDir } from './config';

export interface QuotaSample {
	providerId: string;
	windowKey: string;
	percent: number;
	sampledAt: number;
}

export interface StoredLock {
	path: string;
	lockId: string;
	agentId: string;
	agentName: string;
	workspace: string;
	reason: string;
	fencingToken: number;
	acquiredAt: number;
	heartbeatAt: number;
	expiresAt: number;
}

export interface StoredFinding {
	id: string;
	workspace: string;
	agentId: string;
	taskId?: string;
	title: string;
	summary: string;
	files: string[];
	createdAt: number;
}

export type ApiTokenScope = 'read' | 'supervise' | 'approve' | 'admin';

export interface StoredApiToken {
	id: string;
	label: string;
	tokenHash: string;
	tokenPrefix: string;
	scopes: ApiTokenScope[];
	allowedActions?: string[];
	createdBy: string;
	createdAt: number;
	expiresAt: number | null;
	revokedAt?: number;
	lastUsedAt?: number;
}

export interface StoredNotification {
	id: string;
	kind: string;
	severity: 'info' | 'warning' | 'error' | 'critical';
	title: string;
	message: string;
	dedupKey?: string;
	createdAt: number;
	updatedAt?: number;
	updateCount?: number;
	resolvedAt?: number;
	acked: boolean;
	payload?: Record<string, unknown>;
}

export interface DecisionAuditRecord {
	id: string;
	missionId?: string;
	taskId?: string;
	approvalId?: string;
	action: string;
	decidingAuthority: 'human' | 'orchestrator' | 'policy_engine';
	requestRecipient: 'human' | 'orchestrator' | 'agent';
	actorId: string;
	outcome: 'requested' | 'approved' | 'rejected' | 'escalated' | 'denied_privilege_escalation' | 'expired';
	escalationDepth: number;
	parentApprovalId?: string;
	delegatedScopeSummary?: string;
	reason: string;
	notifiedHuman: boolean;
	createdAt: number;
}

export interface DirectUsageEntry {
	id: string;
	vendor: string;
	model: string;
	inputTokens: number;
	outputTokens: number;
	costUsd: number;
	createdAt: number;
}

export interface GraphEventRecord {
	id: string;
	kind: string;
	payload: Record<string, unknown>;
	createdAt: number;
}

export interface QuotaAlertLatch {
	key: string;
	cycleKey: string;
	state: 'normal' | 'warning' | 'critical' | 'exhausted';
	exhaustedAlerted: boolean;
	criticalAlerted: boolean;
	warningAlerted?: boolean;
	forecastAlerted: boolean;
	lastPercent: number;
	resetsAtMs?: number | null;
	updatedAt: number;
}

interface SqliteDbLike {
	exec(sql: string): void;
	prepare(sql: string): {
		run(...params: unknown[]): unknown;
		get(...params: unknown[]): Record<string, unknown> | undefined;
		all(...params: unknown[]): Array<Record<string, unknown>>;
	};
	close(): void;
}

interface JsonFallbackState {
	meta: Record<string, string>;
	quotaSamples: QuotaSample[];
	locks: StoredLock[];
	agents: Record<string, string>;
	findings: StoredFinding[];
	graphEvents: GraphEventRecord[];
	notifications: StoredNotification[];
	directUsage: DirectUsageEntry[];
	missions: Record<string, string>;
	missionApprovals: Record<string, { missionId: string; taskId?: string; status: string; json: string; createdAt: number; decidedAt?: number }>;
	peerDirectory: Record<string, { alias?: string; json: string; updatedAt: number }>;
	peerMessages: Array<{ id: string; fromId: string; toId: string; deliveryStage: string; json: string; createdAt: number }>;
	decisionAudits: DecisionAuditRecord[];
	mandates: Record<string, { status: string; json: string; updatedAt: number }>;
	apiTokens: Record<string, StoredApiToken>;
}

function emptyJsonState(): JsonFallbackState {
	return {
		meta: {},
		quotaSamples: [],
		locks: [],
		agents: {},
		findings: [],
		graphEvents: [],
		notifications: [],
		directUsage: [],
		missions: {},
		missionApprovals: {},
		peerDirectory: {},
		peerMessages: [],
		decisionAudits: [],
		mandates: {},
		apiTokens: {},
	};
}

/**
 * Unified persistence layer backed by Node 22+ `node:sqlite` (`DatabaseSync`),
 * with automatic atomic JSON fallback when `node:sqlite` is unavailable.
 */
export class StateStore {
	private db: SqliteDbLike | null = null;
	private jsonState: JsonFallbackState | null = null;
	private readonly dbPath: string;
	private readonly jsonFallbackPath: string;

	constructor(dbPath?: string) {
		if (dbPath === ':memory:') {
			this.dbPath = ':memory:';
			this.jsonFallbackPath = '';
		} else {
			const resolved = dbPath || path.join(cocrutvHomeDir(), 'state.db');
			this.dbPath = resolved;
			this.jsonFallbackPath = resolved.replace(/\.db$/i, '') + '.json';
		}
		this.init();
	}

	private init(): void {
		if (this.dbPath !== ':memory:') {
			fs.mkdirSync(path.dirname(this.dbPath), { recursive: true, mode: 0o700 });
		}
		try {
			const sqlite = require('node:sqlite') as { DatabaseSync?: new (p: string) => SqliteDbLike };
			if (sqlite?.DatabaseSync) {
				this.db = new sqlite.DatabaseSync(this.dbPath);
				if (this.dbPath !== ':memory:') {
					try {
						this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000;');
					} catch {
						/* ignore pragma errors */
					}
				}
				this.db.exec(`
					CREATE TABLE IF NOT EXISTS meta (
						key TEXT PRIMARY KEY,
						value TEXT NOT NULL
					);
					CREATE TABLE IF NOT EXISTS quota_samples (
						id INTEGER PRIMARY KEY AUTOINCREMENT,
						provider_id TEXT NOT NULL,
						window_key TEXT NOT NULL,
						percent REAL NOT NULL,
						sampled_at INTEGER NOT NULL
					);
					CREATE INDEX IF NOT EXISTS idx_quota_samples_lookup
						ON quota_samples(provider_id, window_key, sampled_at DESC);
					CREATE TABLE IF NOT EXISTS locks (
						path TEXT PRIMARY KEY,
						lock_id TEXT NOT NULL,
						agent_id TEXT NOT NULL,
						agent_name TEXT NOT NULL,
						workspace TEXT NOT NULL,
						reason TEXT NOT NULL,
						fencing_token INTEGER NOT NULL,
						acquired_at INTEGER NOT NULL,
						heartbeat_at INTEGER NOT NULL,
						expires_at INTEGER NOT NULL
					);
					CREATE TABLE IF NOT EXISTS agents (
						id TEXT PRIMARY KEY,
						json TEXT NOT NULL,
						updated_at INTEGER NOT NULL
					);
					CREATE TABLE IF NOT EXISTS findings (
						id TEXT PRIMARY KEY,
						workspace TEXT NOT NULL,
						agent_id TEXT NOT NULL,
						task_id TEXT,
						title TEXT NOT NULL,
						summary TEXT NOT NULL,
						files_json TEXT NOT NULL,
						created_at INTEGER NOT NULL
					);
					CREATE TABLE IF NOT EXISTS graph_events (
						id TEXT PRIMARY KEY,
						kind TEXT NOT NULL,
						payload_json TEXT NOT NULL,
						created_at INTEGER NOT NULL
					);
					CREATE TABLE IF NOT EXISTS notifications (
						id TEXT PRIMARY KEY,
						kind TEXT NOT NULL,
						severity TEXT NOT NULL,
						title TEXT NOT NULL,
						message TEXT NOT NULL,
						dedup_key TEXT,
						created_at INTEGER NOT NULL,
						acked INTEGER NOT NULL DEFAULT 0,
						payload_json TEXT
					);
					CREATE TABLE IF NOT EXISTS direct_usage (
						id TEXT PRIMARY KEY,
						vendor TEXT NOT NULL,
						model TEXT NOT NULL,
						input_tokens INTEGER NOT NULL,
						output_tokens INTEGER NOT NULL,
						cost_usd REAL NOT NULL,
						created_at INTEGER NOT NULL
					);
					CREATE TABLE IF NOT EXISTS missions (
						id TEXT PRIMARY KEY,
						json TEXT NOT NULL,
						updated_at INTEGER NOT NULL
					);
					CREATE TABLE IF NOT EXISTS mission_approvals (
						id TEXT PRIMARY KEY,
						mission_id TEXT NOT NULL,
						task_id TEXT,
						status TEXT NOT NULL,
						json TEXT NOT NULL,
						created_at INTEGER NOT NULL,
						decided_at INTEGER
					);
					CREATE INDEX IF NOT EXISTS idx_mission_approvals_status
						ON mission_approvals(status, created_at DESC);
					CREATE TABLE IF NOT EXISTS peer_directory (
						identity TEXT PRIMARY KEY,
						alias TEXT UNIQUE,
						json TEXT NOT NULL,
						updated_at INTEGER NOT NULL
					);
					CREATE TABLE IF NOT EXISTS peer_messages (
						id TEXT PRIMARY KEY,
						from_id TEXT NOT NULL,
						to_id TEXT NOT NULL,
						delivery_stage TEXT NOT NULL,
						json TEXT NOT NULL,
						created_at INTEGER NOT NULL
					);
					CREATE TABLE IF NOT EXISTS decision_audit (
						id TEXT PRIMARY KEY,
						mission_id TEXT,
						task_id TEXT,
						approval_id TEXT,
						action TEXT NOT NULL,
						deciding_authority TEXT NOT NULL,
						request_recipient TEXT NOT NULL,
						actor_id TEXT NOT NULL,
						outcome TEXT NOT NULL,
						escalation_depth INTEGER NOT NULL DEFAULT 0,
						parent_approval_id TEXT,
						delegated_scope_summary TEXT,
						reason TEXT NOT NULL,
						notified_human INTEGER NOT NULL DEFAULT 0,
						created_at INTEGER NOT NULL
					);
					CREATE INDEX IF NOT EXISTS idx_decision_audit_time
						ON decision_audit(created_at DESC);
					CREATE INDEX IF NOT EXISTS idx_peer_messages_to
						ON peer_messages(to_id, created_at DESC);
					CREATE TABLE IF NOT EXISTS mandates (
						id TEXT PRIMARY KEY,
						status TEXT NOT NULL,
						json TEXT NOT NULL,
						updated_at INTEGER NOT NULL
					);
					CREATE INDEX IF NOT EXISTS idx_mandates_status
						ON mandates(status, updated_at DESC);
					CREATE TABLE IF NOT EXISTS api_tokens (
						id TEXT PRIMARY KEY,
						label TEXT NOT NULL,
						token_hash TEXT UNIQUE NOT NULL,
						token_prefix TEXT NOT NULL,
						scopes_json TEXT NOT NULL,
						allowed_actions_json TEXT,
						created_by TEXT NOT NULL,
						created_at INTEGER NOT NULL,
						expires_at INTEGER,
						revoked_at INTEGER,
						last_used_at INTEGER
					);
					CREATE INDEX IF NOT EXISTS idx_api_tokens_hash
						ON api_tokens(token_hash);
				`);
				if (this.dbPath !== ':memory:') {
					try {
						fs.chmodSync(this.dbPath, 0o600);
					} catch {
						/* best effort on non-POSIX filesystems */
					}
				}
				return;
			}
		} catch {
			this.db = null;
		}
		this.loadJsonFallback();
	}

	getDataVersion(): number {
		if (this.db) {
			try {
				const row = this.db.prepare('PRAGMA data_version').get();
				return Number(row?.data_version ?? 0);
			} catch {
				return 0;
			}
		}
		if (this.jsonFallbackPath && fs.existsSync(this.jsonFallbackPath)) {
			try {
				return fs.statSync(this.jsonFallbackPath).mtimeMs;
			} catch {
				return 0;
			}
		}
		return 0;
	}

	private loadJsonFallback(): void {
		if (!this.jsonFallbackPath || !fs.existsSync(this.jsonFallbackPath)) {
			this.jsonState = emptyJsonState();
			return;
		}
		try {
			const parsed = JSON.parse(fs.readFileSync(this.jsonFallbackPath, 'utf-8'));
			this.jsonState = { ...emptyJsonState(), ...parsed };
		} catch {
			this.jsonState = emptyJsonState();
		}
	}

	private saveJsonFallback(): void {
		if (!this.jsonState || !this.jsonFallbackPath) {
			return;
		}
		fs.mkdirSync(path.dirname(this.jsonFallbackPath), { recursive: true, mode: 0o700 });
		const tmp = `${this.jsonFallbackPath}.tmp-${process.pid}`;
		fs.writeFileSync(tmp, JSON.stringify(this.jsonState, null, 2), { encoding: 'utf-8', mode: 0o600 });
		fs.renameSync(tmp, this.jsonFallbackPath);
		try {
			fs.chmodSync(this.jsonFallbackPath, 0o600);
		} catch {
			/* best effort on non-POSIX filesystems */
		}
	}

	getMeta(key: string): string | null {
		if (this.db) {
			const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
			return row ? String(row.value) : null;
		}
		return this.jsonState?.meta[key] ?? null;
	}

	setMeta(key: string, value: string): void {
		if (this.db) {
			this.db
				.prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
				.run(key, value);
			return;
		}
		if (this.jsonState) {
			this.jsonState.meta[key] = value;
			this.saveJsonFallback();
		}
	}

	/**
	 * Reads a persistent quota notification latch keyed by provider/account/window.
	 */
	getQuotaAlertLatch(key: string): QuotaAlertLatch | null {
		const raw = this.getMeta(`quota_latch:${key}`);
		if (!raw) {
			return null;
		}
		try {
			return JSON.parse(raw) as QuotaAlertLatch;
		} catch {
			return null;
		}
	}

	/**
	 * Persists a quota notification latch across daemon and VS Code restarts.
	 */
	setQuotaAlertLatch(latch: QuotaAlertLatch): void {
		this.setMeta(`quota_latch:${latch.key}`, JSON.stringify(latch));
	}

	/**
	 * Atomically claims the right to emit a given cycle alert flag (`exhaustedAlerted`,
	 * `criticalAlerted`, `warningAlerted`, or `forecastAlerted`) so concurrent processes
	 * sharing the SQLite DB do not double-emit for the same exhaustion/critical episode.
	 */
	tryClaimQuotaCycleAlert(
		latchKey: string,
		field: 'exhaustedAlerted' | 'criticalAlerted' | 'warningAlerted' | 'forecastAlerted',
		nextLatch: QuotaAlertLatch,
		resetConfirmed = false,
	): boolean {
		const metaKey = `quota_latch:${latchKey}`;
		if (this.db) {
			this.db.exec('BEGIN IMMEDIATE');
			try {
				const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(metaKey);
				if (row && !resetConfirmed) {
					try {
						const prev = JSON.parse(String(row.value)) as QuotaAlertLatch;
						if (prev[field]) {
							this.db.exec('COMMIT');
							return false;
						}
					} catch {
						/* overwrite corrupted latch */
					}
				}
				this.db
					.prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
					.run(metaKey, JSON.stringify(nextLatch));
				this.db.exec('COMMIT');
				return true;
			} catch (err) {
				try {
					this.db.exec('ROLLBACK');
				} catch {
					/* ignore */
				}
				throw err;
			}
		}
		const prev = this.getQuotaAlertLatch(latchKey);
		if (prev && !resetConfirmed && prev[field]) {
			return false;
		}
		this.setQuotaAlertLatch(nextLatch);
		return true;
	}

	/**
	 * Claims one-time intrusive UI popup dispatch across multiple VS Code windows or daemon processes.
	 * Returns `true` only for the first caller for a given dispatch key.
	 */
	claimIntrusiveDispatch(dispatchKey: string): boolean {
		if (!dispatchKey) {
			return true;
		}
		const metaKey = `intrusive_dispatched:${dispatchKey}`;
		if (this.db) {
			const res = this.db
				.prepare('INSERT OR IGNORE INTO meta(key, value) VALUES(?, ?)')
				.run(metaKey, String(Date.now())) as { changes?: number } | undefined;
			return Number(res?.changes ?? 0) > 0;
		}
		if (this.jsonState) {
			if (this.jsonState.meta[metaKey]) {
				return false;
			}
			this.jsonState.meta[metaKey] = String(Date.now());
			this.saveJsonFallback();
			return true;
		}
		return true;
	}

	nextFencingToken(): number {
		if (this.db) {
			this.db.exec('BEGIN IMMEDIATE');
			try {
				const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get('fencing_seq');
				const current = Number(row ? String(row.value) : '0');
				const next = (Number.isFinite(current) ? current : 0) + 1;
				this.db
					.prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
					.run('fencing_seq', String(next));
				this.db.exec('COMMIT');
				return next;
			} catch (err) {
				try {
					this.db.exec('ROLLBACK');
				} catch {
					/* ignore */
				}
				throw err;
			}
		}
		const current = Number(this.getMeta('fencing_seq') ?? '0');
		const next = (Number.isFinite(current) ? current : 0) + 1;
		this.setMeta('fencing_seq', String(next));
		return next;
	}

	/**
	 * Atomically prunes expired locks, checks exact and ancestor/descendant conflicts,
	 * increments fencing_seq, and acquires the lock inside a single BEGIN IMMEDIATE transaction.
	 */
	tryAcquireLockAtomic(params: {
		normPath: string;
		sep: string;
		lockId: string;
		agentId: string;
		agentName: string;
		workspace: string;
		reason: string;
		now: number;
		leaseMs: number;
	}): { granted: true; lock: StoredLock; expired: StoredLock[] } | { granted: false; conflict: StoredLock; expired: StoredLock[] } {
		const { normPath, sep, lockId, agentId, agentName, workspace, reason, now, leaseMs } = params;
		const runLogic = (allLocks: StoredLock[], setLocks: (expired: StoredLock[], nextLock: StoredLock) => void, allocFence: () => number) => {
			const expired: StoredLock[] = [];
			const active: StoredLock[] = [];
			for (const l of allLocks) {
				if (l.expiresAt <= now) {
					expired.push(l);
				} else {
					active.push(l);
				}
			}
			const existing = active.find((l) => l.path === normPath);
			const hierarchyConflict = !existing
				? active.find(
						(l) =>
							l.agentId !== agentId &&
							(normPath.startsWith(l.path + sep) || l.path.startsWith(normPath + sep)),
					)
				: undefined;
			const blocker = existing && existing.agentId !== agentId ? existing : hierarchyConflict;
			if (blocker) {
				return { granted: false as const, conflict: blocker, expired };
			}
			const fencingToken = allocFence();
			const nextLock: StoredLock = {
				path: normPath,
				lockId: existing?.lockId ?? lockId,
				agentId,
				agentName,
				workspace,
				reason,
				fencingToken,
				acquiredAt: existing?.acquiredAt ?? now,
				heartbeatAt: now,
				expiresAt: now + leaseMs,
			};
			setLocks(expired, nextLock);
			return { granted: true as const, lock: nextLock, expired };
		};

		if (this.db) {
			this.db.exec('BEGIN IMMEDIATE');
			try {
				const rows = this.db.prepare('SELECT * FROM locks ORDER BY acquired_at DESC').all();
				const allLocks: StoredLock[] = rows.map((r) => ({
					path: String(r.path),
					lockId: String(r.lock_id),
					agentId: String(r.agent_id),
					agentName: String(r.agent_name),
					workspace: String(r.workspace),
					reason: String(r.reason),
					fencingToken: Number(r.fencing_token),
					acquiredAt: Number(r.acquired_at),
					heartbeatAt: Number(r.heartbeat_at),
					expiresAt: Number(r.expires_at),
				}));
				const res = runLogic(
					allLocks,
					(expired, nextLock) => {
						for (const ex of expired) {
							this.db!.prepare('DELETE FROM locks WHERE path = ?').run(ex.path);
						}
						this.db!
							.prepare(
								`INSERT INTO locks(path, lock_id, agent_id, agent_name, workspace, reason, fencing_token, acquired_at, heartbeat_at, expires_at)
								 VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
								 ON CONFLICT(path) DO UPDATE SET
								   lock_id = excluded.lock_id,
								   agent_id = excluded.agent_id,
								   agent_name = excluded.agent_name,
								   workspace = excluded.workspace,
								   reason = excluded.reason,
								   fencing_token = excluded.fencing_token,
								   acquired_at = excluded.acquired_at,
								   heartbeat_at = excluded.heartbeat_at,
								   expires_at = excluded.expires_at`,
							)
							.run(
								nextLock.path,
								nextLock.lockId,
								nextLock.agentId,
								nextLock.agentName,
								nextLock.workspace,
								nextLock.reason,
								nextLock.fencingToken,
								nextLock.acquiredAt,
								nextLock.heartbeatAt,
								nextLock.expiresAt,
							);
					},
					() => {
						const row = this.db!.prepare('SELECT value FROM meta WHERE key = ?').get('fencing_seq');
						const cur = Number(row ? String(row.value) : '0');
						const next = (Number.isFinite(cur) ? cur : 0) + 1;
						this.db!
							.prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
							.run('fencing_seq', String(next));
						return next;
					},
				);
				if (!res.granted && res.expired.length > 0) {
					for (const ex of res.expired) {
						this.db.prepare('DELETE FROM locks WHERE path = ?').run(ex.path);
					}
				}
				this.db.exec('COMMIT');
				return res;
			} catch (err) {
				try {
					this.db.exec('ROLLBACK');
				} catch {
					/* ignore */
				}
				throw err;
			}
		}

		const allLocks = [...(this.jsonState?.locks ?? [])];
		return runLogic(
			allLocks,
			(expired, nextLock) => {
				if (this.jsonState) {
					const expiredPaths = new Set(expired.map((e) => e.path));
					this.jsonState.locks = this.jsonState.locks.filter(
						(l) => !expiredPaths.has(l.path) && l.path !== nextLock.path,
					);
					this.jsonState.locks.push(nextLock);
					this.saveJsonFallback();
				}
			},
			() => this.nextFencingToken(),
		);
	}

	recordQuotaSample(sample: QuotaSample): void {
		if (this.db) {
			this.db
				.prepare('INSERT INTO quota_samples(provider_id, window_key, percent, sampled_at) VALUES(?, ?, ?, ?)')
				.run(sample.providerId, sample.windowKey, sample.percent, sample.sampledAt);
			// Retain up to 7 days of samples to keep DB compact.
			const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
			this.db.prepare('DELETE FROM quota_samples WHERE sampled_at < ?').run(cutoff);
			return;
		}
		if (this.jsonState) {
			this.jsonState.quotaSamples.push(sample);
			const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
			this.jsonState.quotaSamples = this.jsonState.quotaSamples.filter((s) => s.sampledAt >= cutoff);
			this.saveJsonFallback();
		}
	}

	getQuotaSamples(providerId: string, windowKey: string, sinceMs: number): QuotaSample[] {
		if (this.db) {
			const rows = this.db
				.prepare(
					'SELECT provider_id, window_key, percent, sampled_at FROM quota_samples WHERE provider_id = ? AND window_key = ? AND sampled_at >= ? ORDER BY sampled_at ASC',
				)
				.all(providerId, windowKey, sinceMs);
			return rows.map((r) => ({
				providerId: String(r.provider_id),
				windowKey: String(r.window_key),
				percent: Number(r.percent),
				sampledAt: Number(r.sampled_at),
			}));
		}
		return (this.jsonState?.quotaSamples ?? [])
			.filter((s) => s.providerId === providerId && s.windowKey === windowKey && s.sampledAt >= sinceMs)
			.sort((a, b) => a.sampledAt - b.sampledAt);
	}

	getAllLocks(): StoredLock[] {
		if (this.db) {
			const rows = this.db.prepare('SELECT * FROM locks ORDER BY acquired_at DESC').all();
			return rows.map((r) => ({
				path: String(r.path),
				lockId: String(r.lock_id),
				agentId: String(r.agent_id),
				agentName: String(r.agent_name),
				workspace: String(r.workspace),
				reason: String(r.reason),
				fencingToken: Number(r.fencing_token),
				acquiredAt: Number(r.acquired_at),
				heartbeatAt: Number(r.heartbeat_at),
				expiresAt: Number(r.expires_at),
			}));
		}
		return [...(this.jsonState?.locks ?? [])];
	}

	upsertLock(lock: StoredLock): void {
		if (this.db) {
			this.db
				.prepare(
					`INSERT INTO locks(path, lock_id, agent_id, agent_name, workspace, reason, fencing_token, acquired_at, heartbeat_at, expires_at)
					 VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
					 ON CONFLICT(path) DO UPDATE SET
					   lock_id = excluded.lock_id,
					   agent_id = excluded.agent_id,
					   agent_name = excluded.agent_name,
					   workspace = excluded.workspace,
					   reason = excluded.reason,
					   fencing_token = excluded.fencing_token,
					   acquired_at = excluded.acquired_at,
					   heartbeat_at = excluded.heartbeat_at,
					   expires_at = excluded.expires_at`,
				)
				.run(
					lock.path,
					lock.lockId,
					lock.agentId,
					lock.agentName,
					lock.workspace,
					lock.reason,
					lock.fencingToken,
					lock.acquiredAt,
					lock.heartbeatAt,
					lock.expiresAt,
				);
			return;
		}
		if (this.jsonState) {
			const idx = this.jsonState.locks.findIndex((l) => l.path === lock.path);
			if (idx >= 0) {
				this.jsonState.locks[idx] = lock;
			} else {
				this.jsonState.locks.push(lock);
			}
			this.saveJsonFallback();
		}
	}

	deleteLock(lockPath: string): void {
		if (this.db) {
			this.db.prepare('DELETE FROM locks WHERE path = ?').run(lockPath);
			return;
		}
		if (this.jsonState) {
			this.jsonState.locks = this.jsonState.locks.filter((l) => l.path !== lockPath);
			this.saveJsonFallback();
		}
	}

	clearLocks(workspace?: string): number {
		if (this.db) {
			const before = this.getAllLocks().length;
			if (workspace) {
				this.db.prepare('DELETE FROM locks WHERE workspace = ?').run(workspace);
			} else {
				this.db.prepare('DELETE FROM locks').run();
			}
			return before - this.getAllLocks().length;
		}
		if (this.jsonState) {
			const before = this.jsonState.locks.length;
			this.jsonState.locks = workspace
				? this.jsonState.locks.filter((l) => l.workspace !== workspace)
				: [];
			this.saveJsonFallback();
			return before - this.jsonState.locks.length;
		}
		return 0;
	}

	saveAgentJson(id: string, json: string, updatedAt: number): void {
		if (this.db) {
			this.db
				.prepare(
					'INSERT INTO agents(id, json, updated_at) VALUES(?, ?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at',
				)
				.run(id, json, updatedAt);
			return;
		}
		if (this.jsonState) {
			this.jsonState.agents[id] = json;
			this.saveJsonFallback();
		}
	}

	getAllAgentJsons(): string[] {
		if (this.db) {
			return this.db
				.prepare('SELECT json FROM agents ORDER BY updated_at DESC')
				.all()
				.map((r) => String(r.json));
		}
		return Object.values(this.jsonState?.agents ?? {});
	}

	deleteAgent(id: string): void {
		if (this.db) {
			this.db.prepare('DELETE FROM agents WHERE id = ?').run(id);
			return;
		}
		if (this.jsonState) {
			delete this.jsonState.agents[id];
			this.saveJsonFallback();
		}
	}

	addFinding(finding: StoredFinding): void {
		if (this.db) {
			this.db
				.prepare(
					`INSERT INTO findings(id, workspace, agent_id, task_id, title, summary, files_json, created_at)
					 VALUES(?, ?, ?, ?, ?, ?, ?, ?)
					 ON CONFLICT(id) DO UPDATE SET
					   summary = excluded.summary,
					   files_json = excluded.files_json,
					   created_at = excluded.created_at`,
				)
				.run(
					finding.id,
					finding.workspace,
					finding.agentId,
					finding.taskId ?? null,
					finding.title,
					finding.summary,
					JSON.stringify(finding.files),
					finding.createdAt,
				);
			return;
		}
		if (this.jsonState) {
			this.jsonState.findings.unshift(finding);
			this.saveJsonFallback();
		}
	}

	listFindings(limit = 50): StoredFinding[] {
		if (this.db) {
			return this.db
				.prepare('SELECT * FROM findings ORDER BY created_at DESC LIMIT ?')
				.all(limit)
				.map((r) => ({
					id: String(r.id),
					workspace: String(r.workspace),
					agentId: String(r.agent_id),
					taskId: r.task_id ? String(r.task_id) : undefined,
					title: String(r.title),
					summary: String(r.summary),
					files: JSON.parse(String(r.files_json || '[]')) as string[],
					createdAt: Number(r.created_at),
				}));
		}
		return (this.jsonState?.findings ?? []).slice(0, limit);
	}

	addGraphEvent(ev: GraphEventRecord): void {
		if (this.db) {
			this.db
				.prepare('INSERT OR REPLACE INTO graph_events(id, kind, payload_json, created_at) VALUES(?, ?, ?, ?)')
				.run(ev.id, ev.kind, JSON.stringify(ev.payload), ev.createdAt);
			return;
		}
		if (this.jsonState) {
			this.jsonState.graphEvents.unshift(ev);
			if (this.jsonState.graphEvents.length > 500) {
				this.jsonState.graphEvents = this.jsonState.graphEvents.slice(0, 500);
			}
			this.saveJsonFallback();
		}
	}

	listGraphEvents(limit = 200): GraphEventRecord[] {
		if (this.db) {
			return this.db
				.prepare('SELECT * FROM graph_events ORDER BY created_at DESC LIMIT ?')
				.all(limit)
				.map((r) => ({
					id: String(r.id),
					kind: String(r.kind),
					payload: JSON.parse(String(r.payload_json || '{}')) as Record<string, unknown>,
					createdAt: Number(r.created_at),
				}));
		}
		return (this.jsonState?.graphEvents ?? []).slice(0, limit);
	}

	addNotification(n: StoredNotification): void {
		if (this.db) {
			this.db
				.prepare(
					`INSERT OR REPLACE INTO notifications(id, kind, severity, title, message, dedup_key, created_at, acked, payload_json)
					 VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					n.id,
					n.kind,
					n.severity,
					n.title,
					n.message,
					n.dedupKey ?? null,
					n.createdAt,
					n.acked ? 1 : 0,
					n.payload ? JSON.stringify(n.payload) : null,
				);
			return;
		}
		if (this.jsonState) {
			this.jsonState.notifications.unshift(n);
			if (this.jsonState.notifications.length > 200) {
				this.jsonState.notifications = this.jsonState.notifications.slice(0, 200);
			}
			this.saveJsonFallback();
		}
	}

	listNotifications(limit = 50): StoredNotification[] {
		if (this.db) {
			return this.db
				.prepare('SELECT * FROM notifications ORDER BY created_at DESC LIMIT ?')
				.all(limit)
				.map((r) => {
					const payload = r.payload_json
						? (JSON.parse(String(r.payload_json)) as Record<string, unknown>)
						: undefined;
					return {
						id: String(r.id),
						kind: String(r.kind),
						severity: String(r.severity) as StoredNotification['severity'],
						title: String(r.title),
						message: String(r.message),
						dedupKey: r.dedup_key ? String(r.dedup_key) : undefined,
						createdAt: Number(r.created_at),
						updatedAt: typeof payload?._updatedAt === 'number' ? payload._updatedAt : undefined,
						updateCount: typeof payload?._updateCount === 'number' ? payload._updateCount : undefined,
						resolvedAt: typeof payload?._resolvedAt === 'number' ? payload._resolvedAt : undefined,
						acked: Number(r.acked) === 1,
						payload,
					};
				});
		}
		return (this.jsonState?.notifications ?? []).slice(0, limit);
	}

	ackNotification(id: string): boolean {
		if (this.db) {
			const existing = this.db.prepare('SELECT id FROM notifications WHERE id = ?').get(id);
			if (!existing) {
				return false;
			}
			this.db.prepare('UPDATE notifications SET acked = 1 WHERE id = ?').run(id);
			return true;
		}
		if (this.jsonState) {
			const target = this.jsonState.notifications.find((n) => n.id === id);
			if (!target) {
				return false;
			}
			target.acked = true;
			this.saveJsonFallback();
			return true;
		}
		return false;
	}

	/** Marks all unacknowledged notifications as acknowledged and returns how many changed. */
	ackAllNotifications(): number {
		if (this.db) {
			const row = this.db.prepare('SELECT COUNT(*) as c FROM notifications WHERE acked = 0').get();
			const count = Number(row?.c ?? 0);
			if (count > 0) {
				this.db.prepare('UPDATE notifications SET acked = 1 WHERE acked = 0').run();
			}
			return count;
		}
		if (this.jsonState) {
			let count = 0;
			for (const n of this.jsonState.notifications) {
				if (!n.acked) {
					n.acked = true;
					count++;
				}
			}
			if (count > 0) {
				this.saveJsonFallback();
			}
			return count;
		}
		return 0;
	}

	recordDirectUsage(entry: DirectUsageEntry): void {
		if (this.db) {
			this.db
				.prepare(
					'INSERT OR REPLACE INTO direct_usage(id, vendor, model, input_tokens, output_tokens, cost_usd, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)',
				)
				.run(entry.id, entry.vendor, entry.model, entry.inputTokens, entry.outputTokens, entry.costUsd, entry.createdAt);
			return;
		}
		if (this.jsonState) {
			this.jsonState.directUsage.unshift(entry);
			this.saveJsonFallback();
		}
	}

	listDirectUsage(sinceMs = 0): DirectUsageEntry[] {
		if (this.db) {
			return this.db
				.prepare('SELECT * FROM direct_usage WHERE created_at >= ? ORDER BY created_at DESC')
				.all(sinceMs)
				.map((r) => ({
					id: String(r.id),
					vendor: String(r.vendor),
					model: String(r.model),
					inputTokens: Number(r.input_tokens),
					outputTokens: Number(r.output_tokens),
					costUsd: Number(r.cost_usd),
					createdAt: Number(r.created_at),
				}));
		}
		return (this.jsonState?.directUsage ?? []).filter((e) => e.createdAt >= sinceMs);
	}

	saveMissionJson(id: string, json: string, updatedAt: number): void {
		if (this.db) {
			this.db
				.prepare(
					'INSERT INTO missions(id, json, updated_at) VALUES(?, ?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at',
				)
				.run(id, json, updatedAt);
			return;
		}
		if (this.jsonState) {
			this.jsonState.missions[id] = json;
			this.saveJsonFallback();
		}
	}

	getMissionJson(id: string): string | null {
		if (this.db) {
			const row = this.db.prepare('SELECT json FROM missions WHERE id = ?').get(id);
			return row ? String(row.json) : null;
		}
		return this.jsonState?.missions[id] ?? null;
	}

	listMissionJsons(limit = 100): string[] {
		if (this.db) {
			return this.db
				.prepare('SELECT json FROM missions ORDER BY updated_at DESC LIMIT ?')
				.all(limit)
				.map((r) => String(r.json));
		}
		return Object.values(this.jsonState?.missions ?? {}).slice(0, limit);
	}

	deleteMission(id: string): void {
		if (this.db) {
			this.db.prepare('DELETE FROM missions WHERE id = ?').run(id);
			return;
		}
		if (this.jsonState) {
			delete this.jsonState.missions[id];
			this.saveJsonFallback();
		}
	}

	saveMissionApproval(record: {
		id: string;
		missionId: string;
		taskId?: string;
		status: string;
		json: string;
		createdAt: number;
		decidedAt?: number;
	}): void {
		if (this.db) {
			this.db
				.prepare(
					`INSERT INTO mission_approvals(id, mission_id, task_id, status, json, created_at, decided_at)
					 VALUES(?, ?, ?, ?, ?, ?, ?)
					 ON CONFLICT(id) DO UPDATE SET
					   status = excluded.status,
					   json = excluded.json,
					   decided_at = excluded.decided_at`,
				)
				.run(
					record.id,
					record.missionId,
					record.taskId ?? null,
					record.status,
					record.json,
					record.createdAt,
					record.decidedAt ?? null,
				);
			return;
		}
		if (this.jsonState) {
			this.jsonState.missionApprovals[record.id] = {
				missionId: record.missionId,
				taskId: record.taskId,
				status: record.status,
				json: record.json,
				createdAt: record.createdAt,
				decidedAt: record.decidedAt,
			};
			this.saveJsonFallback();
		}
	}

	listMissionApprovalJsons(status?: string, limit = 100): string[] {
		if (this.db) {
			if (status) {
				return this.db
					.prepare('SELECT json FROM mission_approvals WHERE status = ? ORDER BY created_at DESC LIMIT ?')
					.all(status, limit)
					.map((r) => String(r.json));
			}
			return this.db
				.prepare('SELECT json FROM mission_approvals ORDER BY created_at DESC LIMIT ?')
				.all(limit)
				.map((r) => String(r.json));
		}
		return Object.values(this.jsonState?.missionApprovals ?? {})
			.filter((r) => !status || r.status === status)
			.sort((a, b) => b.createdAt - a.createdAt)
			.slice(0, limit)
			.map((r) => r.json);
	}

	getMissionApprovalJson(id: string): string | null {
		if (this.db) {
			const row = this.db.prepare('SELECT json FROM mission_approvals WHERE id = ?').get(id);
			return row ? String(row.json) : null;
		}
		return this.jsonState?.missionApprovals[id]?.json ?? null;
	}

	savePeerDirectoryEntry(identity: string, alias: string | null, json: string, updatedAt: number): void {
		if (this.db) {
			this.db
				.prepare(
					`INSERT INTO peer_directory(identity, alias, json, updated_at) VALUES(?, ?, ?, ?)
					 ON CONFLICT(identity) DO UPDATE SET alias = excluded.alias, json = excluded.json, updated_at = excluded.updated_at`,
				)
				.run(identity, alias, json, updatedAt);
			return;
		}
		if (this.jsonState) {
			if (alias) {
				for (const [k, v] of Object.entries(this.jsonState.peerDirectory)) {
					if (k !== identity && v.alias === alias) {
						throw new Error(`Alias '${alias}' already belongs to another peer (${k})`);
					}
				}
			}
			this.jsonState.peerDirectory[identity] = { alias: alias ?? undefined, json, updatedAt };
			this.saveJsonFallback();
		}
	}

	listPeerDirectoryJsons(): string[] {
		if (this.db) {
			return this.db
				.prepare('SELECT json FROM peer_directory ORDER BY updated_at DESC')
				.all()
				.map((r) => String(r.json));
		}
		return Object.values(this.jsonState?.peerDirectory ?? {})
			.sort((a, b) => b.updatedAt - a.updatedAt)
			.map((v) => v.json);
	}

	deletePeerDirectoryEntry(identity: string): void {
		if (this.db) {
			this.db.prepare('DELETE FROM peer_directory WHERE identity = ?').run(identity);
			return;
		}
		if (this.jsonState) {
			delete this.jsonState.peerDirectory[identity];
			this.saveJsonFallback();
		}
	}

	savePeerMessage(record: {
		id: string;
		fromId: string;
		toId: string;
		deliveryStage: string;
		json: string;
		createdAt: number;
	}): void {
		if (this.db) {
			this.db
				.prepare(
					`INSERT INTO peer_messages(id, from_id, to_id, delivery_stage, json, created_at)
					 VALUES(?, ?, ?, ?, ?, ?)
					 ON CONFLICT(id) DO UPDATE SET delivery_stage = excluded.delivery_stage, json = excluded.json`,
				)
				.run(record.id, record.fromId, record.toId, record.deliveryStage, record.json, record.createdAt);
			return;
		}
		if (this.jsonState) {
			const idx = this.jsonState.peerMessages.findIndex((m) => m.id === record.id);
			if (idx >= 0) {
				this.jsonState.peerMessages[idx] = record;
			} else {
				this.jsonState.peerMessages.unshift(record);
				if (this.jsonState.peerMessages.length > 500) {
					this.jsonState.peerMessages = this.jsonState.peerMessages.slice(0, 500);
				}
			}
			this.saveJsonFallback();
		}
	}

	listPeerMessages(filter: { toId?: string; fromId?: string; limit?: number } = {}): string[] {
		const limit = filter.limit ?? 100;
		if (this.db) {
			if (filter.toId && filter.fromId) {
				return this.db
					.prepare('SELECT json FROM peer_messages WHERE to_id = ? AND from_id = ? ORDER BY created_at DESC LIMIT ?')
					.all(filter.toId, filter.fromId, limit)
					.map((r) => String(r.json));
			}
			if (filter.toId) {
				return this.db
					.prepare('SELECT json FROM peer_messages WHERE to_id = ? ORDER BY created_at DESC LIMIT ?')
					.all(filter.toId, limit)
					.map((r) => String(r.json));
			}
			if (filter.fromId) {
				return this.db
					.prepare('SELECT json FROM peer_messages WHERE from_id = ? ORDER BY created_at DESC LIMIT ?')
					.all(filter.fromId, limit)
					.map((r) => String(r.json));
			}
			return this.db
				.prepare('SELECT json FROM peer_messages ORDER BY created_at DESC LIMIT ?')
				.all(limit)
				.map((r) => String(r.json));
		}
		return (this.jsonState?.peerMessages ?? [])
			.filter((m) => (!filter.toId || m.toId === filter.toId) && (!filter.fromId || m.fromId === filter.fromId))
			.sort((a, b) => b.createdAt - a.createdAt)
			.slice(0, limit)
			.map((m) => m.json);
	}

	/** Persists a full audit record of every internal/delegated/human authorization decision without emitting notifications. */
	addDecisionAudit(record: DecisionAuditRecord): void {
		if (this.db) {
			this.db
				.prepare(
					`INSERT OR REPLACE INTO decision_audit(
						id, mission_id, task_id, approval_id, action, deciding_authority,
						request_recipient, actor_id, outcome, escalation_depth, parent_approval_id,
						delegated_scope_summary, reason, notified_human, created_at
					) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					record.id,
					record.missionId ?? null,
					record.taskId ?? null,
					record.approvalId ?? null,
					record.action,
					record.decidingAuthority,
					record.requestRecipient,
					record.actorId,
					record.outcome,
					record.escalationDepth,
					record.parentApprovalId ?? null,
					record.delegatedScopeSummary ?? null,
					record.reason,
					record.notifiedHuman ? 1 : 0,
					record.createdAt,
				);
			return;
		}
		if (this.jsonState) {
			this.jsonState.decisionAudits = [
				record,
				...(this.jsonState.decisionAudits ?? []).filter((d) => d.id !== record.id),
			].slice(0, 1000);
			this.saveJsonFallback();
		}
	}

	listDecisionAudits(filter: { missionId?: string; recipient?: string; limit?: number } = {}): DecisionAuditRecord[] {
		const limit = filter.limit ?? 100;
		if (this.db) {
			const clauses: string[] = [];
			const params: unknown[] = [];
			if (filter.missionId) {
				clauses.push('mission_id = ?');
				params.push(filter.missionId);
			}
			if (filter.recipient) {
				clauses.push('request_recipient = ?');
				params.push(filter.recipient);
			}
			const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
			params.push(limit);
			return this.db
				.prepare(`SELECT * FROM decision_audit ${where} ORDER BY created_at DESC LIMIT ?`)
				.all(...params)
				.map((r) => ({
					id: String(r.id),
					missionId: r.mission_id ? String(r.mission_id) : undefined,
					taskId: r.task_id ? String(r.task_id) : undefined,
					approvalId: r.approval_id ? String(r.approval_id) : undefined,
					action: String(r.action),
					decidingAuthority: String(r.deciding_authority) as DecisionAuditRecord['decidingAuthority'],
					requestRecipient: String(r.request_recipient) as DecisionAuditRecord['requestRecipient'],
					actorId: String(r.actor_id),
					outcome: String(r.outcome) as DecisionAuditRecord['outcome'],
					escalationDepth: Number(r.escalation_depth ?? 0),
					parentApprovalId: r.parent_approval_id ? String(r.parent_approval_id) : undefined,
					delegatedScopeSummary: r.delegated_scope_summary ? String(r.delegated_scope_summary) : undefined,
					reason: String(r.reason),
					notifiedHuman: Boolean(r.notified_human),
					createdAt: Number(r.created_at),
				}));
		}
		return (this.jsonState?.decisionAudits ?? [])
			.filter(
				(d) =>
					(!filter.missionId || d.missionId === filter.missionId) &&
					(!filter.recipient || d.requestRecipient === filter.recipient),
			)
			.sort((a, b) => b.createdAt - a.createdAt)
			.slice(0, limit);
	}

	/** Updates an existing notification in-place by dedupKey (for alert refresh without new noisy push). */
	updateNotificationByDedupKey(
		dedupKey: string,
		patch: {
			title?: string;
			message?: string;
			severity?: StoredNotification['severity'];
			payload?: Record<string, unknown>;
			resolvedAt?: number;
			acked?: boolean;
		},
	): StoredNotification | null {
		const now = Date.now();
		if (this.db) {
			const row = this.db
				.prepare('SELECT * FROM notifications WHERE dedup_key = ? ORDER BY created_at DESC LIMIT 1')
				.get(dedupKey);
			if (!row) {
				return null;
			}
			const existingPayload = row.payload_json
				? (JSON.parse(String(row.payload_json)) as Record<string, unknown>)
				: {};
			const nextUpdateCount = Number(existingPayload._updateCount ?? 1) + 1;
			const mergedPayload: Record<string, unknown> = {
				...existingPayload,
				...(patch.payload ?? {}),
				_updatedAt: now,
				_updateCount: nextUpdateCount,
				...(patch.resolvedAt !== undefined ? { _resolvedAt: patch.resolvedAt } : {}),
			};
			const nextTitle = patch.title ?? String(row.title);
			const nextMsg = patch.message ?? String(row.message);
			const nextSev = (patch.severity ?? String(row.severity)) as StoredNotification['severity'];
			const nextAcked = patch.acked !== undefined ? (patch.acked ? 1 : 0) : Number(row.acked);
			this.db
				.prepare(
					'UPDATE notifications SET title = ?, message = ?, severity = ?, acked = ?, payload_json = ? WHERE id = ?',
				)
				.run(nextTitle, nextMsg, nextSev, nextAcked, JSON.stringify(mergedPayload), String(row.id));
			return {
				id: String(row.id),
				kind: String(row.kind),
				severity: nextSev,
				title: nextTitle,
				message: nextMsg,
				dedupKey,
				createdAt: Number(row.created_at),
				updatedAt: now,
				updateCount: nextUpdateCount,
				resolvedAt:
					typeof mergedPayload._resolvedAt === 'number' ? mergedPayload._resolvedAt : undefined,
				acked: Boolean(nextAcked),
				payload: mergedPayload,
			};
		}
		if (this.jsonState) {
			const found = this.jsonState.notifications.find((n) => n.dedupKey === dedupKey);
			if (!found) {
				return null;
			}
			found.title = patch.title ?? found.title;
			found.message = patch.message ?? found.message;
			found.severity = patch.severity ?? found.severity;
			found.updatedAt = now;
			found.updateCount = (found.updateCount ?? 1) + 1;
			if (patch.resolvedAt !== undefined) {
				found.resolvedAt = patch.resolvedAt;
			}
			if (patch.acked !== undefined) {
				found.acked = patch.acked;
			}
			found.payload = {
				...(found.payload ?? {}),
				...(patch.payload ?? {}),
				_updatedAt: now,
				_updateCount: found.updateCount,
				...(patch.resolvedAt !== undefined ? { _resolvedAt: patch.resolvedAt } : {}),
			};
			this.saveJsonFallback();
			return found;
		}
		return null;
	}

	saveMandateJson(id: string, status: string, json: string, updatedAt: number): void {
		if (this.db) {
			this.db
				.prepare(
					`INSERT INTO mandates(id, status, json, updated_at) VALUES(?, ?, ?, ?)
					 ON CONFLICT(id) DO UPDATE SET status=excluded.status, json=excluded.json, updated_at=excluded.updated_at`,
				)
				.run(id, status, json, updatedAt);
			return;
		}
		if (this.jsonState) {
			this.jsonState.mandates = this.jsonState.mandates ?? {};
			this.jsonState.mandates[id] = { status, json, updatedAt };
			this.saveJsonFallback();
		}
	}

	getMandateJson(id: string): string | null {
		if (this.db) {
			const row = this.db.prepare('SELECT json FROM mandates WHERE id = ?').get(id);
			return row ? String(row.json) : null;
		}
		return this.jsonState?.mandates?.[id]?.json ?? null;
	}

	listMandateJsons(status?: string, limit = 200): string[] {
		if (this.db) {
			const rows = status
				? this.db
						.prepare('SELECT json FROM mandates WHERE status = ? ORDER BY updated_at DESC LIMIT ?')
						.all(status, limit)
				: this.db
						.prepare('SELECT json FROM mandates ORDER BY updated_at DESC LIMIT ?')
						.all(limit);
			return rows.map((r) => String(r.json));
		}
		return Object.values(this.jsonState?.mandates ?? {})
			.filter((m) => !status || m.status === status)
			.sort((a, b) => b.updatedAt - a.updatedAt)
			.slice(0, limit)
			.map((m) => m.json);
	}

	saveApiToken(token: StoredApiToken): void {
		if (this.db) {
			this.db
				.prepare(
					`INSERT OR REPLACE INTO api_tokens(
						id, label, token_hash, token_prefix, scopes_json, allowed_actions_json,
						created_by, created_at, expires_at, revoked_at, last_used_at
					) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					token.id,
					token.label,
					token.tokenHash,
					token.tokenPrefix,
					JSON.stringify(token.scopes),
					token.allowedActions ? JSON.stringify(token.allowedActions) : null,
					token.createdBy,
					token.createdAt,
					token.expiresAt,
					token.revokedAt ?? null,
					token.lastUsedAt ?? null,
				);
			return;
		}
		if (this.jsonState) {
			this.jsonState.apiTokens = this.jsonState.apiTokens ?? {};
			this.jsonState.apiTokens[token.id] = token;
			this.saveJsonFallback();
		}
	}

	private mapApiTokenRow(r: Record<string, unknown>): StoredApiToken {
		return {
			id: String(r.id),
			label: String(r.label),
			tokenHash: String(r.token_hash),
			tokenPrefix: String(r.token_prefix),
			scopes: JSON.parse(String(r.scopes_json)) as ApiTokenScope[],
			allowedActions: r.allowed_actions_json
				? (JSON.parse(String(r.allowed_actions_json)) as string[])
				: undefined,
			createdBy: String(r.created_by),
			createdAt: Number(r.created_at),
			expiresAt: r.expires_at !== null && r.expires_at !== undefined ? Number(r.expires_at) : null,
			revokedAt: r.revoked_at !== null && r.revoked_at !== undefined ? Number(r.revoked_at) : undefined,
			lastUsedAt: r.last_used_at !== null && r.last_used_at !== undefined ? Number(r.last_used_at) : undefined,
		};
	}

	findApiTokenByHash(tokenHash: string): StoredApiToken | null {
		if (this.db) {
			const row = this.db.prepare('SELECT * FROM api_tokens WHERE token_hash = ?').get(tokenHash);
			return row ? this.mapApiTokenRow(row) : null;
		}
		const found = Object.values(this.jsonState?.apiTokens ?? {}).find((t) => t.tokenHash === tokenHash);
		return found ?? null;
	}

	listApiTokens(): StoredApiToken[] {
		if (this.db) {
			return this.db
				.prepare('SELECT * FROM api_tokens ORDER BY created_at DESC')
				.all()
				.map((r) => this.mapApiTokenRow(r));
		}
		return Object.values(this.jsonState?.apiTokens ?? {}).sort((a, b) => b.createdAt - a.createdAt);
	}

	revokeApiToken(id: string, now = Date.now()): boolean {
		if (this.db) {
			const row = this.db.prepare('SELECT id FROM api_tokens WHERE id = ?').get(id);
			if (!row) {
				return false;
			}
			this.db.prepare('UPDATE api_tokens SET revoked_at = ? WHERE id = ?').run(now, id);
			return true;
		}
		if (this.jsonState?.apiTokens?.[id]) {
			this.jsonState.apiTokens[id].revokedAt = now;
			this.saveJsonFallback();
			return true;
		}
		return false;
	}

	touchApiToken(id: string, now = Date.now()): void {
		if (this.db) {
			this.db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').run(now, id);
			return;
		}
		if (this.jsonState?.apiTokens?.[id]) {
			this.jsonState.apiTokens[id].lastUsedAt = now;
			this.saveJsonFallback();
		}
	}

	close(): void {
		if (this.db) {
			try {
				this.db.close();
			} catch {
				/* ignore */
			}
			this.db = null;
		}
	}
}
