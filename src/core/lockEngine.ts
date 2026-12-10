import * as path from 'path';
import { randomUUID } from 'crypto';
import type { StateStore, StoredLock } from './stateStore';

export type ResourceLock = StoredLock;

export interface AcquireLockRequest {
	path: string;
	agentId: string;
	agentName?: string;
	workspace?: string;
	reason?: string;
	leaseMs?: number;
	/** Skip the 300-350ms adaptive debounce when explicitly requested (e.g. fast tests). */
	immediate?: boolean;
}

export interface AcquireLockResult {
	granted: boolean;
	lock?: ResourceLock;
	conflict?: ResourceLock;
	fencingToken?: number;
	debounceMsApplied: number;
	message: string;
}

export interface ReleaseLockResult {
	released: boolean;
	reason: string;
}

export type LockEvent =
	| { type: 'acquired'; lock: ResourceLock }
	| { type: 'renewed'; lock: ResourceLock }
	| { type: 'released'; path: string; agentId: string }
	| { type: 'conflict'; path: string; requesterAgentId: string; holder: ResourceLock }
	| { type: 'expired'; lock: ResourceLock };

export interface LockEngineOptions {
	store?: StateStore;
	defaultLeaseMs?: number;
	debounceMinMs?: number;
	debounceMaxMs?: number;
	onEvent?: (event: LockEvent) => void;
}

/**
 * Normalizes file/directory lock paths safely across Windows, Git Bash, and WSL.
 * - Translates WSL Windows-drive mounts (`/mnt/<drive>/...`) and Git Bash paths (`/<drive>/...`)
 *   to canonical `<drive>:\...` ONLY when targeting Windows drive-backed paths.
 * - Preserves Linux-native WSL paths (e.g. `/home/user/repo`) as distinct `posix:/home/user/repo`
 *   keys on Windows so Windows and WSL native filesystems are NEVER conflated.
 */
export function normalizeLockPath(rawPath: string, workspace?: string, platform = process.platform): string {
	let trimmed = rawPath.trim();
	if (!trimmed) {
		return '';
	}
	if (platform === 'win32') {
		const wslDrive = trimmed.match(/^\/mnt\/([a-zA-Z])(?:\/(.*))?$/);
		if (wslDrive) {
			trimmed = `${wslDrive[1].toUpperCase()}:\\${(wslDrive[2] || '').replace(/\//g, '\\')}`;
		} else {
			const msysDrive = trimmed.match(/^\/([a-zA-Z])\/(.*)$/);
			if (msysDrive) {
				trimmed = `${msysDrive[1].toUpperCase()}:\\${msysDrive[2].replace(/\//g, '\\')}`;
			} else if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
				// Distinct Linux/WSL-native path: never resolve onto C:\
				const posixNorm = path.posix.normalize(trimmed);
				return `posix:${posixNorm}`;
			}
		}
		if (workspace && !path.win32.isAbsolute(trimmed)) {
			const normWs = normalizeLockPath(workspace, undefined, platform);
			if (normWs.startsWith('posix:')) {
				return `posix:${path.posix.resolve(normWs.slice(6), trimmed.replace(/\\/g, '/'))}`;
			}
			return path.win32.resolve(normWs, trimmed).toLowerCase();
		}
		return path.win32.resolve(trimmed).toLowerCase();
	}

	// POSIX / Linux / WSL / macOS: keep Windows drive paths distinct instead of resolving onto cwd
	if (/^[a-zA-Z]:[\\/]/.test(trimmed)) {
		const drive = trimmed[0].toLowerCase();
		const rest = trimmed.slice(2).replace(/\\/g, '/');
		return `win32:${drive}:${path.posix.normalize(rest).toLowerCase()}`;
	}
	return workspace && !path.posix.isAbsolute(trimmed)
		? path.posix.resolve(workspace, trimmed)
		: path.posix.resolve(trimmed);
}

function lockPathSep(normPath: string): string {
	if (normPath.startsWith('posix:') || normPath.startsWith('win32:')) {
		return '/';
	}
	return path.sep;
}

export interface WriteAccessCheck {
	allowed: boolean;
	lock?: ResourceLock;
	conflict?: ResourceLock;
	reason: string;
}

