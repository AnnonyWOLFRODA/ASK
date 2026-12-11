import { randomUUID } from 'crypto';
import type { DelegationScope, SensitiveActionKind } from './policyConfig';
import type { StateStore } from './stateStore';

export type MandateEnvironment = 'local' | 'test' | 'dev' | 'preprod' | 'staging' | 'prod' | '*';

/**
 * Granular actions governable by explicit, persistent, revocable mandates.
 * Distinguishes routine delegatable technical actions (e.g. pushing to a working branch,
 * opening a PR, qualified merge to `dev`, staging deploy, ephemeral DB tests/migrations,
 * task retry/reassignment) from strictly human-only actions (`merge_to_main`, `deploy_prod`,
 * `release_publish`, `credential_access`, `destructive_real_data`, `destructive_fs`).
 */
export type MandateActionKind =
	| SensitiveActionKind
	| 'git_push_work_branch'
	| 'open_pr'
	| 'merge_to_dev'
	| 'deploy_preprod'
	| 'deploy_prod'
	| 'test_ephemeral_db'
	| 'retry_reassign_task'
	| 'destructive_real_data';

/**
 * Constraints that an orchestrator or agent can NEVER acquire via delegation or self-grant.
 * Human authority remains mandatory for these high-impact boundaries.
 */
export const NON_DELEGATABLE_MANDATE_CONSTRAINTS: readonly MandateActionKind[] = [
	'merge_to_main',
	'deploy_prod',
	'release_publish',
	'credential_access',
	'destructive_real_data',
	'destructive_fs',
] as const;

export interface MandatePreconditions {
	requireQualificationPassed?: boolean;
	requireIndependentAudit?: boolean;
	requireCleanWorktree?: boolean;
	maxRiskLevel?: 'low' | 'medium' | 'high';
}

export interface AuthorizationMandate {
	id: string;
	name: string;
	status: 'active' | 'revoked' | 'expired';
	/** Identity pattern (`*`, `orchestrator`, specific agent/engine ID). */
	granteeIdentity: string;
	/** Role pattern (`*`, `orchestrator`, `implementer`, `integrator`, `tester`, etc.). */
	granteeRole: string;
	actions: MandateActionKind[];
	/** Resource/file glob patterns (`['*']` or `['src/**']`). */
	resources: string[];
	/** Repository slug or workspace path (`*` for any repo, or specific repo). */
	repo: string;
	/** Source branch glob (e.g. `ask/*`, `feat/*`, `*`). */
	sourceBranchPattern?: string;
	/** Target branch glob (e.g. `dev`, `staging`, `*`). */
	targetBranchPattern?: string;
	environment: MandateEnvironment;
	preconditions: MandatePreconditions;
	delegationScope?: DelegationScope;
	nonDelegatableConstraints: MandateActionKind[];
	/** Explicit human consent summary displayed when granting the mandate. */
	consentSummary: string;
	grantedBy: string;
	createdAt: number;
	/** Epoch ms, or null for permanent until explicit revocation. */
	expiresAt: number | null;
	revokedAt?: number;
	revokedBy?: string;
	revokeReason?: string;
	usageCount: number;
	lastUsedAt?: number;
}

export interface CreateMandateInput {
	name: string;
	granteeIdentity?: string;
	granteeRole?: string;
	actions: MandateActionKind[];
	resources?: string[];
	repo?: string;
	sourceBranchPattern?: string;
	targetBranchPattern?: string;
	environment?: MandateEnvironment;
	preconditions?: MandatePreconditions;
	delegationScope?: DelegationScope;
	expiresAt?: number | null;
	durationMs?: number | null;
	consentSummary?: string;
}

export interface MandateEvaluationContext {
	actorIdentity: string;
	actorRole: string;
	action: MandateActionKind;
	resources?: string[];
	repo?: string;
	sourceBranch?: string;
	targetBranch?: string;
	environment?: MandateEnvironment;
	qualificationPassed?: boolean;
	independentAuditPassed?: boolean;
	cleanWorktree?: boolean;
	riskLevel?: 'low' | 'medium' | 'high';
	missionId?: string;
	taskId?: string;
}

