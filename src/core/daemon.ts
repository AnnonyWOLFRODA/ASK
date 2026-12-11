import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { EventEmitter } from 'events';
import { randomBytes, timingSafeEqual } from 'crypto';
import { KanbanSyncHub } from '../kanban/hub';
import type { KanbanStatus } from '../kanban/types';
import { McpServer, type JsonRpcRequest } from '../mcp/server';
import { getDefaultMappings, MODEL_PRICING } from '../providers/routatic';
import { selectWindow, type ProviderId } from '../providers/types';
import { buildCombined, ProviderRegistry, type CombinedState } from '../registry';
import { AgentCoordinator } from './agentCoordinator';
import {
	cocrutvHomeDir,
	isLoopbackHostAddress,
	isWildcardHostAddress,
	loadCoreConfig,
	resolveDaemonBindHosts,
	type CoreConfig,
} from './config';
import { checkLatestGitHubRelease, loadKitCatalog, syncKitProfile } from './kitManager';
import { LocalLlmBridge } from './localLlmBridge';
import { SessionLockEngine } from './lockEngine';
import { buildExampleDevAutonomyMandates, type CreateMandateInput } from './mandateManager';
import { NotificationHub } from './notificationHub';
import {
	MissionOrchestrator,
	type CreateMissionInput,
	type MissionDagRevisionInput,
} from './orchestrator';
import { PeerMessageBus } from './peerBus';
import {
	ADAPTER_SECURITY_PROFILES,
	globalPolicyConfigPath,
	loadEffectivePolicy,
	projectPolicyConfigPath,
	savePolicyConfig,
	validatePolicyConfig,
	type ModelAssignment,
	type PartialAskPolicyConfig,
	type SensitiveActionKind,
} from './policyConfig';
import { QuotaPredictor } from './predictor';
import { discoverAvailableModels, ProjectGraphStore } from './projectGraph';
import { StateStore, type ApiTokenScope, type QuotaAlertLatch } from './stateStore';
import { ApiTokenManager, tokenHasScope, type StoredApiToken } from './tokenManager';

export interface CocrutvCoreOptions {
	version?: string;
	dbPath?: string;
	getConfig?: () => CoreConfig;
	getModelMappings?: () => CombinedState['modelMappings'];
	copilotTokenResolver?: () => Promise<string | null> | string | null;
}

export class CocrutvCore extends EventEmitter {
	readonly version: string;
	readonly store: StateStore;
	readonly predictor: QuotaPredictor;
	readonly registry: ProviderRegistry;
	readonly locks: SessionLockEngine;
	readonly agents: AgentCoordinator;
	readonly graph: ProjectGraphStore;
	readonly llmBridge: LocalLlmBridge;
	readonly notifications: NotificationHub;
	readonly kanban: KanbanSyncHub;
	readonly peers: PeerMessageBus;
	readonly orchestrator: MissionOrchestrator;
	readonly tokens: ApiTokenManager;
	readonly mcp: McpServer;
	readonly getConfig: () => CoreConfig;
	private readonly getModelMappings: () => CombinedState['modelMappings'];

	constructor(options: CocrutvCoreOptions = {}) {
		super();
		this.version = options.version ?? '5.1.1';
		this.getConfig = options.getConfig ?? (() => loadCoreConfig());
		this.getModelMappings = options.getModelMappings ?? (() => getDefaultMappings());

		this.store = new StateStore(options.dbPath);
		this.tokens = new ApiTokenManager(this.store);
		this.predictor = new QuotaPredictor(this.store);
		this.registry = new ProviderRegistry(this.version, {
			getConfig: this.getConfig,
			copilotTokenResolver: options.copilotTokenResolver,
			predictor: this.predictor,
			store: this.store,
		});
		this.notifications = new NotificationHub(
			this.getConfig,
			this.store,
			() => {
				try {
					const ws = this.getConfig().workspaceRoot;
					return loadEffectivePolicy({ workspaceRoot: ws || undefined }).notifications;
				} catch {
					return undefined;
				}
			},
		);

		this.locks = new SessionLockEngine({
			store: this.store,
			defaultLeaseMs: this.getConfig().lockLeaseMs,
			debounceMinMs: this.getConfig().lockDebounceMinMs,
			debounceMaxMs: this.getConfig().lockDebounceMaxMs,
			onEvent: (ev) => {
				this.emit('sse', { event: 'lock_event', data: ev });
				if (ev.type === 'conflict') {
					void this.notifications.emit({
						kind: 'lock_conflict',
						severity: 'warning',
						title: 'Lock Collision Prevented',
						message: `${ev.requesterAgentId} blocked on ${ev.path} (held by ${ev.holder.agentName})`,
						dedupKey: `lock-conflict:${ev.path}:${ev.requesterAgentId}`,
						cooldownMs: 30000,
						payload: { path: ev.path, holder: ev.holder.agentId },
					});
				}
			},
		});

		this.agents = new AgentCoordinator({
			store: this.store,
			lockEngine: this.locks,
			onEvent: (ev) => {
				this.emit('sse', { event: 'agent_event', data: ev });
				const isOrchestratedSubtask = ev.type !== 'concurrent_file_activity' && ev.agent.id.startsWith('ask:');
				if (ev.type === 'approval_requested') {
					// Avoid duplicate user notifications for orchestrator-managed tasks (handled authoritatively by MissionOrchestrator)
					// and strictly suppress user notifications when the recipient is orchestrator/agent rather than human.
					const recipient = ev.agent.pendingApproval?.requestRecipient ?? 'human';
					const authority = ev.agent.pendingApproval?.decidingAuthority ?? 'human';
					if (isOrchestratedSubtask || recipient !== 'human') {
						return;
					}
					void this.notifications.emit({
						kind: 'intervention_required',
						severity: 'critical',
						recipient,
						decidingAuthority: authority,
						escalationDepth: ev.agent.pendingApproval?.escalationDepth ?? 0,
						title: `Approval Required: ${ev.agent.name}`,
						message: ev.agent.pendingApproval?.prompt || 'Agent is waiting for user approval',
						dedupKey: `approval:${ev.agent.id}:${ev.agent.pendingApproval?.id ?? ''}`,
						cooldownMs: 5000,
						payload: { agentId: ev.agent.id },
					});
				} else if (ev.type === 'agent_completed' && ev.agent.stateConfidence === 'confirmed') {
					void this.notifications.emit({
						kind: 'session_completed',
						severity: 'info',
						recipient: 'human',
						isSubtask: isOrchestratedSubtask,
						title: `Agent Completed: ${ev.agent.name}`,
						message: ev.agent.currentTask || 'Session finished',
						dedupKey: `completed:${ev.agent.id}:${ev.agent.updatedAt}`,
						cooldownMs: 10000,
						payload: { agentId: ev.agent.id },
					});
				} else if (ev.type === 'agent_error') {
					void this.notifications.emit({
						kind: 'session_error',
						severity: 'error',
						recipient: 'human',
						isSubtask: isOrchestratedSubtask,
						unrecoverable: !isOrchestratedSubtask && ev.agent.status === 'blocked',
						title: `Agent Attention: ${ev.agent.name}`,
						message: ev.agent.lastError || `Status changed to ${ev.agent.status}`,
						dedupKey: `error:${ev.agent.id}:${ev.agent.status}`,
						cooldownMs: 60000,
						payload: { agentId: ev.agent.id },
					});
				} else if (
					ev.type === 'concurrent_file_activity' &&
					ev.activity.activeAgents > 1 &&
					!ev.activity.holdingLockAgent
				) {
					void this.notifications.emit({
						kind: 'unprotected_file_edit',
						severity: 'info',
						recipient: 'human',
						title: 'Unprotected File Activity Observed',
						message: `File modified (${path.basename(ev.activity.filePath)}) while ${ev.activity.activeAgents} agent sessions exist in workspace.`,
						dedupKey: `concurrent:${ev.activity.workspace}`,
						cooldownMs: 60000,
						payload: {
							path: ev.activity.filePath,
							workspace: ev.activity.workspace,
							activeAgents: ev.activity.activeAgents,
						},
					});
				}
			},
		});

		this.graph = new ProjectGraphStore(this.store);
		this.llmBridge = new LocalLlmBridge(
			() => this.getConfig().ollamaUrl,
			() => this.getConfig().ollamaModel,
		);
		this.kanban = new KanbanSyncHub(this.getConfig, this.graph);
		this.peers = new PeerMessageBus(this.store, (ev) => {
			this.emit('sse', { event: ev.type, data: ev.data });
		});
		this.orchestrator = new MissionOrchestrator({
			store: this.store,
			lockEngine: this.locks,
			agents: this.agents,
			graph: this.graph,
			llmBridge: this.llmBridge,
			peers: this.peers,
			getProviderQuotaPercent: () => {
				const out: Record<string, number | null> = {};
				for (const p of this.getCombinedState().providers) {
					if (!p.active || !p.snapshot) {
						continue;
					}
					const measurable = p.snapshot.windows.filter((w) => w.confidence !== 'unknown');
					const w = selectWindow(measurable, 'max');
					const mappedProvider =
						p.id === 'claude'
							? 'anthropic'
							: p.id === 'codex'
								? 'openai'
								: p.id === 'antigravity'
									? 'google'
									: p.id === 'routatic'
										? 'opencode'
										: p.id;
					out[mappedProvider] = w ? w.percent : null;
				}
				return out;
			},
			onEvent: (ev) => {
				this.emit('sse', { event: ev.type, data: ev });
				if (ev.type === 'approval_requested') {
					const recipient = ev.approval.requestRecipient ?? 'human';
					const authority = ev.approval.decidingAuthority ?? 'human';
					// HARD RULE: Requests destined exclusively for orchestrators or agents NEVER page the human user.
					if (recipient !== 'human' || ev.approval.shouldNotifyUser === false) {
						return;
					}
					void this.notifications.emit({
						kind: 'intervention_required',
						severity: 'critical',
						recipient,
						decidingAuthority: authority,
						escalationDepth: ev.approval.humanEscalation?.escalationDepth ?? 0,
						title: ev.approval.title,
						message: ev.approval.prompt,
						dedupKey: `mission-approval:${ev.approval.id}`,
						cooldownMs: 5000,
						payload: {
							approvalId: ev.approval.id,
							missionId: ev.approval.missionId,
							taskId: ev.approval.taskId,
							decidingAuthority: authority,
							requestRecipient: recipient,
						},
					});
				} else if (ev.type === 'mission_completed') {
					const isFailed = ev.mission.status === 'failed';
					void this.notifications.emit({
						kind: isFailed ? 'unrecoverable_blocker' : 'mission_completed',
						severity: isFailed ? 'error' : 'info',
						recipient: 'human',
						unrecoverable: isFailed,
						title: isFailed
							? `Mission Blocked: ${ev.mission.title}`
							: `Mission Completed: ${ev.mission.title}`,
						message: `Stage: ${ev.mission.stage} (${ev.mission.tasks.length} task(s))`,
						dedupKey: `mission-done:${ev.mission.id}`,
						cooldownMs: 10000,
						payload: { missionId: ev.mission.id, status: ev.mission.status },
					});
				}
			},
		});
		this.mcp = new McpServer(this);

		// Hydrate cached provider snapshots for standalone CLI/MCP processes when registry is cold
		this.hydrateCachedSnapshotsFromStore();

		this.notifications.addSink((n) => {
			this.emit('sse', { event: 'notification', data: n });
		});
	}