/**
 * Anti-collision session lock engine with adaptive 300-350ms debounce,
 * expiring leases (TTL + heartbeat), and strictly monotonic fencing tokens.
 */
export class SessionLockEngine {
	private readonly defaultLeaseMs: number;
	private readonly debounceMinMs: number;
	private readonly debounceMaxMs: number;
	private readonly store?: StateStore;
	private readonly onEvent?: (event: LockEvent) => void;
	private memLocks = new Map<string, ResourceLock>();
	private memFencingSeq = 0;

	constructor(options: LockEngineOptions = {}) {
		this.store = options.store;
		this.defaultLeaseMs = options.defaultLeaseMs ?? 15000;
		this.debounceMinMs = options.debounceMinMs ?? 300;
		this.debounceMaxMs = options.debounceMaxMs ?? 350;
		this.onEvent = options.onEvent;
	}

	private nextFencingToken(): number {
		if (this.store) {
			return this.store.nextFencingToken();
		}
		this.memFencingSeq += 1;
		return this.memFencingSeq;
	}

	private readAllRaw(): ResourceLock[] {
		if (this.store) {
			return this.store.getAllLocks();
		}
		return Array.from(this.memLocks.values());
	}

	private saveLock(lock: ResourceLock): void {
		if (this.store) {
			this.store.upsertLock(lock);
		} else {
			this.memLocks.set(lock.path, lock);
		}
	}

	private removeLock(lockPath: string): void {
		if (this.store) {
			this.store.deleteLock(lockPath);
		} else {
			this.memLocks.delete(lockPath);
		}
	}

	pruneExpired(now = Date.now()): ResourceLock[] {
		const expired: ResourceLock[] = [];
		for (const lock of this.readAllRaw()) {
			if (lock.expiresAt <= now) {
				this.removeLock(lock.path);
				expired.push(lock);
				this.onEvent?.({ type: 'expired', lock });
			}
		}
		return expired;
	}

	listActiveLocks(workspace?: string, now = Date.now()): ResourceLock[] {
		this.pruneExpired(now);
		const all = this.readAllRaw();
		if (!workspace) {
			return all;
		}
		const normWs = normalizeLockPath(workspace);
		return all.filter((l) => normalizeLockPath(l.workspace) === normWs);
	}

	getLock(rawPath: string, workspace?: string, now = Date.now()): ResourceLock | null {
		this.pruneExpired(now);
		const key = normalizeLockPath(rawPath, workspace);
		return this.readAllRaw().find((l) => l.path === key) ?? null;
	}

