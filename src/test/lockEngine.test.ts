import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import { SessionLockEngine } from '../core/lockEngine';
import { StateStore } from '../core/stateStore';

describe('lockEngine: anti-collision, fencing tokens & lease TTL', () => {
	it('applies adaptive 300-350ms debounce by default and issues monotonic fencing tokens', async () => {
		const store = new StateStore(':memory:');
		try {
			const engine = new SessionLockEngine({ store, defaultLeaseMs: 10000 });
			const res1 = await engine.acquireLock({
				path: 'src/auth.ts',
				agentId: 'claude-1',
				agentName: 'Claude Code',
				workspace: '/repo',
			});
			assert.strictEqual(res1.granted, true);
			assert.ok(res1.debounceMsApplied >= 300 && res1.debounceMsApplied <= 350);
			assert.strictEqual(res1.fencingToken, 1);

			// Second agent blocked while lease is active
			const conflict = await engine.acquireLock({
				path: 'src/auth.ts',
				agentId: 'codex-2',
				agentName: 'Codex CLI',
				workspace: '/repo',
				immediate: true,
			});
			assert.strictEqual(conflict.granted, false);
			assert.strictEqual(conflict.conflict?.agentId, 'claude-1');

			// Same agent re-acquiring bumps fencing token monotonically
			const res2 = await engine.acquireLock({
				path: 'src/auth.ts',
				agentId: 'claude-1',
				workspace: '/repo',
				immediate: true,
			});
			assert.strictEqual(res2.granted, true);
			assert.strictEqual(res2.fencingToken, 2);

			// Stale fencing token #1 is rejected
			assert.strictEqual(engine.validateFencingToken('src/auth.ts', 1, '/repo'), false);
			assert.strictEqual(engine.validateFencingToken('src/auth.ts', 2, '/repo'), true);

			const staleRelease = engine.releaseLock('src/auth.ts', 'claude-1', 1, '/repo');
			assert.strictEqual(staleRelease.released, false);

			const validRelease = engine.releaseLock('src/auth.ts', 'claude-1', 2, '/repo');
			assert.strictEqual(validRelease.released, true);
		} finally {
			store.close();
		}
	});

	it('expires leases automatically and supports heartbeat renewal & force release', async () => {
		const engine = new SessionLockEngine({ defaultLeaseMs: 2000 });
		const res = await engine.acquireLock({
			path: 'src/db.ts',
			agentId: 'agent-a',
			workspace: '/repo',
			leaseMs: 1500,
			immediate: true,
		});
		assert.strictEqual(res.granted, true);

		// Heartbeat extends lease
		const hb = engine.heartbeat('src/db.ts', 'agent-a', res.fencingToken, 5000, '/repo');
		assert.strictEqual(hb.renewed, true);

		// Simulate future timestamp past TTL
		const activeLater = engine.listActiveLocks('/repo', Date.now() + 20000);
		assert.strictEqual(activeLater.length, 0);

		// Re-acquire and force release all
		await engine.acquireLock({ path: 'a.ts', agentId: 'a', workspace: '/repo', immediate: true });
		await engine.acquireLock({ path: 'b.ts', agentId: 'b', workspace: '/repo', immediate: true });
		assert.strictEqual(engine.releaseAllLocks('/repo'), 2);
		assert.strictEqual(engine.listActiveLocks().length, 0);
	});

	it('enforces directory/file hierarchy locks, checkWriteAccess, stale tokens, and releaseAgentLocks', async () => {
		const store = new StateStore(':memory:');
		try {
			const engine = new SessionLockEngine({ store, defaultLeaseMs: 10000 });
			const dirAcq = await engine.acquireLock({
				path: 'src/core',
				agentId: 'claude-1',
				agentName: 'Claude',
				workspace: '/repo',
				immediate: true,
			});
			assert.strictEqual(dirAcq.granted, true);

			// Child file under locked directory is blocked for another agent
			const childCheck = engine.checkWriteAccess('src/core/daemon.ts', 'codex-2', undefined, '/repo');
			assert.strictEqual(childCheck.allowed, false);
			assert.strictEqual(childCheck.conflict?.agentId, 'claude-1');

			const childAcq = await engine.acquireLock({
				path: 'src/core/daemon.ts',
				agentId: 'codex-2',
				workspace: '/repo',
				immediate: true,
			});
			assert.strictEqual(childAcq.granted, false);

			// Re-acquiring as same owner bumps fencing token and invalidates older token
			const dirAcq2 = await engine.acquireLock({
				path: 'src/core',
				agentId: 'claude-1',
				workspace: '/repo',
				immediate: true,
			});
			assert.strictEqual(dirAcq2.granted, true);
			const staleOwn = engine.checkWriteAccess('src/core/daemon.ts', 'claude-1', dirAcq.fencingToken, '/repo');
			assert.strictEqual(staleOwn.allowed, false);
			const validOwn = engine.checkWriteAccess('src/core/daemon.ts', 'claude-1', dirAcq2.fencingToken, '/repo');
			assert.strictEqual(validOwn.allowed, true);

			// Separate file lock owned by codex-2 survives releaseAgentLocks('claude-1')
			await engine.acquireLock({ path: 'README.md', agentId: 'codex-2', workspace: '/repo', immediate: true });
			assert.strictEqual(engine.releaseAgentLocks('claude-1'), 1);
			assert.strictEqual(engine.listActiveLocks('/repo').length, 1);
			assert.strictEqual(engine.checkWriteAccess('src/core/daemon.ts', 'codex-2', undefined, '/repo').allowed, true);
		} finally {
			store.close();
		}
	});
});