	private hydrateCachedSnapshotsFromStore(): void {
		const raw = this.store.getMeta('latest_provider_snapshots');
		if (!raw) {
			return;
		}
		try {
			const parsed = JSON.parse(raw) as Record<
				string,
				{ snapshot: import('../providers/types').ProviderSnapshot | null; error: string | null }
			>;
			for (const [id, entry] of Object.entries(parsed)) {
				if (entry.snapshot) {
					entry.snapshot.fetchedAt = new Date(entry.snapshot.fetchedAt);
					for (const w of entry.snapshot.windows ?? []) {
						w.resetsAt = w.resetsAt ? new Date(w.resetsAt) : null;
						if (w.estimatedExhaustionAt) {
							w.estimatedExhaustionAt = new Date(w.estimatedExhaustionAt);
						}
					}
				}
				this.registry.restoreSnapshot(id as ProviderId, entry.snapshot, entry.error);
			}
		} catch {
			/* ignore stale cache */
		}
	}

	getCombinedState(): CombinedState {
		return buildCombined(this.registry, this.getModelMappings(), this.getConfig());
	}

	async refresh(options: { scanAgents?: boolean; syncKanban?: boolean } = {}): Promise<boolean> {
		const anyError = await this.registry.refresh();
		try {
			this.store.setMeta(
				'latest_provider_snapshots',
				JSON.stringify(this.registry.snapshotsForCache()),
			);
		} catch {
			/* ignore cache write failures */
		}
		await this.evaluateQuotaAlerts();

		if (options.scanAgents !== false) {
			await this.agents.discoverLocalAgents(this.getConfig().workspaceRoot).catch(() => {});
		}
		if (options.syncKanban !== false) {
			await this.kanban.syncAll().catch(() => {});
		}

		const full = this.getFullStatus();
		this.emit('sse', { event: 'status_updated', data: full });
		return anyError;
	}

	private async handleQuotaThresholdTier(params: {
		latchKey: string;
		cycleKey: string;
		state: QuotaAlertLatch['state'];
		flagField: 'exhaustedAlerted' | 'criticalAlerted' | 'warningAlerted' | 'forecastAlerted';
		alreadyAlerted: boolean;
		recovered: boolean;
		flags: Pick<QuotaAlertLatch, 'exhaustedAlerted' | 'criticalAlerted' | 'warningAlerted' | 'forecastAlerted'>;
		percent: number;
		resetsAtMs: number | null;
		now: number;
		emitInput: {
			kind: 'quota_exhausted' | 'quota_critical' | 'quota_warning' | 'predictive_exhaustion';
			severity: 'critical' | 'error' | 'warning';
			title: string;
			message: string;
			dedupKey: string;
			payload: Record<string, unknown>;
		};
	}): Promise<boolean> {
		const {
			latchKey,
			cycleKey,
			state,
			flagField,
			alreadyAlerted,
			recovered,
			flags,
			percent,
			resetsAtMs,
			now,
			emitInput,
		} = params;
		const nextLatch: QuotaAlertLatch = {
			key: latchKey,
			cycleKey,
			state,
			exhaustedAlerted: Boolean(flags.exhaustedAlerted),
			criticalAlerted: Boolean(flags.criticalAlerted),
			warningAlerted: Boolean(flags.warningAlerted),
			forecastAlerted: Boolean(flags.forecastAlerted),
			lastPercent: percent,
			resetsAtMs,
			updatedAt: now,
		};
		if (!alreadyAlerted) {
			if (this.store.tryClaimQuotaCycleAlert(latchKey, flagField, nextLatch, recovered)) {
				await this.notifications.emit(
					{
						...emitInput,
						cooldownMs: 0,
					},
					now,
				);
				return true;
			}
			return false;
		}
		this.store.setQuotaAlertLatch(nextLatch);
		return false;
	}

	async evaluateQuotaAlerts(now = Date.now()): Promise<void> {
		const cfg = this.getConfig();
		const combined = this.getCombinedState();
		for (const p of combined.providers) {
			if (!p.active || !p.snapshot || p.snapshot.telemetryRateLimited) {
				// Never raise quota exhaustion/warning alerts from a stale snapshot while telemetry is HTTP 429 rate-limited
				continue;
			}
			const accountKey = (p.snapshot.plan || 'default').toLowerCase().replace(/[^a-z0-9_-]/g, '_');
			const windows = p.snapshot.windows.filter((win) => !win.secondary);
			const targetWindows = windows.length > 0 ? windows : p.snapshot.windows.slice(0, 1);

			for (const w of targetWindows) {
				// Never raise quota threshold or exhaustion alerts on unknown/unmeasurable windows
				if (w.confidence === 'unknown') {
					continue;
				}
				const latchKey = `${p.id}:${accountKey}:${w.key}`;
				const resetsAtMs = w.resetsAt && !Number.isNaN(w.resetsAt.getTime()) ? w.resetsAt.getTime() : null;
				// Quantize resetsAt to 15-minute buckets so API countdown jitter never resets the latch or spawns duplicate forecasts.
				const cycleKey = resetsAtMs ? String(Math.round(resetsAtMs / 900_000)) : 'rolling';
				const existing = this.store.getQuotaAlertLatch(latchKey);
				const cycleChanged = Boolean(existing && existing.cycleKey !== cycleKey);

				const exhaustedRecovered = Boolean(
					existing &&
						(w.percent < cfg.errorThreshold || (cycleChanged && w.percent < 100)),
				);
				const criticalRecovered = Boolean(
					existing &&
						(w.percent < cfg.warningThreshold ||
							(cycleChanged && w.percent < cfg.errorThreshold)),
				);
				const warningRecovered = Boolean(
					existing &&
						(w.percent < Math.max(0, cfg.warningThreshold - 5) ||
							(cycleChanged && w.percent < cfg.warningThreshold)),
				);
				// Hysteresis + hold for predictive exhaustion: brief burn-rate oscillation does NOT reset `forecastAlerted`
				// within the same billing cycle. Only cycle reset or sustained drop below warningThreshold - 10 + 20m hold resets it.
				const forecastHoldMs = 20 * 60 * 1000;
				const forecastHoldElapsed = !existing || now - existing.updatedAt >= forecastHoldMs;
				const forecastRecovered = Boolean(
					existing &&
						(cycleChanged ||
							(exhaustedRecovered && !w.willExhaustBeforeReset) ||
							(!w.willExhaustBeforeReset &&
								w.percent < Math.max(0, cfg.warningThreshold - 10) &&
								forecastHoldElapsed)),
				);

				// Resolve prior active alerts cleanly in history when quota recovers
				if (existing) {
					if (exhaustedRecovered && existing.exhaustedAlerted) {
						this.notifications.resolveByDedupKey(
							`quota-exhausted:${latchKey}:${existing.cycleKey}`,
							`${w.label} recovered to ${w.percent.toFixed(1)}%.`,
							now,
						);
					}
					if (criticalRecovered && existing.criticalAlerted) {
						this.notifications.resolveByDedupKey(
							`quota-error:${latchKey}:${existing.cycleKey}`,
							`${w.label} dropped below critical threshold (${w.percent.toFixed(1)}%).`,
							now,
						);
					}
					if (warningRecovered && existing.warningAlerted) {
						this.notifications.resolveByDedupKey(
							`quota-warn:${latchKey}:${existing.cycleKey}`,
							`${w.label} dropped below warning threshold (${w.percent.toFixed(1)}%).`,
							now,
						);
					}
					if (forecastRecovered && existing.forecastAlerted) {
						this.notifications.resolveByDedupKey(
							`quota-predict:${latchKey}:${existing.cycleKey}`,
							`${w.label} exhaustion forecast cleared (${w.percent.toFixed(1)}%).`,
							now,
						);
					}
				}

				let exhaustedAlerted = existing ? (exhaustedRecovered ? false : existing.exhaustedAlerted) : false;
				let criticalAlerted = existing ? (criticalRecovered ? false : existing.criticalAlerted) : false;
				let warningAlerted = existing ? (warningRecovered ? false : Boolean(existing.warningAlerted)) : false;
				let forecastAlerted = existing ? (forecastRecovered ? false : existing.forecastAlerted) : false;

				const currentState: QuotaAlertLatch['state'] =
					w.percent >= 100
						? 'exhausted'
						: w.percent >= cfg.errorThreshold
							? 'critical'
							: w.percent >= cfg.warningThreshold
								? 'warning'
								: 'normal';

				if (w.percent >= 100) {
					const effectiveCycle = exhaustedAlerted && existing?.cycleKey ? existing.cycleKey : cycleKey;
					await this.handleQuotaThresholdTier({
						latchKey,
						cycleKey: effectiveCycle,
						state: 'exhausted',
						flagField: 'exhaustedAlerted',
						alreadyAlerted: exhaustedAlerted,
						recovered: exhaustedRecovered,
						flags: { exhaustedAlerted: true, criticalAlerted: true, warningAlerted: true, forecastAlerted },
						percent: w.percent,
						resetsAtMs: resetsAtMs ?? existing?.resetsAtMs ?? null,
						now,
						emitInput: {
							kind: 'quota_exhausted',
							severity: 'critical',
							title: `${p.label} Quota Exhausted`,
							message: `${w.label} reached ${w.percent.toFixed(1)}% utilization.`,
							dedupKey: `quota-exhausted:${latchKey}:${effectiveCycle}`,
							payload: { providerId: p.id, account: accountKey, windowKey: w.key, percent: w.percent, cycleKey: effectiveCycle },
						},
					});
					exhaustedAlerted = true;
					criticalAlerted = true;
					warningAlerted = true;
				} else if (w.percent >= cfg.errorThreshold) {
					await this.handleQuotaThresholdTier({
						latchKey,
						cycleKey,
						state: 'critical',
						flagField: 'criticalAlerted',
						alreadyAlerted: criticalAlerted,
						recovered: criticalRecovered,
						flags: { exhaustedAlerted, criticalAlerted: true, warningAlerted: true, forecastAlerted },
						percent: w.percent,
						resetsAtMs,
						now,
						emitInput: {
							kind: 'quota_critical',
							severity: 'error',
							title: `${p.label} High Quota (${w.percent.toFixed(0)}%)`,
							message: `${w.label} crossed error threshold (${cfg.errorThreshold}%).`,
							dedupKey: `quota-error:${latchKey}:${cycleKey}`,
							payload: { providerId: p.id, account: accountKey, windowKey: w.key, percent: w.percent, cycleKey },
						},
					});
					criticalAlerted = true;
					warningAlerted = true;
				} else if (w.percent >= cfg.warningThreshold) {
					await this.handleQuotaThresholdTier({
						latchKey,
						cycleKey,
						state: 'warning',
						flagField: 'warningAlerted',
						alreadyAlerted: warningAlerted,
						recovered: warningRecovered,
						flags: { exhaustedAlerted, criticalAlerted, warningAlerted: true, forecastAlerted },
						percent: w.percent,
						resetsAtMs,
						now,
						emitInput: {
							kind: 'quota_warning',
							severity: 'warning',
							title: `${p.label} Quota Warning (${w.percent.toFixed(0)}%)`,
							message: `${w.label} crossed warning threshold (${cfg.warningThreshold}%).`,
							dedupKey: `quota-warn:${latchKey}:${cycleKey}`,
							payload: { providerId: p.id, account: accountKey, windowKey: w.key, percent: w.percent, cycleKey },
						},
					});
					warningAlerted = true;
				} else if (
					!existing ||
					existing.exhaustedAlerted !== exhaustedAlerted ||
					existing.criticalAlerted !== criticalAlerted ||
					existing.warningAlerted !== warningAlerted ||
					existing.forecastAlerted !== forecastAlerted ||
					existing.state !== currentState ||
					existing.cycleKey !== cycleKey
				) {
					this.store.setQuotaAlertLatch({
						key: latchKey,
						cycleKey,
						state: currentState,
						exhaustedAlerted,
						criticalAlerted,
						warningAlerted,
						forecastAlerted,
						lastPercent: w.percent,
						resetsAtMs,
						updatedAt: now,
					});
				}

				if (w.willExhaustBeforeReset && w.estimatedExhaustionAt && w.percent < 100) {
					const forecastDedupKey = `quota-predict:${latchKey}:${cycleKey}`;
					const forecastMsg = `At ${w.burnRatePerHour ?? 0}%/h, ${w.label} will exhaust around ${w.estimatedExhaustionAt.toLocaleTimeString()} before reset.`;
					if (forecastAlerted) {
						// Update active forecast alert in-place without triggering a noisy duplicate notification!
						this.notifications.refreshByDedupKey(
							forecastDedupKey,
							{
								message: forecastMsg,
								payload: {
									providerId: p.id,
									windowKey: w.key,
									percent: w.percent,
									burnRatePerHour: w.burnRatePerHour ?? 0,
									estimatedExhaustionAt: w.estimatedExhaustionAt.toISOString(),
								},
							},
							now,
						);
					} else {
						await this.handleQuotaThresholdTier({
							latchKey,
							cycleKey,
							state: currentState,
							flagField: 'forecastAlerted',
							alreadyAlerted: forecastAlerted,
							recovered: forecastRecovered,
							flags: { exhaustedAlerted, criticalAlerted, warningAlerted, forecastAlerted: true },
							percent: w.percent,
							resetsAtMs,
							now,
							emitInput: {
								kind: 'predictive_exhaustion',
								severity: 'warning',
								title: `${p.label} Exhaustion Forecast`,
								message: forecastMsg,
								dedupKey: forecastDedupKey,
								payload: {
									providerId: p.id,
									windowKey: w.key,
									percent: w.percent,
									burnRatePerHour: w.burnRatePerHour ?? 0,
									estimatedExhaustionAt: w.estimatedExhaustionAt.toISOString(),
								},
							},
						});
					}
				}
			}
		}
	}