export interface MandateEvaluationResult {
	authorized: boolean;
	mandate?: AuthorizationMandate;
	reason: string;
	blockedByNonDelegatable?: boolean;
	unmetPreconditions?: string[];
}

export interface MandateActorContext {
	authority: 'human' | 'orchestrator' | 'agent' | 'peer';
	actorId: string;
}

function globMatch(value: string, pattern: string): boolean {
	const normVal = value.trim().replace(/\\/g, '/').toLowerCase();
	const normPat = pattern.trim().replace(/\\/g, '/').toLowerCase();
	if (!normPat || normPat === '*' || normPat === '**') {
		return true;
	}
	const escaped = normPat
		.replace(/[.+^${}()|[\]\\]/g, '\\$&')
		.replace(/\*\*/g, '::DOUBLE_STAR::')
		.replace(/\*/g, '[^/]*')
		.replace(/::DOUBLE_STAR::/g, '.*');
	return new RegExp(`^${escaped}$`, 'i').test(normVal);
}

function repoMatches(actualRepo: string | undefined, pattern: string): boolean {
	const p = pattern.trim();
	if (!p || p === '*') {
		return true;
	}
	if (!actualRepo) {
		return false;
	}
	const normActual = actualRepo.trim().replace(/\\/g, '/').toLowerCase();
	const normPat = p.replace(/\\/g, '/').toLowerCase();
	if (normActual === normPat) {
		return true;
	}
	// Allow matching either full path, repo basename, or owner/repo suffix
	return normActual.endsWith('/' + normPat) || globMatch(normActual, normPat);
}

const RISK_ORDER: Record<'low' | 'medium' | 'high', number> = { low: 0, medium: 1, high: 2 };

/**
 * Maps a generic SensitiveActionKind + branch/environment context to a granular MandateActionKind
 * so working-branch pushes or qualified merges to `dev` can be covered by explicit mandates
 * without weakening protection of `main` or production.
 */
export function resolveGranularAction(
	action: MandateActionKind,
	ctx: { targetBranch?: string; environment?: MandateEnvironment } = {},
): MandateActionKind {
	const target = (ctx.targetBranch || '').trim().toLowerCase();
	const env = (ctx.environment || '').trim().toLowerCase();
	if (action === 'git_push') {
		if (target && target !== 'main' && target !== 'master' && target !== 'production' && target !== 'prod') {
			return 'git_push_work_branch';
		}
		if (env && env !== 'prod') {
			return 'git_push_work_branch';
		}
	}
	if (action === 'schema_migration' && (env === 'test' || env === 'local')) {
		return 'test_ephemeral_db';
	}
	return action;
}

/**
 * Example configurable project mandate preset (explicitly NOT applied universally by default;
 * users opt in via CLI/VS Code/Android or project policy).
 */
export function buildExampleDevAutonomyMandates(repo = '*'): CreateMandateInput[] {
	return [
		{
			name: 'Push on working branches & open PRs',
			granteeIdentity: '*',
			granteeRole: '*',
			actions: ['git_push_work_branch', 'open_pr'],
			resources: ['*'],
			repo,
			sourceBranchPattern: 'ask/*',
			targetBranchPattern: '*',
			environment: 'dev',
			preconditions: { requireQualificationPassed: true },
			expiresAt: null,
			consentSummary: 'Allow agents/orchestrator to push qualified working branches and open PRs (never main/prod).',
		},
		{
			name: 'Orchestrator qualified merge to dev & preprod deploy',
			granteeIdentity: '*',
			granteeRole: 'orchestrator',
			actions: ['merge_to_dev', 'deploy_preprod', 'retry_reassign_task'],
			resources: ['*'],
			repo,
			sourceBranchPattern: '*',
			targetBranchPattern: 'dev',
			environment: 'preprod',
			preconditions: { requireQualificationPassed: true },
			expiresAt: null,
			consentSummary: 'Allow orchestrator to merge qualified PRs into dev, deploy preprod, and retry/reassign tasks.',
		},
		{
			name: 'Ephemeral DB tests & migrations',
			granteeIdentity: '*',
			granteeRole: '*',
			actions: ['test_ephemeral_db'],
			resources: ['*'],
			repo,
			environment: 'test',
			preconditions: {},
			expiresAt: null,
			consentSummary: 'Allow tests and migrations strictly on disposable/ephemeral test databases.',
		},
	];
}