	async acquireLock(req: AcquireLockRequest): Promise<AcquireLockResult> {
		const normPath = normalizeLockPath(req.path, req.workspace);
		if (!normPath) {
			return {
				granted: false,
				debounceMsApplied: 0,
				message: 'Lock path cannot be empty',
			};
		}

		// Adaptive 300-350ms jitter debounce to avoid millisecond race conditions across agents.
		let debounceMs = 0;
		if (!req.immediate && this.debounceMaxMs > 0) {
			const span = Math.max(0, this.debounceMaxMs - this.debounceMinMs);
			debounceMs = this.debounceMinMs + Math.floor(Math.random() * (span + 1));
			await new Promise((resolve) => setTimeout(resolve, debounceMs));
		}

		const now = Date.now();
		const leaseMs = Math.max(1000, req.leaseMs ?? this.defaultLeaseMs);
		const sep = lockPathSep(normPath);

		if (this.store) {
			const atomicRes = this.store.tryAcquireLockAtomic({
				normPath,
				sep,
				lockId: randomUUID(),
				agentId: req.agentId,
				agentName: req.agentName || req.agentId,
				workspace: req.workspace || path.dirname(normPath),
				reason: req.reason || 'Editing resource',
				now,
				leaseMs,
			});
			for (const ex of atomicRes.expired) {
				this.onEvent?.({ type: 'expired', lock: ex });
			}
			if (!atomicRes.granted) {
				const blocker = atomicRes.conflict;
				this.onEvent?.({
					type: 'conflict',
					path: normPath,
					requesterAgentId: req.agentId,
					holder: blocker,
				});
				return {
					granted: false,
					conflict: blocker,
					debounceMsApplied: debounceMs,
					message: `Locked by ${blocker.agentName} (${blocker.agentId}) until ${new Date(blocker.expiresAt).toISOString()} [fence #${blocker.fencingToken}]`,
				};
			}
			this.onEvent?.({ type: 'acquired', lock: atomicRes.lock });
			return {
				granted: true,
				lock: atomicRes.lock,
				fencingToken: atomicRes.lock.fencingToken,
				debounceMsApplied: debounceMs,
				message: `Lock granted for ${normPath} [fence #${atomicRes.lock.fencingToken}]`,
			};
		}

		this.pruneExpired(now);

		const allLocks = this.readAllRaw();
		const existing = allLocks.find((l) => l.path === normPath);
		const hierarchyConflict = !existing
			? allLocks.find(
					(l) =>
						l.agentId !== req.agentId &&
						(normPath.startsWith(l.path + sep) || l.path.startsWith(normPath + sep)),
				)
			: undefined;
		const blocker = existing && existing.agentId !== req.agentId ? existing : hierarchyConflict;

		if (blocker) {
			this.onEvent?.({
				type: 'conflict',
				path: normPath,
				requesterAgentId: req.agentId,
				holder: blocker,
			});
			return {
				granted: false,
				conflict: blocker,
				debounceMsApplied: debounceMs,
				message: `Locked by ${blocker.agentName} (${blocker.agentId}) until ${new Date(blocker.expiresAt).toISOString()} [fence #${blocker.fencingToken}]`,
			};
		}

		const fencingToken = this.nextFencingToken();
		const lock: ResourceLock = {
			path: normPath,
			lockId: existing?.lockId ?? randomUUID(),
			agentId: req.agentId,
			agentName: req.agentName || req.agentId,
			workspace: req.workspace || path.dirname(normPath),
			reason: req.reason || 'Editing resource',
			fencingToken,
			acquiredAt: existing?.acquiredAt ?? now,
			heartbeatAt: now,
			expiresAt: now + leaseMs,
		};

		this.saveLock(lock);
		this.onEvent?.({ type: 'acquired', lock });

		return {
			granted: true,
			lock,
			fencingToken,
			debounceMsApplied: debounceMs,
			message: `Lock granted for ${normPath} [fence #${fencingToken}]`,
		};
	}

	heartbeat(
		rawPath: string,
		agentId: string,
		fencingToken?: number,
		leaseMs?: number,
		workspace?: string,
	): { renewed: boolean; lock?: ResourceLock; message: string } {
		const now = Date.now();
		this.pruneExpired(now);
		const normPath = normalizeLockPath(rawPath, workspace);
		const existing = this.readAllRaw().find((l) => l.path === normPath);
		if (!existing) {
			return { renewed: false, message: `No active lock on ${normPath}` };
		}
		if (existing.agentId !== agentId) {
			return {
				renewed: false,
				message: `Lock on ${normPath} is held by ${existing.agentId}, not ${agentId}`,
			};
		}
		if (fencingToken !== undefined && fencingToken < existing.fencingToken) {
			return {
				renewed: false,
				message: `Stale fencing token #${fencingToken} (current #${existing.fencingToken})`,
			};
		}
		const ttl = Math.max(1000, leaseMs ?? this.defaultLeaseMs);
		const updated: ResourceLock = {
			...existing,
			heartbeatAt: now,
			expiresAt: now + ttl,
		};
		this.saveLock(updated);
		this.onEvent?.({ type: 'renewed', lock: updated });
		return { renewed: true, lock: updated, message: `Lease extended until ${new Date(updated.expiresAt).toISOString()}` };
	}

	validateFencingToken(rawPath: string, fencingToken: number, workspace?: string): boolean {
		const now = Date.now();
		this.pruneExpired(now);
		const normPath = normalizeLockPath(rawPath, workspace);
		const existing = this.readAllRaw().find((l) => l.path === normPath);
		if (!existing) {
			return false;
		}
		return fencingToken >= existing.fencingToken;
	}