	getFullStatus() {
		const combined = this.getCombinedState();
		const activeAgents = this.agents.listActiveAgents();
		const historicalAgentsPage = this.agents.listHistoricalAgents({ limit: 50, offset: 0 });
		const agentSummary = this.agents.getAgentSummary();
		const activeLocks = this.locks.listActiveLocks();
		const kanbanTasks = this.kanban.getCachedTasks();
		const kanbanConnectors = this.kanban.getConnectorStatus();
		const notifications = this.notifications.list(80);
		const discoveredModels = discoverAvailableModels({
			providerStates: combined.providers,
			configuredMappings: combined.modelMappings,
			catalogModelIds: Object.keys(MODEL_PRICING),
		});
		const graphSummary = this.graph.getSummary(combined.providers, activeAgents, discoveredModels);
		const cfg = this.getConfig();
		const policy = loadEffectivePolicy({ workspaceRoot: cfg.workspaceRoot });
		const missions = this.orchestrator.listMissions(40);
		const approvals = this.orchestrator.listApprovals(undefined, 80);
		const mandates = this.orchestrator.mandates.listMandates('active');
		const peers = this.peers.listPeers();
		const activeMissionCount = missions.filter((m) => m.status === 'running' || m.status === 'waiting_approval').length;
		const generatedAt = Date.now();
		const fetchedAtMs = combined.fetchedAt ? new Date(combined.fetchedAt).getTime() : generatedAt;
		const dataAgeMs = Math.max(0, generatedAt - (Number.isFinite(fetchedAtMs) ? fetchedAtMs : generatedAt));
		let profiles: string[] = [];
		try {
			profiles = Object.keys(loadKitCatalog(policy.externalKitPackPath || undefined, this.version).profiles);
		} catch {
			profiles = ['minimal', 'standard', 'orchestration', 'review'];
		}

		return {
			version: this.version,
			timestamp: new Date(generatedAt).toISOString(),
			generatedAt,
			dataAgeMs,
			activeMissionCount,
			workspaceRoot: cfg.workspaceRoot,
			thresholds: {
				warning: cfg.warningThreshold,
				error: cfg.errorThreshold,
			},
			providers: combined.providers,
			aggregate: combined.aggregate,
			cumulativeTokens: combined.cumulativeTokens,
			cumulativeRequests: combined.cumulativeRequests,
			modelMappings: combined.modelMappings,
			fetchedAt: combined.fetchedAt,
			locks: activeLocks,
			agents: activeAgents,
			historicalAgents: historicalAgentsPage.items,
			historicalAgentsTotal: historicalAgentsPage.total,
			agentSummary,
			missions,
			approvals,
			mandates,
			peers,
			policy,
			profiles,
			kanban: {
				tasks: kanbanTasks,
				connectors: kanbanConnectors,
			},
			graph: graphSummary,
			notifications,
		};
	}

	dispose(): void {
		this.agents.dispose();
		this.store.close();
		this.removeAllListeners();
	}
}

export function getDaemonAdminTokenPath(homeDir = cocrutvHomeDir()): string {
	return path.join(homeDir, 'daemon-admin.token');
}

export function readDaemonAdminToken(homeDir = cocrutvHomeDir()): string | null {
	try {
		const p = getDaemonAdminTokenPath(homeDir);
		if (!fs.existsSync(p)) {
			return null;
		}
		const val = fs.readFileSync(p, 'utf-8').trim();
		return val || null;
	} catch {
		return null;
	}
}

export interface DaemonServerOptions {
	host?: string;
	/** Explicit list of interfaces to listen on simultaneously (e.g. ['127.0.0.1', '10.8.0.1']). */
	bindHosts?: string[];
	/** Explicit opt-in required if binding wildcard `0.0.0.0` / `::` (false by default to prevent accidental Internet exposure). */
	allowWildcardBind?: boolean;
	port?: number;
	token?: string;
	adminTokenHomeDir?: string | false;
}

interface ResolvedAuthContext {
	authenticated: boolean;
	kind: 'admin' | 'legacy_token' | 'scoped_token' | 'unauthenticated_loopback' | 'none';
	scopes: ApiTokenScope[];
	scopedToken?: StoredApiToken;
	reason?: string;
}

export class CocrutvDaemonServer {
	private servers: Array<{ host: string; port: number; server: http.Server }> = [];
	private readonly requestListenerHosts = new WeakMap<http.IncomingMessage, string>();
	private sseClients = new Set<http.ServerResponse>();
	private boundPort = 0;
	private listeningUrls: string[] = [];
	private autoGeneratedToken = '';
	private adminToken = '';
	private wroteAdminTokenPath: string | null = null;
	private sseHandler: ((payload: { event: string; data: unknown }) => void) | null = null;
	private syncPollTimer: NodeJS.Timeout | null = null;
	private keepAliveTimer: NodeJS.Timeout | null = null;
	private lastDataVersion = 0;
	private knownNotifIds = new Set<string>();

	constructor(
		private readonly core: CocrutvCore,
		private readonly options: DaemonServerOptions = {},
	) {}

	getPort(): number {
		return this.boundPort;
	}

	getUrl(): string {
		if (this.listeningUrls.length > 0) {
			return this.listeningUrls[0];
		}
		const host = this.options.host ?? this.core.getConfig().daemonHost ?? '127.0.0.1';
		return `http://${host}:${this.boundPort}`;
	}

	getListeningUrls(): string[] {
		return [...this.listeningUrls];
	}

	getAuthToken(): string {
		return this.getEffectiveToken();
	}

	/** Per-daemon privileged human admin token required on approval/policy/force-mutation endpoints. */
	getAdminToken(): string {
		return this.adminToken;
	}

	private getExplicitStaticToken(): string {
		return (this.options.token ?? this.core.getConfig().daemonToken ?? '').trim();
	}

	private getEffectiveToken(): string {
		return this.getExplicitStaticToken() || this.autoGeneratedToken;
	}

	private timingSafeMatch(expected: string, candidate: string): boolean {
		if (!expected || !candidate) {
			return false;
		}
		const expectedBuf = Buffer.from(expected, 'utf-8');
		const candidateBuf = Buffer.from(candidate, 'utf-8');
		if (expectedBuf.length !== candidateBuf.length) {
			return false;
		}
		return timingSafeEqual(expectedBuf, candidateBuf);
	}

	private isLoopbackSocket(req: http.IncomingMessage): boolean {
		const remote = (req.socket?.remoteAddress || '').trim();
		const isDirectLoopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
		if (!isDirectLoopback) {
			return false;
		}
		// Never treat proxied/forwarded requests arriving on loopback as trusted local loopback
		if (
			req.headers['x-forwarded-for'] ||
			req.headers['forwarded'] ||
			req.headers['x-real-ip']
		) {
			return false;
		}
		return true;
	}