export class MandateManager {
	constructor(private readonly store: StateStore) {}

	/**
	 * Grants a persistent, revocable authorization mandate.
	 * HARD SECURITY INVARIANT: Only a verified human actor can create a mandate.
	 * Non-delegatable constraints (`merge_to_main`, `deploy_prod`, `release_publish`,
	 * `credential_access`, `destructive_real_data`, `destructive_fs`) are strictly rejected
	 * for non-human grantees.
	 */
	grantMandate(input: CreateMandateInput, actor: MandateActorContext): AuthorizationMandate {
		const now = Date.now();
		if (actor.authority !== 'human') {
			this.store.addDecisionAudit({
				id: `aud-${randomUUID().slice(0, 10)}`,
				action: `mandate.grant:${input.actions.join(',')}`,
				decidingAuthority: 'human',
				requestRecipient: 'human',
				actorId: actor.actorId,
				outcome: 'denied_privilege_escalation',
				escalationDepth: 0,
				reason: `Blocked self-elevation: ${actor.authority} '${actor.actorId}' attempted to grant mandate '${input.name}'`,
				notifiedHuman: false,
				createdAt: now,
			});
			throw new Error(
				`Privilege escalation blocked: only a human administrator can grant mandates (attempted by ${actor.authority}:${actor.actorId}).`,
			);
		}

		const forbidden = input.actions.filter((a) => NON_DELEGATABLE_MANDATE_CONSTRAINTS.includes(a));
		if (forbidden.length > 0) {
			throw new Error(
				`Non-delegatable constraint violation: actions [${forbidden.join(', ')}] cannot be delegated via autonomous mandates and always require explicit human approval.`,
			);
		}
		if (input.environment === 'prod') {
			throw new Error(
				`Non-delegatable constraint violation: environment 'prod' cannot be covered by an autonomous mandate.`,
			);
		}
		if (
			input.targetBranchPattern &&
			/^(?:main|master|production|prod)$/i.test(input.targetBranchPattern.trim())
		) {
			throw new Error(
				`Non-delegatable constraint violation: target branch '${input.targetBranchPattern}' cannot be covered by an autonomous mandate.`,
			);
		}

		const expiresAt =
			input.expiresAt !== undefined
				? input.expiresAt
				: typeof input.durationMs === 'number' && input.durationMs > 0
					? now + input.durationMs
					: null;

		const mandate: AuthorizationMandate = {
			id: `mnd-${randomUUID().slice(0, 8)}`,
			name: input.name.trim() || `Mandate (${input.actions.join(', ')})`,
			status: 'active',
			granteeIdentity: (input.granteeIdentity || '*').trim(),
			granteeRole: (input.granteeRole || 'orchestrator').trim(),
			actions: Array.from(new Set(input.actions)),
			resources: input.resources && input.resources.length > 0 ? input.resources : ['*'],
			repo: (input.repo || '*').trim(),
			sourceBranchPattern: input.sourceBranchPattern?.trim() || '*',
			targetBranchPattern: input.targetBranchPattern?.trim() || '*',
			environment: input.environment ?? '*',
			preconditions: input.preconditions ?? {},
			delegationScope: input.delegationScope,
			nonDelegatableConstraints: [...NON_DELEGATABLE_MANDATE_CONSTRAINTS],
			consentSummary:
				input.consentSummary?.trim() ||
				`Human '${actor.actorId}' granted persistent mandate for [${input.actions.join(', ')}] on repo=${input.repo || '*'} env=${input.environment ?? '*'}`,
			grantedBy: actor.actorId,
			createdAt: now,
			expiresAt,
			usageCount: 0,
		};

		this.store.saveMandateJson(mandate.id, mandate.status, JSON.stringify(mandate), now);
		this.store.addDecisionAudit({
			id: `aud-${randomUUID().slice(0, 10)}`,
			action: `mandate.grant:${mandate.id}`,
			decidingAuthority: 'human',
			requestRecipient: 'human',
			actorId: actor.actorId,
			outcome: 'approved',
			escalationDepth: 0,
			delegatedScopeSummary: `repo=${mandate.repo} env=${mandate.environment} actions=[${mandate.actions.join(',')}]`,
			reason: mandate.consentSummary,
			notifiedHuman: false,
			createdAt: now,
		});
		return mandate;
	}

