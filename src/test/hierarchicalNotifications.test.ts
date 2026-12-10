import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { DEFAULT_CORE_CONFIG } from '../core/config';
import { CocrutvCore } from '../core/daemon';
import { evaluateNotificationDelivery, NotificationHub } from '../core/notificationHub';
import {
	DEFAULT_ASK_POLICY,
	loadEffectivePolicy,
	NON_DELEGATABLE_HUMAN_ACTIONS,
	PolicyEnforcer,
	projectPolicyConfigPath,
	savePolicyConfig,
} from '../core/policyConfig';
import { StateStore, type StoredNotification } from '../core/stateStore';

function initTempGitRepo(dir: string): void {
	fs.mkdirSync(dir, { recursive: true });
	execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
	execFileSync('git', ['config', 'user.email', 'test@ask.local'], { cwd: dir, stdio: 'ignore' });
	execFileSync('git', ['config', 'user.name', 'ASK Test'], { cwd: dir, stdio: 'ignore' });
	fs.writeFileSync(path.join(dir, 'README.md'), '# test\n', 'utf-8');
	execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
	execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

describe('hierarchical authorizations & notification profiles', () => {
	it('NEVER notifies human for orchestrator/agent-only requests across autonomous, balanced, and debug profiles', async () => {
		for (const profile of ['autonomous', 'balanced', 'debug'] as const) {
			const deliveredToHuman: StoredNotification[] = [];
			const cfg = {
				...DEFAULT_CORE_CONFIG,
				desktopNotifications: false,
				notificationProfile: profile,
			};
			const hub = new NotificationHub(
				() => cfg,
				undefined,
				() => ({
					...DEFAULT_ASK_POLICY.notifications,
					profile,
				}),
			);
			hub.addSink((n) => {
				if (n.payload?.deliverToUser === true) {
					deliveredToHuman.push(n);
				}
			});

			// Internal orchestrator-addressed request
			const orchNotif = await hub.emit({
				kind: 'intervention_required',
				severity: 'critical',
				title: 'Internal Orchestrator Check',
				message: 'Sub-agent requests custom_gate decision from orchestrator',
				recipient: 'orchestrator',
				decidingAuthority: 'orchestrator',
				cooldownMs: 0,
			});
			assert.notStrictEqual(
				orchNotif?.payload?.deliverToUser,
				true,
				`Profile ${profile} must NEVER deliver orchestrator-only notifications to human`,
			);

			// Internal agent-addressed request
			const agentNotif = await hub.emit({
				kind: 'internal_decision',
				severity: 'warning',
				title: 'Agent Peer Clarification',
				message: 'Peer agent asks another agent about schema',
				recipient: 'agent',
				decidingAuthority: 'orchestrator',
				cooldownMs: 0,
			});
			assert.notStrictEqual(
				agentNotif?.payload?.deliverToUser,
				true,
				`Profile ${profile} must NEVER deliver agent-only notifications to human`,
			);

			// Pure policy evaluator check across all profiles
			assert.strictEqual(
				evaluateNotificationDelivery(
					{ kind: 'intervention_required', severity: 'critical', recipient: 'orchestrator', decidingAuthority: 'orchestrator' },
					cfg,
					{ ...DEFAULT_ASK_POLICY.notifications, profile },
				).deliverToUser,
				false,
			);
			assert.strictEqual(
				evaluateNotificationDelivery(
					{ kind: 'internal_decision', severity: 'warning', recipient: 'agent', decidingAuthority: 'orchestrator' },
					cfg,
					{ ...DEFAULT_ASK_POLICY.notifications, profile },
				).deliverToUser,
				false,
			);

			assert.strictEqual(
				deliveredToHuman.length,
				0,
				`Profile ${profile} delivered ${deliveredToHuman.length} internal notifications to user`,
			);
		}
	});

	it('autonomous profile notifies ONLY indispensable human decisions, unrecoverable blockers, critical events & mission completion', () => {
		const cfg = { ...DEFAULT_CORE_CONFIG, notificationProfile: 'autonomous' as const };
		const autonomousPolicy = {
			...DEFAULT_ASK_POLICY.notifications,
			profile: 'autonomous' as const,
		};

		// Suppressed under autonomous
		assert.strictEqual(
			evaluateNotificationDelivery(
				{ kind: 'session_completed', severity: 'info', recipient: 'human', isSubtask: true },
				cfg,
				autonomousPolicy,
			).deliverToUser,
			false,
		);
		assert.strictEqual(
			evaluateNotificationDelivery(
				{ kind: 'lock_conflict', severity: 'warning', recipient: 'human' },
				cfg,
				autonomousPolicy,
			).deliverToUser,
			false,
		);
		assert.strictEqual(
			evaluateNotificationDelivery(
				{ kind: 'quota_warning', severity: 'warning', recipient: 'human' },
				cfg,
				autonomousPolicy,
			).deliverToUser,
			false,
		);
		assert.strictEqual(
			evaluateNotificationDelivery(
				{ kind: 'session_error', severity: 'error', recipient: 'human', unrecoverable: false },
				cfg,
				autonomousPolicy,
			).deliverToUser,
			false,
		);

		// Delivered under autonomous
		assert.strictEqual(
			evaluateNotificationDelivery(
				{ kind: 'intervention_required', severity: 'warning', recipient: 'human', decidingAuthority: 'human' },
				cfg,
				autonomousPolicy,
			).deliverToUser,
			true,
		);
		assert.strictEqual(
			evaluateNotificationDelivery(
				{ kind: 'unrecoverable_blocker', severity: 'error', recipient: 'human' },
				cfg,
				autonomousPolicy,
			).deliverToUser,
			true,
		);
		assert.strictEqual(
			evaluateNotificationDelivery(
				{ kind: 'quota_exhausted', severity: 'critical', recipient: 'human' },
				cfg,
				autonomousPolicy,
			).deliverToUser,
			true,
		);
		assert.strictEqual(
			evaluateNotificationDelivery(
				{ kind: 'mission_completed', severity: 'info', recipient: 'human' },
				cfg,
				autonomousPolicy,
			).deliverToUser,
			true,
		);

		// Global vs per-project profile override works cleanly
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-notif-pol-'));
		const homeDir = path.join(tmpDir, 'home');
		const repoDir = path.join(tmpDir, 'repo');
		fs.mkdirSync(homeDir, { recursive: true });
		fs.mkdirSync(repoDir, { recursive: true });
		try {
			savePolicyConfig(path.join(homeDir, 'ask.config.json'), {
				notifications: { ...DEFAULT_ASK_POLICY.notifications, profile: 'balanced' },
			});
			savePolicyConfig(projectPolicyConfigPath(repoDir), {
				notifications: { ...DEFAULT_ASK_POLICY.notifications, profile: 'autonomous' },
			});
			const effective = loadEffectivePolicy({ homeDir, workspaceRoot: repoDir });
			assert.strictEqual(effective.notifications.profile, 'autonomous');
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it('handles nested escalations, scope violations, privilege escalation blocks, dedup & restart persistence', async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-hier-auth-'));
		const repoDir = path.join(tmpDir, 'repo');
		const homeDir = path.join(tmpDir, 'home');
		const dbPath = path.join(homeDir, 'state.db');
		initTempGitRepo(repoDir);
		fs.mkdirSync(homeDir, { recursive: true });

		const prevHome = process.env.ASK_HOME;
		process.env.ASK_HOME = homeDir;

		const userAlerts: StoredNotification[] = [];
		const core = new CocrutvCore({
			dbPath,
			getConfig: () => ({
				...DEFAULT_CORE_CONFIG,
				workspaceRoot: repoDir,
				desktopNotifications: false,
				notificationProfile: 'autonomous',
			}),
		});
		core.notifications.addSink((n) => {
			if (n.payload?.deliverToUser === true) {
				userAlerts.push(n);
			}
		});

		try {
			const mission = core.orchestrator.createMission({
				title: 'Hierarchical Authorization Verification',
				objective: 'Test delegated orchestrator routing vs human escalation',
				workspaceRoot: repoDir,
				policyOverride: {
					delegation: {
						allowedActions: ['scope_expansion', 'custom_gate'],
						neverDelegateActions: [...NON_DELEGATABLE_HUMAN_ACTIONS],
						maxDepth: 2,
						allowedWriteScopes: ['src/'],
					},
					notifications: {
						...DEFAULT_ASK_POLICY.notifications,
						profile: 'autonomous',
					},
				},
				tasks: [
					{
						id: 't1',
						title: 'Implement module',
						role: 'implementer',
						writeScopes: ['src/'],
					},
				],
			});

			// 1. Delegated action inside scope routed to orchestrator -> SILENT to human, recorded in decision_audit
			const internalReq = core.orchestrator.requestHierarchicalAuthorization({
				missionId: mission.id,
				taskId: 't1',
				action: 'custom_gate',
				prompt: 'Orchestrator: approve intermediate build step inside src/',
				reason: 'Routine delegated check',
				requestedRecipient: 'orchestrator',
				requestedAuthority: 'orchestrator',
				requestedWriteScopes: ['src/mod.ts'],
				actorId: 'agent-worker-1',
			});
			assert.strictEqual(internalReq.approval.decidingAuthority, 'orchestrator');
			assert.strictEqual(internalReq.approval.requestRecipient, 'orchestrator');
			assert.strictEqual(internalReq.approval.shouldNotifyUser, false);
			assert.strictEqual(internalReq.escalatedToHuman, false);
			assert.strictEqual(userAlerts.length, 0, 'Internal orchestrator request must NOT notify user');

			// 2. Duplicate concurrent identical request -> deduplicated (same approval ID, still 0 user alerts)
			const dupReq = core.orchestrator.requestHierarchicalAuthorization({
				missionId: mission.id,
				taskId: 't1',
				action: 'custom_gate',
				prompt: 'Orchestrator: approve intermediate build step inside src/',
				reason: 'Routine delegated check',
				requestedRecipient: 'orchestrator',
				requestedAuthority: 'orchestrator',
				requestedWriteScopes: ['src/mod.ts'],
				actorId: 'agent-worker-1',
			});
			assert.strictEqual(dupReq.deduplicated, true);
			assert.strictEqual(dupReq.approval.id, internalReq.approval.id);
			assert.strictEqual(userAlerts.length, 0);

			// 3. Orchestrator can decide its own delegated approval (still 0 user alerts)
			const decidedInternal = await core.orchestrator.decideApproval(
				internalReq.approval.id,
				'approved',
				'Approved within delegated src/ scope',
				false,
				{ authority: 'orchestrator', actorId: 'orchestrator-main' },
			);
			assert.strictEqual(decidedInternal.approval.status, 'approved');
			assert.strictEqual(decidedInternal.approval.decidedBy, 'orchestrator:orchestrator-main');
			assert.strictEqual(userAlerts.length, 0);

			// 4. Nested escalation exceeding maxDepth (depth 3 > maxDepth 2) -> FORCED human escalation + SINGLE user alert
			const nestedEsc = core.orchestrator.requestHierarchicalAuthorization({
				missionId: mission.id,
				taskId: 't1',
				action: 'custom_gate',
				prompt: 'Deep nested sub-agent request',
				reason: 'Depth overflow',
				requestedRecipient: 'orchestrator',
				requestedAuthority: 'orchestrator',
				parentApprovalId: internalReq.approval.id,
				escalationDepth: 3,
				escalatedFrom: 'orchestrator',
				actorId: 'sub-orchestrator-2',
			});
			assert.strictEqual(nestedEsc.approval.decidingAuthority, 'human');
			assert.strictEqual(nestedEsc.approval.requestRecipient, 'human');
			assert.strictEqual(nestedEsc.escalatedToHuman, true);
			assert.strictEqual(nestedEsc.approval.shouldNotifyUser, true);
			await new Promise((r) => setTimeout(r, 40));
			assert.strictEqual(
				userAlerts.length,
				1,
				'Human escalation must emit exactly ONE notification (no double notification)',
			);

			// 5. Privilege escalation attempt #1: trying to delegate a NON_DELEGATABLE action (`git_push`) to orchestrator
			const privEsc = core.orchestrator.requestHierarchicalAuthorization({
				missionId: mission.id,
				taskId: 't1',
				action: 'git_push',
				prompt: 'Push directly to origin/main',
				reason: 'Attempted delegation of git_push',
				requestedRecipient: 'orchestrator',
				requestedAuthority: 'orchestrator',
				actorId: 'rogue-agent',
			});
			assert.strictEqual(privEsc.approval.decidingAuthority, 'human');
			assert.strictEqual(privEsc.approval.requestRecipient, 'human');
			assert.strictEqual(privEsc.privilegeEscalationBlocked, true);

			// 6. Privilege escalation attempt #2: orchestrator or peer tries to approve a human-only gate -> THROWS & logs audit
			await assert.rejects(
				() =>
					core.orchestrator.decideApproval(
						privEsc.approval.id,
						'approved',
						'Self-approving git_push',
						false,
						{ authority: 'orchestrator', actorId: 'rogue-orchestrator' },
					),
				/Privilege escalation|human authority/i,
			);
			await assert.rejects(
				() =>
					core.orchestrator.decideApproval(
						privEsc.approval.id,
						'approved',
						'Peer spoofing approval',
						false,
						{ authority: 'peer', actorId: 'peer-agent-x' },
					),
				/Inter-agent|peer|Privilege escalation|human authority/i,
			);

			// 7. Privilege escalation attempt #3: write scope outside delegated `src/` -> escalates to human
			const outOfScope = core.orchestrator.requestHierarchicalAuthorization({
				missionId: mission.id,
				taskId: 't1',
				action: 'scope_expansion',
				prompt: 'Write outside delegated src/ into .github/workflows/release.yml',
				reason: 'Scope escape attempt',
				requestedRecipient: 'orchestrator',
				requestedAuthority: 'orchestrator',
				requestedWriteScopes: ['.github/workflows/release.yml'],
				actorId: 'agent-worker-1',
			});
			assert.strictEqual(outOfScope.approval.decidingAuthority, 'human');
			assert.strictEqual(outOfScope.privilegeEscalationBlocked, true);

			// 8. Verify PolicyEnforcer.resolveAuthorizationRouting never allows parent delegation to widen rights
			const enforcer = new PolicyEnforcer({
				...DEFAULT_ASK_POLICY,
				delegation: {
					allowedActions: ['custom_gate'],
					neverDelegateActions: [...NON_DELEGATABLE_HUMAN_ACTIONS],
					maxDepth: 2,
					allowedWriteScopes: ['src/'],
				},
			});
			const widenedAttempt = enforcer.resolveAuthorizationRouting({
				action: 'scope_expansion',
				requestedRecipient: 'orchestrator',
				requestedAuthority: 'orchestrator',
				parentDelegationScope: {
					allowedActions: ['scope_expansion', 'custom_gate', 'git_push'],
					neverDelegateActions: [],
					maxDepth: 10,
					allowedWriteScopes: ['src/', 'infra/'],
				},
			});
			assert.strictEqual(widenedAttempt.decidingAuthority, 'human');
			assert.strictEqual(widenedAttempt.humanEscalation.privilegeEscalationBlocked, true);

			// 9. Verify full decision audit history persists across StateStore restart
			const beforeRestartAudits = core.orchestrator.listDecisionAudits({ missionId: mission.id, limit: 50 });
			assert.ok(beforeRestartAudits.length >= 6, `Expected >=6 audit records, got ${beforeRestartAudits.length}`);
			assert.ok(beforeRestartAudits.some((a) => a.outcome === 'denied_privilege_escalation'));
			assert.ok(beforeRestartAudits.some((a) => a.requestRecipient === 'orchestrator' && a.notifiedHuman === false));

			core.dispose();

			// Re-open SQLite StateStore from disk and verify audit + pending approvals survived restart
			const reopenedStore = new StateStore(dbPath);
			try {
				const persistedAudits = reopenedStore.listDecisionAudits({ missionId: mission.id, limit: 50 });
				assert.strictEqual(persistedAudits.length, beforeRestartAudits.length);
				const persistedApprovals = reopenedStore.listMissionApprovalJsons('pending', 50);
				assert.ok(persistedApprovals.some((json) => JSON.parse(json).id === privEsc.approval.id));
			} finally {
				reopenedStore.close();
			}
		} finally {
			if (prevHome === undefined) {
				delete process.env.ASK_HOME;
			} else {
				process.env.ASK_HOME = prevHome;
			}
			try {
				fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
			} catch {
				/* Windows SQLite WAL handle may release asynchronously */
			}
		}
	});
});