	private parseHostHeader(hostHeader: string | undefined): { hostname: string; port: number | null } | null {
		if (!hostHeader) {
			return null;
		}
		const raw = hostHeader.trim().toLowerCase();
		if (!raw || /[\s/@\\]/.test(raw)) {
			return null;
		}
		if (raw.startsWith('[')) {
			const endIdx = raw.indexOf(']');
			if (endIdx <= 1) {
				return null;
			}
			const hostname = raw.slice(1, endIdx);
			const rest = raw.slice(endIdx + 1);
			if (!rest) {
				return { hostname, port: null };
			}
			if (!rest.startsWith(':')) {
				return null;
			}
			const portStr = rest.slice(1);
			if (!/^\d+$/.test(portStr)) {
				return null;
			}
			const port = Number(portStr);
			return port >= 1 && port <= 65535 ? { hostname, port } : null;
		}
		const firstColon = raw.indexOf(':');
		const lastColon = raw.lastIndexOf(':');
		if (firstColon !== lastColon) {
			// Unbracketed IPv6 literal without port (e.g. '::1')
			return { hostname: raw, port: null };
		}
		if (firstColon > 0) {
			const hostname = raw.slice(0, firstColon);
			const portStr = raw.slice(firstColon + 1);
			if (!/^\d+$/.test(portStr)) {
				return null;
			}
			const port = Number(portStr);
			return port >= 1 && port <= 65535 ? { hostname, port } : null;
		}
		return { hostname: raw, port: null };
	}

	private normalizeHostAddress(host: string): string {
		const cleaned = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
		return cleaned.startsWith('::ffff:') ? cleaned.slice(7) : cleaned;
	}

	/**
	 * Validates the HTTP `Host` header against the exact listener interface and port that accepted
	 * the socket connection:
	 * - Loopback listener (`127.0.0.1`, `localhost`, `::1`): accepts ONLY loopback aliases (+ Android emulator `10.0.2.2`).
	 * - Explicit non-loopback interface (e.g. WireGuard `10.8.0.1`): accepts ONLY that exact configured interface host.
	 * - Opt-in wildcard listener (`0.0.0.0` / `::`): accepts loopback aliases OR the socket's actual `localAddress`.
	 * Prevents DNS rebinding and cross-interface Host spoofing without breaking explicit multi-interface listeners.
	 */
	private isAllowedHostHeader(
		hostHeader: string | undefined,
		listenerHost: string,
		req: http.IncomingMessage,
	): boolean {
		const parsed = this.parseHostHeader(hostHeader);
		if (!parsed) {
			return false;
		}
		if (parsed.port !== null && this.boundPort > 0 && parsed.port !== this.boundPort) {
			return false;
		}
		const reqHost = this.normalizeHostAddress(parsed.hostname);
		const boundHost = this.normalizeHostAddress(listenerHost);

		if (isLoopbackHostAddress(listenerHost)) {
			return (
				reqHost === boundHost ||
				reqHost === 'localhost' ||
				reqHost === '127.0.0.1' ||
				reqHost === '::1' ||
				reqHost === '10.0.2.2'
			);
		}

		if (isWildcardHostAddress(listenerHost)) {
			const localAddr = req.socket?.localAddress ? this.normalizeHostAddress(req.socket.localAddress) : '';
			if (localAddr && reqHost === localAddr) {
				return true;
			}
			return (
				reqHost === 'localhost' ||
				reqHost === '127.0.0.1' ||
				reqHost === '::1' ||
				reqHost === '10.0.2.2'
			);
		}

		if (reqHost === boundHost) {
			return true;
		}
		// If bindHost was a configured hostname (not an IP literal), also allow the socket's bound local IP.
		const isIpLiteral = /^(\d{1,3}\.){3}\d{1,3}$/.test(boundHost) || boundHost.includes(':');
		if (!isIpLiteral && req.socket?.localAddress) {
			return reqHost === this.normalizeHostAddress(req.socket.localAddress);
		}
		return false;
	}

	private extractCandidateToken(req: http.IncomingMessage, pathname?: string): string {
		const auth = req.headers.authorization || '';
		let candidate = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
		// Restrict query-string ?token= exclusively to SSE stream endpoint where EventSource cannot send headers
		if (!candidate && req.method === 'GET' && pathname === '/api/v1/events') {
			const url = new URL(req.url || '/', 'http://localhost');
			candidate = (url.searchParams.get('token') ?? '').trim();
		}
		return candidate;
	}

	/**
	 * Resolves request authentication and scopes independently of source IP for sensitive actions:
	 * - A valid `X-ASK-Admin-Token` or `Bearer <adminToken>` grants `admin`.
	 * - A configured static `daemonToken` (or non-loopback auto-generated token) grants full operator scopes.
	 * - A scoped revocable API token (`ask_...`) grants ONLY its configured scopes (`read|supervise|approve|admin`).
	 * - Unauthenticated direct loopback on a loopback listener (when no explicit static `daemonToken` is configured,
	 *   no invalid token was presented, and no proxy headers are present) grants ONLY `read` and `supervise` — NEVER
	 *   `approve` or `admin`! Non-loopback listeners ALWAYS require an explicit valid token.
	 */
	private resolveAuthContext(req: http.IncomingMessage, pathname?: string): ResolvedAuthContext {
		const explicitStaticToken = this.getExplicitStaticToken();
		const effectiveToken = this.getEffectiveToken();
		const bearer = this.extractCandidateToken(req, pathname);
		const adminHdr =
			typeof req.headers['x-ask-admin-token'] === 'string'
				? req.headers['x-ask-admin-token'].trim()
				: '';
		const listenerHost = this.requestListenerHosts.get(req) ?? '';

		if (
			this.timingSafeMatch(this.adminToken, adminHdr) ||
			this.timingSafeMatch(this.adminToken, bearer)
		) {
			return {
				authenticated: true,
				kind: 'admin',
				scopes: ['read', 'supervise', 'approve', 'admin'],
			};
		}

		if (effectiveToken && this.timingSafeMatch(effectiveToken, bearer)) {
			return {
				authenticated: true,
				kind: 'legacy_token',
				scopes: ['read', 'supervise', 'approve', 'admin'],
			};
		}

		if (bearer.startsWith('ask_')) {
			const verified = this.core.tokens.verifyToken(bearer);
			if (verified.valid && verified.token) {
				return {
					authenticated: true,
					kind: 'scoped_token',
					scopes: verified.token.scopes,
					scopedToken: verified.token,
				};
			}
			return {
				authenticated: false,
				kind: 'none',
				scopes: [],
				reason: verified.reason || 'Invalid or revoked API token',
			};
		}

		// Never fall back to unauthenticated loopback if a caller presented a bad Bearer or admin token
		if (bearer || adminHdr) {
			return {
				authenticated: false,
				kind: 'none',
				scopes: [],
				reason: 'Missing or invalid authorization token',
			};
		}

		const isLoopbackListener = !listenerHost || isLoopbackHostAddress(listenerHost);
		if (!explicitStaticToken && isLoopbackListener && this.isLoopbackSocket(req)) {
			const hostHdr = typeof req.headers.host === 'string' ? req.headers.host : undefined;
			if (this.isAllowedHostHeader(hostHdr, listenerHost || '127.0.0.1', req)) {
				return {
					authenticated: true,
					kind: 'unauthenticated_loopback',
					scopes: ['read', 'supervise'],
				};
			}
		}

		return {
			authenticated: false,
			kind: 'none',
			scopes: [],
			reason: 'Missing or invalid authorization token',
		};
	}

	private isAuthorized(req: http.IncomingMessage, pathname?: string): boolean {
		return this.resolveAuthContext(req, pathname).authenticated;
	}

	/**
	 * Source-IP-independent authorization check for scoped endpoints.
	 * - Blocks `peer` / `agent` actors from `approve` and `admin` scopes.
	 * - Enforces `read` < `supervise` < `approve` < `admin` token scopes regardless of whether the socket is loopback or VPN.
	 */
	private authorizeScope(
		req: http.IncomingMessage,
		res: http.ServerResponse,
		requiredScope: ApiTokenScope,
		origin?: string,
		opts?: { approvalAction?: string },
	): ResolvedAuthContext | null {
		const actor =
			typeof req.headers['x-ask-actor'] === 'string'
				? req.headers['x-ask-actor'].trim().toLowerCase()
				: '';
		if ((requiredScope === 'approve' || requiredScope === 'admin') && (actor === 'peer' || actor === 'agent')) {
			this.sendJson(
				res,
				403,
				{ error: 'Forbidden: peer/agent actors cannot invoke human-only control plane endpoints' },
				origin,
			);
			return null;
		}
		const url = new URL(req.url || '/', 'http://localhost');
		const ctx = this.resolveAuthContext(req, url.pathname);
		if (!ctx.authenticated) {
			this.sendJson(
				res,
				401,
				{ error: ctx.reason || `Authorization required (scope '${requiredScope}')` },
				origin,
			);
			return null;
		}
		// Even on loopback, sensitive scopes ('approve' and 'admin') ALWAYS require an explicit token!
		if ((requiredScope === 'approve' || requiredScope === 'admin') && ctx.kind === 'unauthenticated_loopback') {
			this.sendJson(
				res,
				401,
				{
					error: `Explicit authorization required for '${requiredScope}' scope regardless of source IP (provide X-ASK-Admin-Token or scoped Bearer token)`,
				},
				origin,
			);
			return null;
		}
		if (!tokenHasScope(ctx.scopes, requiredScope)) {
			this.sendJson(
				res,
				403,
				{
					error: `Insufficient token scope: requires '${requiredScope}', token has [${ctx.scopes.join(', ')}]`,
				},
				origin,
			);
			return null;
		}
		if (
			requiredScope === 'approve' &&
			ctx.kind === 'scoped_token' &&
			ctx.scopedToken &&
			opts?.approvalAction &&
			!this.core.tokens.canApproveAction(ctx.scopedToken, opts.approvalAction)
		) {
			this.sendJson(
				res,
				403,
				{
					error: `Scoped token '${ctx.scopedToken.tokenPrefix}' is not authorized to approve action '${opts.approvalAction}'`,
				},
				origin,
			);
			return null;
		}
		return ctx;
	}

	/**
	 * Enforces human-operator privilege (`admin` scope) on sensitive endpoints (policy mutation,
	 * mandates, tokens, kit sync, DAG revision, force lock release) independently of source IP.
	 */
	private authorizePrivilegedHuman(
		req: http.IncomingMessage,
		res: http.ServerResponse,
		origin?: string,
	): boolean {
		return this.authorizeScope(req, res, 'admin', origin) !== null;
	}

	private isAllowedCorsOrigin(origin: string | undefined): origin is string {
		return Boolean(origin && origin.startsWith('vscode-webview://'));
	}

	private sendJson(res: http.ServerResponse, status: number, data: unknown, origin?: string): void {
		const body = JSON.stringify(data);
		const headers: Record<string, string> = {
			'Content-Type': 'application/json; charset=utf-8',
		};
		if (this.isAllowedCorsOrigin(origin)) {
			headers['Access-Control-Allow-Origin'] = origin;
			headers['Access-Control-Allow-Headers'] = 'Content-Type, Authorization';
			headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
		}
		res.writeHead(status, headers);
		res.end(body);
	}