	revokeMandate(id: string, actor: MandateActorContext, reason = 'Revoked by user'): AuthorizationMandate {
		const now = Date.now();
		if (actor.authority !== 'human') {
			throw new Error(
				`Privilege escalation blocked: only a human administrator can revoke mandates (attempted by ${actor.authority}:${actor.actorId}).`,
			);
		}
		const existing = this.getMandate(id);
		if (!existing) {
			throw new Error(`Mandate '${id}' not found`);
		}
		existing.status = 'revoked';
		existing.revokedAt = now;
		existing.revokedBy = actor.actorId;
		existing.revokeReason = reason;
		this.store.saveMandateJson(existing.id, existing.status, JSON.stringify(existing), now);
		this.store.addDecisionAudit({
			id: `aud-${randomUUID().slice(0, 10)}`,
			action: `mandate.revoke:${existing.id}`,
			decidingAuthority: 'human',
			requestRecipient: 'human',
			actorId: actor.actorId,
			outcome: 'rejected',
			escalationDepth: 0,
			reason,
			notifiedHuman: false,
			createdAt: now,
		});
		return existing;
	}

	getMandate(id: string): AuthorizationMandate | null {
		const raw = this.store.getMandateJson(id);
		if (!raw) {
			return null;
		}
		try {
			const m = JSON.parse(raw) as AuthorizationMandate;
			if (m.status === 'active' && m.expiresAt !== null && Date.now() >= m.expiresAt) {
				m.status = 'expired';
				this.store.saveMandateJson(m.id, m.status, JSON.stringify(m), Date.now());
			}
			return m;
		} catch {
			return null;
		}
	}

	listMandates(status?: AuthorizationMandate['status']): AuthorizationMandate[] {
		const now = Date.now();
		const out: AuthorizationMandate[] = [];
		for (const raw of this.store.listMandateJsons(undefined, 200)) {
			try {
				const m = JSON.parse(raw) as AuthorizationMandate;
				if (m.status === 'active' && m.expiresAt !== null && now >= m.expiresAt) {
					m.status = 'expired';
					this.store.saveMandateJson(m.id, m.status, JSON.stringify(m), now);
				}
				if (!status || m.status === status) {
					out.push(m);
				}
			} catch {
				/* ignore malformed */
			}
		}
		return out.sort((a, b) => b.createdAt - a.createdAt);
	}