	checkWriteAccess(
		rawPath: string,
		agentId: string,
		fencingToken?: number,
		workspace?: string,
	): WriteAccessCheck {
		const now = Date.now();
		this.pruneExpired(now);
		const normPath = normalizeLockPath(rawPath, workspace);
		if (!normPath) {
			return { allowed: false, reason: 'Lock path cannot be empty' };
		}

		const all = this.readAllRaw();
		const sep = lockPathSep(normPath);
		const exact = all.find((l) => l.path === normPath);
		const parentConflict = all.find(
			(l) => l.agentId !== agentId && normPath.startsWith(l.path + sep),
		);
		const childConflict = all.find(
			(l) => l.agentId !== agentId && l.path.startsWith(normPath + sep),
		);
		const holderConflict =
			(exact && exact.agentId !== agentId ? exact : undefined) ?? parentConflict ?? childConflict;

		if (holderConflict) {
			this.onEvent?.({
				type: 'conflict',
				path: normPath,
				requesterAgentId: agentId,
				holder: holderConflict,
			});
			return {
				allowed: false,
				conflict: holderConflict,
				reason: `Locked by ${holderConflict.agentName} (${holderConflict.agentId}) on ${holderConflict.path} [fence #${holderConflict.fencingToken}]`,
			};
		}

		const ownLock =
			exact ?? all.find((l) => l.agentId === agentId && normPath.startsWith(l.path + sep));
		if (ownLock && fencingToken !== undefined && fencingToken < ownLock.fencingToken) {
			return {
				allowed: false,
				conflict: ownLock,
				reason: `Stale fencing token #${fencingToken} (current #${ownLock.fencingToken})`,
			};
		}

		if (ownLock) {
			return {
				allowed: true,
				lock: ownLock,
				reason: `Lock verified [fence #${ownLock.fencingToken}]`,
			};
		}
		return {
			allowed: true,
			reason: 'Unlocked',
		};
	}

	releaseAgentLocks(agentId: string): number {
		this.pruneExpired();
		const owned = this.readAllRaw().filter((l) => l.agentId === agentId);
		for (const l of owned) {
			this.removeLock(l.path);
			this.onEvent?.({ type: 'released', path: l.path, agentId });
		}
		return owned.length;
	}

	releaseLock(
		rawPath: string,
		agentId: string,
		fencingToken?: number,
		workspace?: string,
	): ReleaseLockResult {
		const normPath = normalizeLockPath(rawPath, workspace);
		const existing = this.readAllRaw().find((l) => l.path === normPath);
		if (!existing) {
			return { released: false, reason: `No lock found for ${normPath}` };
		}
		if (existing.agentId !== agentId) {
			return {
				released: false,
				reason: `Cannot release lock owned by ${existing.agentId} (requested by ${agentId})`,
			};
		}
		if (fencingToken !== undefined && fencingToken < existing.fencingToken) {
			return {
				released: false,
				reason: `Rejected stale fencing token #${fencingToken} (current #${existing.fencingToken})`,
			};
		}
		this.removeLock(normPath);
		this.onEvent?.({ type: 'released', path: normPath, agentId });
		return { released: true, reason: `Released lock on ${normPath}` };
	}

	forceReleaseLock(rawPath: string, workspace?: string): ReleaseLockResult {
		const normPath = normalizeLockPath(rawPath, workspace);
		const existing = this.readAllRaw().find((l) => l.path === normPath);
		if (!existing) {
			return { released: false, reason: `No lock found for ${normPath}` };
		}
		this.removeLock(normPath);
		this.onEvent?.({ type: 'released', path: normPath, agentId: existing.agentId });
		return { released: true, reason: `Force-released lock on ${normPath} (was held by ${existing.agentName})` };
	}

	releaseAllLocks(workspace?: string): number {
		const locks = this.listActiveLocks(workspace);
		if (this.store) {
			if (workspace) {
				for (const l of locks) {
					this.removeLock(l.path);
					this.onEvent?.({ type: 'released', path: l.path, agentId: l.agentId });
				}
				return locks.length;
			}
			const count = this.store.clearLocks();
			for (const l of locks) {
				this.onEvent?.({ type: 'released', path: l.path, agentId: l.agentId });
			}
			return count;
		}
		for (const l of locks) {
			this.memLocks.delete(l.path);
			this.onEvent?.({ type: 'released', path: l.path, agentId: l.agentId });
		}
		return locks.length;
	}
}