	private readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
		return new Promise((resolve, reject) => {
			let raw = '';
			req.on('data', (chunk) => {
				raw += chunk.toString();
				if (raw.length > 2 * 1024 * 1024) {
					reject(new Error('Payload too large'));
				}
			});
			req.on('end', () => {
				if (!raw.trim()) {
					resolve({});
					return;
				}
				try {
					resolve(JSON.parse(raw) as Record<string, unknown>);
				} catch {
					reject(new Error('Invalid JSON body'));
				}
			});
			req.on('error', reject);
		});
	}

	async start(): Promise<number> {
		if (this.servers.length > 0) {
			return this.boundPort;
		}

		const cfg = this.core.getConfig();
		const bindHosts = resolveDaemonBindHosts(cfg, this.options.host, this.options.bindHosts);
		const hasNonLoopback = bindHosts.some((h) => !isLoopbackHostAddress(h));
		if (
			bindHosts.some((h) => isWildcardHostAddress(h)) &&
			!this.options.allowWildcardBind &&
			process.env.ASK_ALLOW_WILDCARD_BIND !== '1'
		) {
			throw new Error(
				'Refusing implicit wildcard bind (0.0.0.0 / ::) to avoid exposing ASK to the public Internet. ' +
				'Specify explicit interfaces (e.g. ["127.0.0.1", "10.8.0.1"]) or set ASK_ALLOW_WILDCARD_BIND=1 explicitly.',
			);
		}
		if (hasNonLoopback && !this.getEffectiveToken()) {
			this.autoGeneratedToken = randomBytes(24).toString('hex');
		}
		this.adminToken = randomBytes(32).toString('hex');
		if (this.options.adminTokenHomeDir !== false) {
			try {
				const tokenPath = getDaemonAdminTokenPath(
					typeof this.options.adminTokenHomeDir === 'string' ? this.options.adminTokenHomeDir : undefined,
				);
				fs.mkdirSync(path.dirname(tokenPath), { recursive: true, mode: 0o700 });
				fs.writeFileSync(tokenPath, `${this.adminToken}\n`, { encoding: 'utf-8', mode: 0o600 });
				this.wroteAdminTokenPath = tokenPath;
			} catch {
				/* non-fatal in restricted environments; in-memory adminToken remains active */
			}
		}

		this.sseHandler = ({ event, data }) => {
			const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
			for (const client of this.sseClients) {
				try {
					client.write(frame);
				} catch {
					this.sseClients.delete(client);
				}
			}
		};
		this.core.on('sse', this.sseHandler);

		this.lastDataVersion = this.core.store.getDataVersion();
		this.knownNotifIds = new Set(this.core.notifications.list(100).map((n) => n.id));
		this.syncPollTimer = setInterval(() => {
			const currentVersion = this.core.store.getDataVersion();
			if (currentVersion === this.lastDataVersion) {
				return;
			}
			this.lastDataVersion = currentVersion;
			const notifs = this.core.notifications.list(50);
			for (const n of notifs) {
				if (!this.knownNotifIds.has(n.id)) {
					this.knownNotifIds.add(n.id);
					if (!n.acked) {
						this.core.emit('sse', { event: 'notification', data: n });
					}
				}
			}
			this.core.emit('sse', { event: 'status_updated', data: this.core.getFullStatus() });
		}, 1500);

		this.keepAliveTimer = setInterval(() => {
			for (const client of this.sseClients) {
				try {
					client.write(': keepalive\n\n');
				} catch {
					this.sseClients.delete(client);
				}
			}
		}, 20000);

		const handleRequest = async (
			req: http.IncomingMessage,
			res: http.ServerResponse,
			listenerHost: string,
		) => {
			const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;

			if (req.method === 'OPTIONS') {
				const optHeaders: Record<string, string> = {};
				if (this.isAllowedCorsOrigin(origin)) {
					optHeaders['Access-Control-Allow-Origin'] = origin;
					optHeaders['Access-Control-Allow-Headers'] = 'Content-Type, Authorization, X-ASK-Admin-Token';
					optHeaders['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
				}
				res.writeHead(204, optHeaders);
				res.end();
				return;
			}

			const url = new URL(req.url || '/', 'http://localhost');
			const pathname = url.pathname;

			const reply = (status: number, data: unknown) => this.sendJson(res, status, data, origin);

			const secFetchSite =
				typeof req.headers['sec-fetch-site'] === 'string'
					? req.headers['sec-fetch-site'].toLowerCase()
					: undefined;
			const hostHeader = typeof req.headers.host === 'string' ? req.headers.host : undefined;

			// Guard against DNS rebinding, cross-interface Host spoofing, and cross-site browser requests (CSRF / null origin).
			// Enforced unconditionally (even with a valid token) while permitting each explicitly bound listener's
			// legitimate Host header and native HTTP clients (CLI, curl, Android) that send no Origin header.
			if (
				(origin && !this.isAllowedCorsOrigin(origin)) ||
				origin === 'null' ||
				secFetchSite === 'cross-site' ||
				!this.isAllowedHostHeader(hostHeader, listenerHost, req)
			) {
				reply(403, { error: 'Forbidden origin or Host header' });
				return;
			}

			if (pathname === '/api/v1/health') {
				const activeMissions = this.core.orchestrator.listMissions(50).filter(
					(m) => m.status === 'running' || m.status === 'waiting_approval',
				).length;
				reply(200, {
					ok: true,
					version: this.core.version,
					timestamp: Date.now(),
					listeningUrls: this.listeningUrls,
					activeMissions,
					authMode: 'source_ip_independent_scoped',
				});
				return;
			}

			const authCtx = this.resolveAuthContext(req, pathname);

			if (!authCtx.authenticated) {
				reply(401, { error: authCtx.reason || 'Unauthorized' });
				return;
			}

			if (req.method === 'GET' && !tokenHasScope(authCtx.scopes, 'read')) {
				reply(403, { error: 'Insufficient token scope: read required' });
				return;
			}

			try {
				if (req.method === 'GET' && pathname === '/api/v1/events') {
					const sseHeaders: Record<string, string> = {
						'Content-Type': 'text/event-stream',
						'Cache-Control': 'no-cache',
						Connection: 'keep-alive',
					};
					if (this.isAllowedCorsOrigin(origin)) {
						sseHeaders['Access-Control-Allow-Origin'] = origin;
					}
					res.writeHead(200, sseHeaders);
					res.write(`event: connected\ndata: ${JSON.stringify({ timestamp: Date.now() })}\n\n`);
					this.sseClients.add(res);
					req.on('close', () => {
						this.sseClients.delete(res);
					});
					return;
				}

				if (req.method === 'GET' && pathname === '/api/v1/status') {
					reply(200, {
						...this.core.getFullStatus(),
						listeningUrls: this.listeningUrls,
						authScopes: authCtx.scopes,
					});
					return;
				}

				if (req.method === 'POST' && pathname === '/api/v1/refresh') {
					if (!this.authorizeScope(req, res, 'supervise', origin)) {
						return;
					}
					const anyError = await this.core.refresh();
					reply(200, { anyError, status: this.core.getFullStatus() });
					return;
				}

				// Agents endpoints
				if (req.method === 'GET' && pathname === '/api/v1/agents') {
					const includeHistorical = url.searchParams.get('includeHistorical') === 'true';
					const limit = Number(url.searchParams.get('limit') || '50');
					const offset = Number(url.searchParams.get('offset') || '0');
					const active = this.core.agents.listActiveAgents();
					const historicalPage = this.core.agents.listHistoricalAgents({
						limit: Number.isFinite(limit) ? limit : 50,
						offset: Number.isFinite(offset) ? offset : 0,
					});
					reply(200, {
						agents: includeHistorical ? [...active, ...historicalPage.items] : active,
						activeAgents: active,
						historicalAgents: historicalPage.items,
						historicalTotal: historicalPage.total,
						summary: this.core.agents.getAgentSummary(),
					});
					return;
				}

				if (req.method === 'POST' && pathname === '/api/v1/agents/scan') {
					const agents = await this.core.agents.discoverLocalAgents(this.core.getConfig().workspaceRoot);
					reply(200, { agents });
					return;
				}

				if (req.method === 'POST' && (pathname === '/api/v1/agents/register' || pathname === '/api/v1/agents/status')) {
					const body = await this.readBody(req);
					const agent = this.core.agents.registerOrUpdateAgent({
						id: String(body.id || body.agentId || ''),
						name: body.name ? String(body.name) : undefined,
						provider: (body.provider as ProviderId) || undefined,
						source: 'daemon',
						workspace: body.workspace ? String(body.workspace) : undefined,
						status: body.status ? (String(body.status) as never) : undefined,
						currentTask: body.currentTask ? String(body.currentTask) : undefined,
						taskId: body.taskId ? String(body.taskId) : undefined,
						stepProgress: body.stepProgress ? String(body.stepProgress) : undefined,
						lastError: body.error ? String(body.error) : undefined,
						tokensUsed: typeof body.tokensUsed === 'number' ? body.tokensUsed : undefined,
					});
					reply(200, { agent });
					return;
				}

				if (req.method === 'POST' && pathname === '/api/v1/agents/mark-all-read') {
					const count = this.core.agents.markAllCompletionsRead();
					reply(200, { ok: true, count });
					return;
				}

				const agentActionMatch = pathname.match(/^\/api\/v1\/agents\/([^/]+)\/action$/);
				if (req.method === 'POST' && agentActionMatch) {
					const agentId = decodeURIComponent(agentActionMatch[1]);
					const body = await this.readBody(req);
					const action = String(body.action || '');
					if (action === 'approve' || action === 'reject') {
						if (!this.authorizeScope(req, res, 'approve', origin, { approvalAction: 'agent_approval' })) {
							return;
						}
						const decision = action === 'approve' ? 'approved' : 'rejected';
						const actionResult = this.core.agents.respondToApproval(agentId, decision);
						reply(actionResult.updated ? 200 : 409, actionResult);
						return;
					}
					if (!this.authorizeScope(req, res, 'supervise', origin)) {
						return;
					}
					if (action === 'mark_read') {
						const updated = this.core.agents.markCompletionRead(agentId);
						reply(200, { ok: true, updated });
						return;
					}
					if (action === 'stop') {
						reply(200, this.core.agents.stopAgent(agentId));
						return;
					}
					if (action === 'pause') {
						reply(200, this.core.agents.pauseAgent(agentId));
						return;
					}
					reply(400, { error: `Unknown agent action: ${action}` });
					return;
				}

				// Locks endpoints
				if (req.method === 'GET' && pathname === '/api/v1/locks') {
					reply(200, { locks: this.core.locks.listActiveLocks() });
					return;
				}

				if (req.method === 'POST' && pathname === '/api/v1/locks/acquire') {
					const body = await this.readBody(req);
					const result = await this.core.locks.acquireLock({
						path: String(body.path || ''),
						agentId: String(body.agentId || ''),
						agentName: body.agentName ? String(body.agentName) : undefined,
						workspace: body.workspace ? String(body.workspace) : this.core.getConfig().workspaceRoot,
						reason: body.reason ? String(body.reason) : undefined,
						leaseMs: typeof body.leaseMs === 'number' ? body.leaseMs : undefined,
						immediate: Boolean(body.immediate),
					});
					reply(result.granted ? 200 : 409, result);
					return;
				}

				if (req.method === 'POST' && pathname === '/api/v1/locks/release') {
					const body = await this.readBody(req);
					const workspace = body.workspace ? String(body.workspace) : undefined;
					if (body.force) {
						if (!this.authorizePrivilegedHuman(req, res, origin)) {
							return;
						}
						reply(200, this.core.locks.forceReleaseLock(String(body.path || ''), workspace));
					} else {
						reply(
							200,
							this.core.locks.releaseLock(
								String(body.path || ''),
								String(body.agentId || ''),
								typeof body.fencingToken === 'number' ? body.fencingToken : undefined,
								workspace,
							),
						);
					}
					return;
				}

				if (req.method === 'POST' && pathname === '/api/v1/locks/heartbeat') {
					const body = await this.readBody(req);
					reply(
						200,
						this.core.locks.heartbeat(
							String(body.path || ''),
							String(body.agentId || ''),
							typeof body.fencingToken === 'number' ? body.fencingToken : undefined,
							typeof body.leaseMs === 'number' ? body.leaseMs : undefined,
							body.workspace ? String(body.workspace) : undefined,
						),
					);
					return;
				}

				if (req.method === 'POST' && pathname === '/api/v1/locks/release-all') {
					if (!this.authorizePrivilegedHuman(req, res, origin)) {
						return;
					}
					const body = await this.readBody(req);
					const released = this.core.locks.releaseAllLocks(
						body.workspace ? String(body.workspace) : undefined,
					);
					reply(200, { released });
					return;
				}

				// Kanban endpoints
				if (req.method === 'GET' && pathname === '/api/v1/kanban') {
					const board = await this.core.kanban.syncAll();
					reply(200, board);
					return;
				}

				if (req.method === 'POST' && pathname === '/api/v1/kanban/sync') {
					const board = await this.core.kanban.syncAll();
					reply(200, board);
					return;
				}

				if (req.method === 'POST' && pathname === '/api/v1/kanban/tasks') {
					const body = await this.readBody(req);
					const task = await this.core.kanban.createTask(
						String(body.title || ''),
						(body.status as KanbanStatus) || 'todo',
						body.id ? String(body.id) : undefined,
					);
					reply(201, { task });
					return;
				}

				const taskStatusMatch = pathname.match(/^\/api\/v1\/kanban\/tasks\/([^/]+)\/status$/);
				if (req.method === 'POST' && taskStatusMatch) {
					const taskId = decodeURIComponent(taskStatusMatch[1]);
					const body = await this.readBody(req);
					const task = await this.core.kanban.updateTaskStatus(
						taskId,
						String(body.status || 'todo') as KanbanStatus,
						body.summaryComment ? String(body.summaryComment) : undefined,
					);
					reply(task ? 200 : 404, task ? { task } : { error: 'Task not found' });
					return;
				}

				const taskAssignMatch = pathname.match(/^\/api\/v1\/kanban\/tasks\/([^/]+)\/assign$/);
				if (req.method === 'POST' && taskAssignMatch) {
					const taskId = decodeURIComponent(taskAssignMatch[1]);
					const body = await this.readBody(req);
					const task = await this.core.kanban.assignTask(taskId, String(body.agentId || ''));
					reply(task ? 200 : 404, task ? { task } : { error: 'Task not found' });
					return;
				}

				// Graph & Compression endpoints
				if (req.method === 'GET' && pathname === '/api/v1/graph') {
					const combined = this.core.getCombinedState();
					const discovered = discoverAvailableModels({
						providerStates: combined.providers,
						configuredMappings: combined.modelMappings,
						catalogModelIds: Object.keys(MODEL_PRICING),
					});
					reply(
						200,
						this.core.graph.getSummary(
							combined.providers,
							this.core.agents.listAgents(false),
							discovered,
						),
					);
					return;
				}

				if (req.method === 'POST' && pathname === '/api/v1/graph/findings') {
					const body = await this.readBody(req);
					const finding = this.core.graph.addFinding({
						workspace: String(body.workspace || this.core.getConfig().workspaceRoot),
						agentId: String(body.agentId || 'anonymous'),
						taskId: body.taskId ? String(body.taskId) : undefined,
						title: String(body.title || 'Finding'),
						summary: String(body.summary || ''),
						files: Array.isArray(body.files) ? body.files.map(String) : [],
					});
					reply(201, { finding });
					return;
				}

				if (req.method === 'POST' && pathname === '/api/v1/graph/compress') {
					const body = await this.readBody(req);
					const kind = String(body.kind || 'error_log');
					const content = String(body.content || '');
					const result =
						kind === 'git_diff'
							? await this.core.llmBridge.summarizeGitDiff(content)
							: kind === 'classify_blocker'
								? await this.core.llmBridge.classifyBlockerSeverity(content)
								: await this.core.llmBridge.summarizeErrorLog(content);
					reply(200, result);
					return;
				}

				// Notifications endpoints
				if (req.method === 'GET' && pathname === '/api/v1/notifications') {
					reply(200, { notifications: this.core.notifications.list(80) });
					return;
				}

				if (req.method === 'POST' && pathname === '/api/v1/notifications/ack-all') {
					const count = this.core.notifications.acknowledgeAll();
					reply(200, { ok: true, count });
					return;
				}

				const notifAckMatch = pathname.match(/^\/api\/v1\/notifications\/([^/]+)\/ack$/);
				if (req.method === 'POST' && notifAckMatch) {
					const id = decodeURIComponent(notifAckMatch[1]);
					const acked = this.core.notifications.acknowledge(id);
					reply(acked ? 200 : 404, { acked });
					return;
				}

				// Orchestration Missions endpoints
				if (req.method === 'GET' && pathname === '/api/v1/missions') {
					reply(200, { missions: this.core.orchestrator.listMissions(50) });
					return;
				}

				if (req.method === 'POST' && pathname === '/api/v1/missions/plan') {
					const body = await this.readBody(req);
					const objective = String(body.objective || '').trim();
					if (!objective) {
						reply(400, { error: 'objective is required' });
						return;
					}
					const planned = await this.core.orchestrator.planMissionWithOrchestrator({
						title: body.title ? String(body.title) : undefined,
						objective,
						workspaceRoot: body.workspaceRoot
							? String(body.workspaceRoot)
							: this.core.getConfig().workspaceRoot,
						planningMode: body.planningMode ? (String(body.planningMode) as CreateMissionInput['planningMode']) : 'llm_assisted',
						workflowPreset: body.workflowPreset ? (String(body.workflowPreset) as CreateMissionInput['workflowPreset']) : undefined,
						orchestratorModel:
							body.orchestratorModel && typeof body.orchestratorModel === 'object'
								? (body.orchestratorModel as Partial<ModelAssignment>)
								: undefined,
						policyOverride:
							body.policyOverride && typeof body.policyOverride === 'object'
								? (body.policyOverride as PartialAskPolicyConfig)
								: undefined,
					});
					if (body.autoStart || body.start) {
						void this.core.orchestrator.runMission(planned.mission.id).catch(() => {});
					}
					reply(201, planned);
					return;
				}

				if (req.method === 'POST' && pathname === '/api/v1/missions') {
					const body = await this.readBody(req);
					const objective = String(body.objective || '').trim();
					if (!objective) {
						reply(400, { error: 'objective is required' });
						return;
					}
					const mission = this.core.orchestrator.createMission({
						title: body.title ? String(body.title) : undefined,
						objective,
						workspaceRoot: body.workspaceRoot
							? String(body.workspaceRoot)
							: this.core.getConfig().workspaceRoot,
						tasks: Array.isArray(body.tasks) ? (body.tasks as CreateMissionInput['tasks']) : undefined,
						planningMode: body.planningMode ? (String(body.planningMode) as CreateMissionInput['planningMode']) : undefined,
						workflowPreset: body.workflowPreset ? (String(body.workflowPreset) as CreateMissionInput['workflowPreset']) : undefined,
						orchestratorModel:
							body.orchestratorModel && typeof body.orchestratorModel === 'object'
								? (body.orchestratorModel as Partial<ModelAssignment>)
								: undefined,
						policyOverride:
							body.policyOverride && typeof body.policyOverride === 'object'
								? (body.policyOverride as PartialAskPolicyConfig)
								: undefined,
					});
					if (body.autoStart || body.start) {
						void this.core.orchestrator.runMission(mission.id).catch(() => {});
					}
					reply(201, { mission });
					return;
				}

				const missionReviseMatch = pathname.match(/^\/api\/v1\/missions\/([^/]+)\/revise$/);
				if (req.method === 'POST' && missionReviseMatch) {
					if (!this.authorizePrivilegedHuman(req, res, origin)) {
						return;
					}
					const missionId = decodeURIComponent(missionReviseMatch[1]);
					const body = await this.readBody(req);
					const revRes = this.core.orchestrator.reviseMissionDag(
						missionId,
						body as unknown as MissionDagRevisionInput,
					);
					reply(200, revRes);
					return;
				}

				const taskResultMatch = pathname.match(/^\/api\/v1\/missions\/([^/]+)\/tasks\/([^/]+)\/result$/);
				if (req.method === 'POST' && taskResultMatch) {
					const missionId = decodeURIComponent(taskResultMatch[1]);
					const taskId = decodeURIComponent(taskResultMatch[2]);
					const body = await this.readBody(req);
					const operationId = String(body.operationId || '').trim();
					if (!operationId) {
						reply(400, { error: 'operationId is required for idempotent task result ingestion' });
						return;
					}
					const applied = this.core.orchestrator.applyExternalTaskResult(missionId, taskId, {
						operationId,
						ok: Boolean(body.ok),
						summary: String(body.summary || ''),
						filesModified: Array.isArray(body.filesModified) ? body.filesModified.map(String) : undefined,
						error: body.error ? String(body.error) : undefined,
					});
					reply(200, applied);
					return;
				}

				const missionIdMatch = pathname.match(/^\/api\/v1\/missions\/([^/]+)$/);
				if (req.method === 'GET' && missionIdMatch) {
					const mission = this.core.orchestrator.getMission(decodeURIComponent(missionIdMatch[1]));
					reply(mission ? 200 : 404, mission ? { mission } : { error: 'Mission not found' });
					return;
				}

				const missionActionMatch = pathname.match(/^\/api\/v1\/missions\/([^/]+)\/(start|pause|resume|cancel|consolidate)$/);
				if (req.method === 'POST' && missionActionMatch) {
					if (!this.authorizeScope(req, res, 'supervise', origin)) {
						return;
					}
					const missionId = decodeURIComponent(missionActionMatch[1]);
					const action = missionActionMatch[2];
					const body = await this.readBody(req);
					if (action === 'pause') {
						reply(200, { mission: this.core.orchestrator.pauseMission(missionId) });
						return;
					}
					if (action === 'cancel') {
						reply(200, { mission: this.core.orchestrator.cancelMission(missionId) });
						return;
					}
					if (action === 'consolidate') {
						const m = this.core.orchestrator.getMission(missionId);
						if (!m) {
							reply(404, { error: 'Mission not found' });
							return;
						}
						const integration = await this.core.orchestrator.consolidateMission(m);
						reply(200, { mission: this.core.orchestrator.getMission(missionId), integration });
						return;
					}
					if (body.wait === true) {
						const m = await this.core.orchestrator.runMission(missionId);
						reply(200, { mission: m });
					} else {
						void this.core.orchestrator.runMission(missionId).catch(() => {});
						reply(202, { accepted: true, mission: this.core.orchestrator.getMission(missionId) });
					}
					return;
				}

				const missionCloseMatch = pathname.match(/^\/api\/v1\/missions\/([^/]+)\/close$/);
				if (req.method === 'POST' && missionCloseMatch) {
					if (!this.authorizePrivilegedHuman(req, res, origin)) {
						return;
					}
					const missionId = decodeURIComponent(missionCloseMatch[1]);
					const body = await this.readBody(req);
					const reason = (
						body.reason === 'abandoned' || body.reason === 'superseded' || body.reason === 'partial_complete'
							? body.reason
							: 'abandoned'
					) as 'abandoned' | 'superseded' | 'partial_complete';
					const closed = this.core.orchestrator.closeMission(missionId, {
						reason,
						note: body.note ? String(body.note) : 'Closed via API',
						supersededByMissionId: body.supersededByMissionId ? String(body.supersededByMissionId) : undefined,
						closedBy: 'human',
					});
					reply(200, { mission: closed, closureReport: closed.closureReport });
					return;
				}

				const taskReconcileMatch = pathname.match(/^\/api\/v1\/missions\/([^/]+)\/tasks\/([^/]+)\/reconcile$/);
				if (req.method === 'POST' && taskReconcileMatch) {
					if (!this.authorizePrivilegedHuman(req, res, origin)) {
						return;
					}
					const missionId = decodeURIComponent(taskReconcileMatch[1]);
					const taskId = decodeURIComponent(taskReconcileMatch[2]);
					const body = await this.readBody(req);
					const result = await this.core.orchestrator.reconcileExternalTask(missionId, taskId, {
						note: String(body.summary || body.note || 'Externally completed task'),
						actorId: body.reconciledBy ? String(body.reconciledBy) : 'human',
						commitSha: body.commitSha ? String(body.commitSha) : undefined,
						artifactPaths: Array.isArray(body.artifactPaths) ? body.artifactPaths.map(String) : undefined,
						verificationCommand: body.verificationCommand ? String(body.verificationCommand) : undefined,
						runTaskQualification: body.runQualification !== false,
					});
					reply(200, result);
					return;
				}

				const taskReassignMatch = pathname.match(/^\/api\/v1\/missions\/([^/]+)\/tasks\/([^/]+)\/reassign$/);
				if (req.method === 'POST' && taskReassignMatch) {
					if (!this.authorizeScope(req, res, 'supervise', origin)) {
						return;
					}
					const missionId = decodeURIComponent(taskReassignMatch[1]);
					const taskId = decodeURIComponent(taskReassignMatch[2]);
					const body = await this.readBody(req);
					const override: Partial<ModelAssignment> = {
						provider: body.provider ? String(body.provider) : undefined,
						engine: body.engine ? String(body.engine) : undefined,
						model: body.model ? String(body.model) : undefined,
						effort: body.effort ? (String(body.effort) as ModelAssignment['effort']) : undefined,
					};
					const task = this.core.orchestrator.reassignTask(missionId, taskId, override);
					reply(200, { task, mission: this.core.orchestrator.getMission(missionId) });
					return;
				}

				// Mission Approvals, Hierarchical Routing & Internal Decision Audit endpoints
				if (req.method === 'GET' && pathname === '/api/v1/approvals') {
					const statusFilter = url.searchParams.get('status') as
						| 'pending'
						| 'approved'
						| 'rejected'
						| 'expired'
						| 'superseded'
						| 'obsolete'
						| null;
					const recipientFilter = url.searchParams.get('recipient');
					const all = this.core.orchestrator.listApprovals(statusFilter ?? undefined, 100);
					const approvals = recipientFilter
						? all.filter((a) => (a.requestRecipient ?? 'human') === recipientFilter)
						: all;
					reply(200, { approvals });
					return;
				}

				if (req.method === 'GET' && pathname === '/api/v1/decisions') {
					const missionId = url.searchParams.get('missionId') ?? undefined;
					const recipient = url.searchParams.get('recipient') ?? undefined;
					const limit = Number(url.searchParams.get('limit') || '100');
					reply(200, {
						decisions: this.core.orchestrator.listDecisionAudits({
							missionId,
							recipient,
							limit: Number.isFinite(limit) ? Math.min(500, Math.max(1, limit)) : 100,
						}),
					});
					return;
				}

				if (req.method === 'POST' && pathname === '/api/v1/approvals/request') {
					const body = await this.readBody(req);
					const missionId = String(body.missionId || '').trim();
					const action = String(body.action || 'custom_gate') as SensitiveActionKind | 'arbitration';
					const prompt = String(body.prompt || '').trim();
					if (!missionId || !prompt) {
						reply(400, { error: 'missionId and prompt are required' });
						return;
					}
					const reqRes = this.core.orchestrator.requestHierarchicalAuthorization({
						missionId,
						taskId: body.taskId ? String(body.taskId) : undefined,
						action,
						title: body.title ? String(body.title) : undefined,
						prompt,
						reason: body.reason ? String(body.reason) : prompt,
						contextSummary: body.contextSummary ? String(body.contextSummary) : undefined,
						requestedRecipient: body.requestedRecipient ? (String(body.requestedRecipient) as 'human' | 'orchestrator' | 'agent') : undefined,
						requestedAuthority: body.requestedAuthority ? (String(body.requestedAuthority) as 'human' | 'orchestrator' | 'policy_engine') : undefined,
						escalationDepth: typeof body.escalationDepth === 'number' ? body.escalationDepth : undefined,
						parentApprovalId: body.parentApprovalId ? String(body.parentApprovalId) : undefined,
						escalatedFrom: body.escalatedFrom === 'orchestrator' ? 'orchestrator' : 'agent',
						requestedWriteScopes: Array.isArray(body.requestedWriteScopes) ? body.requestedWriteScopes.map(String) : undefined,
						actorId: body.actorId ? String(body.actorId) : undefined,
					});
					reply(201, reqRes);
					return;
				}

				const approvalDecideMatch = pathname.match(/^\/api\/v1\/approvals\/([^/]+)\/decide$/);
				if (req.method === 'POST' && approvalDecideMatch) {
					const approvalId = decodeURIComponent(approvalDecideMatch[1]);
					const body = await this.readBody(req);
					const decision = body.decision === 'approved' ? 'approved' : body.decision === 'rejected' ? 'rejected' : null;
					if (!decision) {
						reply(400, { error: 'decision must be "approved" or "rejected"' });
						return;
					}
					const targetAppr = this.core.orchestrator.listApprovals(undefined, 200).find((a) => a.id === approvalId);
					const requiredScope: ApiTokenScope = body.persistAsMandate ? 'admin' : 'approve';
					if (
						!this.authorizeScope(req, res, requiredScope, origin, {
							approvalAction: targetAppr?.exactAction ?? targetAppr?.kind,
						})
					) {
						return;
					}
					const decideResult = await this.core.orchestrator.decideApproval(
						approvalId,
						decision,
						body.note ? String(body.note) : undefined,
						Boolean(body.autoResume),
						{ authority: 'human', actorId: authCtx.scopedToken ? `token:${authCtx.scopedToken.tokenPrefix}` : 'human' },
						{
							persistAsMandate: Boolean(body.persistAsMandate),
							mandateName: body.mandateName ? String(body.mandateName) : undefined,
							mandateDurationMs:
								typeof body.mandateDurationMs === 'number' ? body.mandateDurationMs : undefined,
							targetBranchPattern: body.targetBranchPattern ? String(body.targetBranchPattern) : undefined,
							environment: body.environment ? (String(body.environment) as never) : undefined,
						},
					);
					reply(200, decideResult);
					return;
				}

				// Persistent Revocable Mandates endpoints
				if (req.method === 'GET' && pathname === '/api/v1/mandates') {
					const includeInactive = url.searchParams.get('includeInactive') === 'true';
					reply(200, { mandates: this.core.orchestrator.mandates.listMandates(includeInactive ? undefined : 'active') });
					return;
				}

				if (req.method === 'POST' && pathname === '/api/v1/mandates') {
					if (!this.authorizePrivilegedHuman(req, res, origin)) {
						return;
					}
					const body = await this.readBody(req);
					const mandate = this.core.orchestrator.mandates.grantMandate(
						body as unknown as CreateMandateInput,
						{ authority: 'human', actorId: authCtx.scopedToken ? `token:${authCtx.scopedToken.tokenPrefix}` : 'human' },
					);
					reply(201, { mandate });
					return;
				}

				if (req.method === 'POST' && pathname === '/api/v1/mandates/preset/dev') {
					if (!this.authorizePrivilegedHuman(req, res, origin)) {
						return;
					}
					const body = await this.readBody(req);
					const repo = body.repo ? String(body.repo) : this.core.getConfig().workspaceRoot || '*';
					const presets = buildExampleDevAutonomyMandates(repo);
					const created = presets.map((p) =>
						this.core.orchestrator.mandates.grantMandate(p, { authority: 'human', actorId: 'human' }),
					);
					reply(201, { mandates: created });
					return;
				}

				const mandateRevokeMatch = pathname.match(/^\/api\/v1\/mandates\/([^/]+)\/revoke$/);
				if (req.method === 'POST' && mandateRevokeMatch) {
					if (!this.authorizePrivilegedHuman(req, res, origin)) {
						return;
					}
					const mandateId = decodeURIComponent(mandateRevokeMatch[1]);
					const body = await this.readBody(req);
					const mandate = this.core.orchestrator.mandates.revokeMandate(
						mandateId,
						{ authority: 'human', actorId: 'human' },
						body.reason ? String(body.reason) : 'Revoked via API',
					);
					reply(200, { mandate });
					return;
				}

				// Scoped Revocable API Tokens & QR Pairing endpoints
				if (req.method === 'GET' && pathname === '/api/v1/tokens') {
					if (!this.authorizePrivilegedHuman(req, res, origin)) {
						return;
					}
					const includeRevoked = url.searchParams.get('includeRevoked') === 'true';
					reply(200, { tokens: this.core.tokens.listTokens(includeRevoked) });
					return;
				}

				if (req.method === 'POST' && pathname === '/api/v1/tokens') {
					if (!this.authorizePrivilegedHuman(req, res, origin)) {
						return;
					}
					const body = await this.readBody(req);
					const scopes = Array.isArray(body.scopes)
						? (body.scopes.map(String) as ApiTokenScope[])
						: (['read', 'supervise'] as ApiTokenScope[]);
					const created = this.core.tokens.createToken({
						label: String(body.label || 'Remote client'),
						scopes,
						allowedActions: Array.isArray(body.allowedActions) ? body.allowedActions.map(String) : undefined,
						expiresInMs: typeof body.expiresInMs === 'number' ? body.expiresInMs : null,
						createdBy: 'human',
					});
					reply(201, created);
					return;
				}

				const tokenRevokeMatch = pathname.match(/^\/api\/v1\/tokens\/([^/]+)\/revoke$/);
				if (req.method === 'POST' && tokenRevokeMatch) {
					if (!this.authorizePrivilegedHuman(req, res, origin)) {
						return;
					}
					const tokenId = decodeURIComponent(tokenRevokeMatch[1]);
					const revoked = this.core.tokens.revokeToken(tokenId);
					reply(revoked ? 200 : 404, { revoked, tokenId });
					return;
				}

				if (req.method === 'POST' && pathname === '/api/v1/pair/qr') {
					if (!this.authorizePrivilegedHuman(req, res, origin)) {
						return;
					}
					const body = await this.readBody(req);
					const preferredUrl =
						(body.baseUrl ? String(body.baseUrl).trim() : '') ||
						this.listeningUrls.find((u) => !u.includes('127.0.0.1') && !u.includes('localhost')) ||
						this.getUrl();
					const scopes = Array.isArray(body.scopes)
						? (body.scopes.map(String) as ApiTokenScope[])
						: (['read', 'supervise'] as ApiTokenScope[]);
					const bundle = this.core.tokens.generatePairingBundle({
						baseUrl: preferredUrl,
						label: body.label ? String(body.label) : undefined,
						scopes,
						allowedActions: Array.isArray(body.allowedActions) ? body.allowedActions.map(String) : undefined,
						expiresInMs: typeof body.expiresInMs === 'number' ? body.expiresInMs : undefined,
						createdBy: 'human',
					});
					reply(201, bundle);
					return;
				}

				// Inter-agent Peer Bus endpoints
				if (req.method === 'GET' && pathname === '/api/v1/peers') {
					const topic = url.searchParams.get('topic') ?? undefined;
					reply(200, {
						peers: this.core.peers.listPeers(topic),
						messages: this.core.peers.listMessages({ limit: 40 }),
					});
					return;
				}

				if (req.method === 'POST' && pathname === '/api/v1/peers/register') {
					const body = await this.readBody(req);
					const entry = this.core.peers.registerPeer({
						identity: String(body.identity || ''),
						alias: String(body.alias || ''),
						provider: String(body.provider || 'unknown'),
						engine: String(body.engine || 'unknown'),
						model: body.model ? String(body.model) : undefined,
						missionId: body.missionId ? String(body.missionId) : undefined,
						taskId: body.taskId ? String(body.taskId) : undefined,
						role: body.role ? String(body.role) : undefined,
						responsibility: body.responsibility ? String(body.responsibility) : undefined,
						cwd: body.cwd ? String(body.cwd) : this.core.getConfig().workspaceRoot,
					});
					reply(200, { peer: entry });
					return;
				}

				if (req.method === 'POST' && pathname === '/api/v1/peers/send') {
					const body = await this.readBody(req);
					const res = this.core.peers.sendMessage({
						fromId: String(body.fromId || 'daemon'),
						to: String(body.to || ''),
						subject: String(body.subject || 'Peer message'),
						body: String(body.body || ''),
						kind: body.kind ? (String(body.kind) as never) : 'request',
						missionId: body.missionId ? String(body.missionId) : undefined,
						taskId: body.taskId ? String(body.taskId) : undefined,
						expectsReply: body.expectsReply !== false,
						permissionOverride: body.permissionOverride,
					});
					reply(res.accepted ? 200 : 400, res);
					return;
				}

				const peerInboxMatch = pathname.match(/^\/api\/v1\/peers\/([^/]+)\/inbox$/);
				if (req.method === 'GET' && peerInboxMatch) {
					const peerId = decodeURIComponent(peerInboxMatch[1]);
					reply(200, { messages: this.core.peers.readInbox(peerId) });
					return;
				}

				// Policy, Engines & Kit Profiles endpoints
				if (req.method === 'GET' && pathname === '/api/v1/policy') {
					const wsRoot = this.core.getConfig().workspaceRoot;
					const policy = loadEffectivePolicy({ workspaceRoot: wsRoot });
					reply(200, {
						policy,
						validation: validatePolicyConfig(policy),
						globalPath: globalPolicyConfigPath(),
						projectPath: projectPolicyConfigPath(wsRoot),
					});
					return;
				}

				if (req.method === 'POST' && pathname === '/api/v1/policy') {
					if (!this.authorizePrivilegedHuman(req, res, origin)) {
						return;
					}
					const body = await this.readBody(req);
					const scope = body.scope === 'project' ? 'project' : 'global';
					const targetPath =
						scope === 'project'
							? projectPolicyConfigPath(this.core.getConfig().workspaceRoot)
							: globalPolicyConfigPath();
					const patch = (body.policy ?? body) as PartialAskPolicyConfig;
					const saved = savePolicyConfig(targetPath, patch);
					reply(200, { policy: saved, path: targetPath, validation: validatePolicyConfig(saved) });
					return;
				}

				if (req.method === 'GET' && pathname === '/api/v1/engines') {
					const policy = loadEffectivePolicy({ workspaceRoot: this.core.getConfig().workspaceRoot });
					const engines = await this.core.orchestrator.adapters.detectAll(policy);
					reply(200, { engines });
					return;
				}

				if (req.method === 'GET' && pathname === '/api/v1/kit/profiles') {
					const policy = loadEffectivePolicy({ workspaceRoot: this.core.getConfig().workspaceRoot });
					const catalog = loadKitCatalog(policy.externalKitPackPath || undefined, this.core.version);
					reply(200, { catalog, activeProfile: policy.activeProfile });
					return;
				}

				if (req.method === 'POST' && pathname === '/api/v1/kit/sync') {
					if (!this.authorizePrivilegedHuman(req, res, origin)) {
						return;
					}
					const body = await this.readBody(req);
					const wsRoot = this.core.getConfig().workspaceRoot;
					const policy = loadEffectivePolicy({ workspaceRoot: wsRoot });
					const syncResult = syncKitProfile({
						targetDir: body.targetDir ? String(body.targetDir) : wsRoot,
						profile: body.profile ? String(body.profile) : policy.activeProfile,
						scope: body.scope === 'global' ? 'global' : 'project',
						packPath: body.packPath ? String(body.packPath) : policy.externalKitPackPath || undefined,
						dryRun: Boolean(body.dryRun),
						adopt: Boolean(body.adopt),
						clean: Boolean(body.clean),
						currentVersion: this.core.version,
					});
					if (syncResult.applied && !body.clean && body.profile) {
						savePolicyConfig(projectPolicyConfigPath(wsRoot), { activeProfile: String(body.profile) });
					}
					reply(syncResult.conflicts.length > 0 ? 409 : 200, syncResult);
					return;
				}

				if (req.method === 'GET' && pathname === '/api/v1/security/profiles') {
					reply(200, { profiles: ADAPTER_SECURITY_PROFILES });
					return;
				}

				if (req.method === 'GET' && pathname === '/api/v1/updates/check') {
					const check = await checkLatestGitHubRelease(this.core.version);
					reply(200, check);
					return;
				}

				// MCP JSON-RPC over HTTP endpoint
				if (req.method === 'POST' && pathname === '/api/v1/mcp') {
					const body = (await this.readBody(req)) as unknown as JsonRpcRequest;
					const resp = await this.core.mcp.handleRequest(body);
					reply(200, resp ?? { ok: true });
					return;
				}

				reply(404, { error: `Route not found: ${req.method} ${pathname}` });
			} catch (err) {
				reply(500, {
					error: err instanceof Error ? err.message : String(err),
				});
			}
		};

		const requestedPort = this.options.port ?? cfg.daemonPort ?? 4848;
		const startedServers: Array<{ host: string; port: number; server: http.Server }> = [];

		try {
			let activePort = requestedPort;
			for (const bindHost of bindHosts) {
				const srv = http.createServer((req, res) => {
					this.requestListenerHosts.set(req, bindHost);
					void handleRequest(req, res, bindHost);
				});
				const listenedPort = await new Promise<number>((resolve, reject) => {
					srv.once('error', reject);
					srv.listen(activePort, bindHost, () => {
						const addr = srv.address();
						const p = typeof addr === 'object' && addr ? addr.port : activePort;
						resolve(p);
					});
				});
				if (activePort === 0) {
					activePort = listenedPort;
				}
				if (this.boundPort === 0) {
					this.boundPort = listenedPort;
				}
				startedServers.push({ host: bindHost, port: listenedPort, server: srv });
			}
		} catch (err) {
			for (const s of startedServers) {
				await new Promise<void>((r) => s.server.close(() => r()));
			}
			throw err;
		}

		this.servers = startedServers;
		this.boundPort = startedServers[0]?.port ?? requestedPort;
		this.listeningUrls = startedServers.map((s) => {
			const formattedHost = s.host.includes(':') && !s.host.startsWith('[') ? `[${s.host}]` : s.host;
			return `http://${formattedHost}:${s.port}`;
		});
		this.core.orchestrator.recoverInterruptedOnStartup();
		return this.boundPort;
	}

	async stop(): Promise<void> {
		if (this.syncPollTimer) {
			clearInterval(this.syncPollTimer);
			this.syncPollTimer = null;
		}
		if (this.keepAliveTimer) {
			clearInterval(this.keepAliveTimer);
			this.keepAliveTimer = null;
		}
		if (this.sseHandler) {
			this.core.off('sse', this.sseHandler);
			this.sseHandler = null;
		}
		for (const client of this.sseClients) {
			try {
				client.end();
			} catch {
				/* ignore */
			}
		}
		this.sseClients.clear();
		if (this.wroteAdminTokenPath) {
			try {
				if (fs.existsSync(this.wroteAdminTokenPath)) {
					fs.unlinkSync(this.wroteAdminTokenPath);
				}
			} catch {
				/* ignore */
			}
			this.wroteAdminTokenPath = null;
		}
		if (this.servers.length === 0) {
			return;
		}
		const toClose = this.servers;
		this.servers = [];
		this.listeningUrls = [];
		this.boundPort = 0;
		await Promise.all(
			toClose.map(
				(entry) =>
					new Promise<void>((resolve) => {
						entry.server.close(() => resolve());
					}),
			),
		);
	}
}