	/**
	 * Evaluates whether an action is covered by an active, unexpired persistent mandate
	 * AND satisfies all preconditions and non-delegatable constraints.
	 * Records silent internal audit on authorization match (never notifies human).
	 */
	evaluate(ctx: MandateEvaluationContext, recordUsage = true): MandateEvaluationResult {
		const effectiveAction = resolveGranularAction(ctx.action, {
			targetBranch: ctx.targetBranch,
			environment: ctx.environment,
		});

		if (
			NON_DELEGATABLE_MANDATE_CONSTRAINTS.includes(effectiveAction) ||
			ctx.environment === 'prod' ||
			(ctx.targetBranch && /^(?:main|master|production|prod)$/i.test(ctx.targetBranch.trim()))
		) {
			return {
				authorized: false,
				blockedByNonDelegatable: true,
				reason: `Action '${effectiveAction}' (branch='${ctx.targetBranch ?? ''}', env='${ctx.environment ?? ''}') is non-delegatable and strictly requires human approval.`,
			};
		}

		const active = this.listMandates('active');
		const unmetReasons: string[] = [];

		for (const m of active) {
			if (!globMatch(ctx.actorIdentity, m.granteeIdentity)) {
				continue;
			}
			if (!globMatch(ctx.actorRole, m.granteeRole)) {
				continue;
			}
			if (!m.actions.includes(effectiveAction) && !m.actions.includes(ctx.action)) {
				continue;
			}
			if (!repoMatches(ctx.repo, m.repo)) {
				continue;
			}
			if (m.environment !== '*' && ctx.environment && ctx.environment !== '*' && m.environment !== ctx.environment) {
				continue;
			}
			if (m.sourceBranchPattern && m.sourceBranchPattern !== '*' && ctx.sourceBranch) {
				if (!globMatch(ctx.sourceBranch, m.sourceBranchPattern)) {
					continue;
				}
			}
			if (m.targetBranchPattern && m.targetBranchPattern !== '*' && ctx.targetBranch) {
				if (!globMatch(ctx.targetBranch, m.targetBranchPattern)) {
					continue;
				}
			}
			if (ctx.resources && ctx.resources.length > 0 && !m.resources.includes('*')) {
				const allCovered = ctx.resources.every((r) => m.resources.some((pat) => globMatch(r, pat)));
				if (!allCovered) {
					continue;
				}
			}

			// Check preconditions
			const failedPre: string[] = [];
			if (m.preconditions.requireQualificationPassed && ctx.qualificationPassed === false) {
				failedPre.push('qualification criteria must pass');
			}
			if (m.preconditions.requireIndependentAudit && ctx.independentAuditPassed !== true) {
				failedPre.push('independent audit must pass');
			}
			if (m.preconditions.requireCleanWorktree && ctx.cleanWorktree === false) {
				failedPre.push('worktree must be clean');
			}
			if (
				m.preconditions.maxRiskLevel &&
				ctx.riskLevel &&
				RISK_ORDER[ctx.riskLevel] > RISK_ORDER[m.preconditions.maxRiskLevel]
			) {
				failedPre.push(`risk level '${ctx.riskLevel}' exceeds max '${m.preconditions.maxRiskLevel}'`);
			}
			if (failedPre.length > 0) {
				unmetReasons.push(`Mandate '${m.name}' (${m.id}) matched scope but preconditions unmet: ${failedPre.join('; ')}`);
				continue;
			}

			if (recordUsage) {
				const now = Date.now();
				m.usageCount = (m.usageCount ?? 0) + 1;
				m.lastUsedAt = now;
				this.store.saveMandateJson(m.id, m.status, JSON.stringify(m), now);
				this.store.addDecisionAudit({
					id: `aud-${randomUUID().slice(0, 10)}`,
					missionId: ctx.missionId,
					taskId: ctx.taskId,
					action: effectiveAction,
					decidingAuthority: 'policy_engine',
					requestRecipient: 'orchestrator',
					actorId: ctx.actorIdentity,
					outcome: 'approved',
					escalationDepth: 0,
					delegatedScopeSummary: `mandate=${m.id} (${m.name})`,
					reason: `Authorized automatically by persistent mandate '${m.name}' (${m.id}) without human interruption`,
					notifiedHuman: false,
					createdAt: now,
				});
			}

			return {
				authorized: true,
				mandate: m,
				reason: `Authorized by persistent mandate '${m.name}' (${m.id})`,
			};
		}

		return {
			authorized: false,
			unmetPreconditions: unmetReasons.length > 0 ? unmetReasons : undefined,
			reason:
				unmetReasons.length > 0
					? unmetReasons.join(' | ')
					: `No active mandate covers action '${effectiveAction}' for role='${ctx.actorRole}' repo='${ctx.repo ?? '*'}' env='${ctx.environment ?? '*'}'`,
		};
	}
}
