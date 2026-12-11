import * as http from 'http';
import * as https from 'https';
import { execFile } from 'child_process';
import { randomUUID } from 'crypto';
import type { CoreConfig } from './config';
import type {
	DecidingAuthority,
	NotificationPolicyConfig,
	NotificationProfile,
	RequestRecipient,
} from './policyConfig';
import type { StateStore, StoredNotification } from './stateStore';

export type NotificationKind =
	| 'quota_warning'
	| 'quota_critical'
	| 'quota_exhausted'
	| 'predictive_exhaustion'
	| 'session_completed'
	| 'mission_completed'
	| 'session_error'
	| 'unrecoverable_blocker'
	| 'intervention_required'
	| 'internal_decision'
	| 'lock_conflict'
	| 'unprotected_file_edit';

export type NotificationSeverity = StoredNotification['severity'];

const SEVERITY_RANK: Record<NotificationSeverity, number> = {
	info: 0,
	warning: 1,
	error: 2,
	critical: 3,
};

/** Returns numeric rank for comparing notification severities. */
export function severityRank(severity: NotificationSeverity): number {
	return SEVERITY_RANK[severity] ?? 0;
}

export interface NotificationDeliveryDecision {
	storeInActivityLog: boolean;
	emitToSse: boolean;
	deliverToUser: boolean;
	deliverIntrusive: boolean;
	profile: NotificationProfile;
	reason: string;
}

/**
 * Evaluates hierarchical notification routing & profile rules (`autonomous` | `balanced` | `debug`).
 * HARD INVARIANT: Any request addressed to `'orchestrator'` or `'agent'` (not `'human'`) NEVER
 * triggers user-facing desktop, ntfy, or Android push alerts under any profile.
 */
export function evaluateNotificationDelivery(
	n: {
		kind: string;
		severity: NotificationSeverity;
		recipient?: RequestRecipient;
		decidingAuthority?: DecidingAuthority;
		unrecoverable?: boolean;
		isSubtask?: boolean;
		payload?: Record<string, unknown>;
	},
	cfg: CoreConfig,
	policy?: Partial<NotificationPolicyConfig>,
	now = Date.now(),
): NotificationDeliveryDecision {
	const recipient: RequestRecipient =
		n.recipient ??
		((n.payload?.recipient as RequestRecipient | undefined) ?? 'human');
	const decidingAuthority: DecidingAuthority =
		n.decidingAuthority ??
		((n.payload?.decidingAuthority as DecidingAuthority | undefined) ?? 'human');
	const profile: NotificationProfile = policy?.profile ?? cfg.notificationProfile ?? 'balanced';
	const suppressInternal = policy?.suppressInternalAgentRequests ?? true;
	const notifyOnMissionComplete = policy?.notifyOnMissionComplete ?? true;
	const isSubtask = Boolean(n.isSubtask ?? n.payload?.isSubtask);
	const isUnrecoverable = Boolean(n.unrecoverable ?? n.payload?.unrecoverable);

	// 1. HARD INVARIANT: Requests destined exclusively for orchestrators or agents NEVER notify the human user.
	if (recipient !== 'human') {
		if (profile === 'debug' && !suppressInternal) {
			return {
				storeInActivityLog: true,
				emitToSse: true,
				deliverToUser: false,
				deliverIntrusive: false,
				profile,
				reason: `Internal ${recipient} request logged for debug inspection (non-intrusive)`,
			};
		}
		return {
			storeInActivityLog: profile === 'debug',
			emitToSse: profile === 'debug',
			deliverToUser: false,
			deliverIntrusive: false,
			profile,
			reason: `Suppressed user notification: request recipient is '${recipient}', not 'human'`,
		};
	}

	// Internal decision records are audit-only (never user alerts)
	if (n.kind === 'internal_decision') {
		return {
			storeInActivityLog: profile === 'debug',
			emitToSse: profile === 'debug',
			deliverToUser: false,
			deliverIntrusive: false,
			profile,
			reason: 'Internal decision recorded in audit history without notifying user',
		};
	}

	const quiet = isWithinQuietHours(cfg.quietHoursStart, cfg.quietHoursEnd, new Date(now).getHours());
	const isIndispensableHumanDecision =
		n.kind === 'intervention_required' && decidingAuthority === 'human';
	const isUnrecoverableBlocker =
		n.kind === 'unrecoverable_blocker' || (n.kind === 'session_error' && isUnrecoverable);
	const isCriticalEvent = n.severity === 'critical' || n.kind === 'quota_exhausted';
	const isMissionDone = n.kind === 'mission_completed' && notifyOnMissionComplete;

	// 2. AUTONOMOUS PROFILE: notify ONLY indispensable human decisions, unrecoverable blockers, critical events & mission completion.
	if (profile === 'autonomous') {
		if (isIndispensableHumanDecision || isUnrecoverableBlocker || isCriticalEvent) {
			return {
				storeInActivityLog: true,
				emitToSse: true,
				deliverToUser: true,
				deliverIntrusive: true,
				profile,
				reason: 'Autonomous profile: indispensable human decision, unrecoverable blocker, or critical event',
			};
		}
		if (isMissionDone) {
			return {
				storeInActivityLog: true,
				emitToSse: true,
				deliverToUser: true,
				deliverIntrusive: !quiet,
				profile,
				reason: 'Autonomous profile: mission completion summary',
			};
		}
		// Everything else (subtask completions, transient errors, lock conflicts, routine warnings) stays silent
		return {
			storeInActivityLog: true,
			emitToSse: true,
			deliverToUser: false,
			deliverIntrusive: false,
			profile,
			reason: `Autonomous profile suppressed non-critical event '${n.kind}'`,
		};
	}

	// 3. BALANCED PROFILE: standard supervision (suppresses subtask chatter, low-confidence edits, routine warnings)
	if (profile === 'balanced') {
		if (
			isSubtask &&
			(n.kind === 'session_completed' || n.kind === 'session_error') &&
			!isUnrecoverable
		) {
			return {
				storeInActivityLog: true,
				emitToSse: true,
				deliverToUser: false,
				deliverIntrusive: false,
				profile,
				reason: 'Balanced profile suppressed sub-task chatter',
			};
		}
		if (
			n.kind === 'unprotected_file_edit' ||
			n.kind === 'quota_warning' ||
			n.kind === 'predictive_exhaustion' ||
			n.kind === 'session_completed'
		) {
			return {
				storeInActivityLog: true,
				emitToSse: true,
				deliverToUser: false,
				deliverIntrusive: false,
				profile,
				reason: `Balanced profile keeps '${n.kind}' in Activity Log only`,
			};
		}
		if (isMissionDone) {
			return {
				storeInActivityLog: true,
				emitToSse: true,
				deliverToUser: true,
				deliverIntrusive: !quiet,
				profile,
				reason: 'Balanced profile: mission completed',
			};
		}
		if (quiet && !isIndispensableHumanDecision && !isUnrecoverableBlocker && n.severity !== 'critical') {
			return {
				storeInActivityLog: true,
				emitToSse: true,
				deliverToUser: false,
				deliverIntrusive: false,
				profile,
				reason: 'Suppressed during quiet hours',
			};
		}
		const minSev = cfg.minimumNotificationSeverity ?? 'warning';
		if (severityRank(n.severity) < severityRank(minSev)) {
			return {
				storeInActivityLog: true,
				emitToSse: true,
				deliverToUser: false,
				deliverIntrusive: false,
				profile,
				reason: `Below minimumNotificationSeverity (${minSev})`,
			};
		}
		const intrusive =
			isIndispensableHumanDecision ||
			isUnrecoverableBlocker ||
			n.kind === 'lock_conflict' ||
			n.kind === 'quota_exhausted' ||
			n.kind === 'quota_critical' ||
			n.kind === 'session_error' ||
			n.severity === 'critical';
		return {
			storeInActivityLog: true,
			emitToSse: true,
			deliverToUser: intrusive,
			deliverIntrusive: intrusive,
			profile,
			reason: intrusive ? 'Balanced profile: actionable user alert' : 'Balanced profile: informational',
		};
	}

	// 4. DEBUG PROFILE: records everything for diagnostics, still avoids intrusive popups during quiet hours for info events
	const debugIntrusive =
		!quiet &&
		(isIndispensableHumanDecision ||
			isUnrecoverableBlocker ||
			isMissionDone ||
			severityRank(n.severity) >= severityRank(cfg.minimumNotificationSeverity ?? 'warning'));
	return {
		storeInActivityLog: true,
		emitToSse: true,
		deliverToUser: true,
		deliverIntrusive: debugIntrusive || isIndispensableHumanDecision || n.severity === 'critical',
		profile,
		reason: 'Debug profile: full diagnostic visibility',
	};
}

/**
 * Backward-compatible helper delegating to `evaluateNotificationDelivery()`.
 */
export function shouldTriggerIntrusiveAlert(
	n: {
		kind: string;
		severity: NotificationSeverity;
		recipient?: RequestRecipient;
		decidingAuthority?: DecidingAuthority;
		payload?: Record<string, unknown>;
	},
	cfg: CoreConfig,
	now = Date.now(),
	policy?: Partial<NotificationPolicyConfig>,
): boolean {
	return evaluateNotificationDelivery(n, cfg, policy, now).deliverIntrusive;
}

export interface EmitNotificationInput {
	kind: NotificationKind;
	severity: NotificationSeverity;
	title: string;
	message: string;
	dedupKey?: string;
	cooldownMs?: number;
	recipient?: RequestRecipient;
	decidingAuthority?: DecidingAuthority;
	escalationDepth?: number;
	unrecoverable?: boolean;
	isSubtask?: boolean;
	profileOverride?: NotificationProfile;
	payload?: Record<string, unknown>;
}

export type NotificationSink = (notification: StoredNotification) => void | Promise<void>;

export function isWithinQuietHours(
	startHour: number | null,
	endHour: number | null,
	currentHour = new Date().getHours(),
): boolean {
	if (startHour === null || endHour === null) {
		return false;
	}
	if (startHour === endHour) {
		return false;
	}
	if (startHour < endHour) {
		return currentHour >= startHour && currentHour < endHour;
	}
	// Overnight wrap (e.g., 22 to 7)
	return currentHour >= startHour || currentHour < endHour;
}

export class NotificationHub {
	private memNotifications: StoredNotification[] = [];
	private lastByDedup = new Map<string, number>();
	private sinks: NotificationSink[] = [];

	constructor(
		private readonly getConfig: () => CoreConfig,
		private readonly store?: StateStore,
		private readonly getNotificationPolicy?: () => Partial<NotificationPolicyConfig> | undefined,
	) {
		if (this.store) {
			this.memNotifications = this.store.listNotifications(100);
		}
	}

	addSink(sink: NotificationSink): () => void {
		this.sinks.push(sink);
		return () => {
			this.sinks = this.sinks.filter((s) => s !== sink);
		};
	}

	list(limit = 50): StoredNotification[] {
		if (this.store) {
			return this.store.listNotifications(limit);
		}
		return this.memNotifications.slice(0, limit);
	}

	acknowledge(id: string): boolean {
		if (this.store) {
			return this.store.ackNotification(id);
		}
		const target = this.memNotifications.find((n) => n.id === id);
		if (!target) {
			return false;
		}
		target.acked = true;
		return true;
	}

	/** Marks all notifications in the activity log as acknowledged. */
	acknowledgeAll(): number {
		if (this.store) {
			return this.store.ackAllNotifications();
		}
		let count = 0;
		for (const n of this.memNotifications) {
			if (!n.acked) {
				n.acked = true;
				count++;
			}
		}
		return count;
	}

	/**
	 * Refreshes an existing active alert in-place (updating its message, payload, updatedAt, updateCount)
	 * WITHOUT emitting a duplicate intrusive desktop/ntfy/Android notification.
	 */
	refreshByDedupKey(
		dedupKey: string,
		updates: { title?: string; message?: string; payload?: Record<string, unknown> },
		now = Date.now(),
	): StoredNotification | null {
		if (!dedupKey) {
			return null;
		}
		if (this.store) {
			return this.store.updateNotificationByDedupKey(dedupKey, updates);
		}
		const target = this.memNotifications.find((n) => n.dedupKey === dedupKey && !n.resolvedAt);
		if (!target) {
			return null;
		}
		if (updates.title !== undefined) {
			target.title = updates.title;
		}
		if (updates.message !== undefined) {
			target.message = updates.message;
		}
		if (updates.payload !== undefined) {
			target.payload = { ...(target.payload ?? {}), ...updates.payload };
		}
		target.updatedAt = now;
		target.updateCount = (target.updateCount ?? 1) + 1;
		return target;
	}

	/** Marks an active alert matching `dedupKey` as resolved (preserving full history without noisy push). */
	resolveByDedupKey(
		dedupKey: string,
		resolvedMessage?: string,
		now = Date.now(),
	): StoredNotification | null {
		if (!dedupKey) {
			return null;
		}
		this.lastByDedup.delete(dedupKey);
		if (this.store) {
			return this.store.updateNotificationByDedupKey(dedupKey, {
				message: resolvedMessage,
				resolvedAt: now,
			});
		}
		const target = this.memNotifications.find((n) => n.dedupKey === dedupKey && !n.resolvedAt);
		if (!target) {
			return null;
		}
		if (resolvedMessage) {
			target.message = resolvedMessage;
		}
		target.resolvedAt = now;
		target.updatedAt = now;
		return target;
	}

	async emit(input: EmitNotificationInput, now = Date.now()): Promise<StoredNotification | null> {
		const cfg = this.getConfig();
		const pol = {
			...(this.getNotificationPolicy?.() ?? {}),
			...(input.profileOverride ? { profile: input.profileOverride } : {}),
		};
		const recipient: RequestRecipient = input.recipient ?? 'human';
		const decidingAuthority: DecidingAuthority = input.decidingAuthority ?? 'human';

		const delivery = evaluateNotificationDelivery(
			{
				kind: input.kind,
				severity: input.severity,
				recipient,
				decidingAuthority,
				unrecoverable: input.unrecoverable,
				isSubtask: input.isSubtask,
				payload: input.payload,
			},
			cfg,
			pol,
			now,
		);

		// If not even eligible for Activity Log (e.g. orchestrator/agent internal request outside debug), drop silently
		if (!delivery.storeInActivityLog && !delivery.emitToSse) {
			return null;
		}

		const configuredCooldownMs = Math.max(1, cfg.notificationCooldownMinutes ?? 15) * 60 * 1000;
		const cooldown = input.cooldownMs ?? (input.kind === 'intervention_required' ? 5000 : configuredCooldownMs);
		if (input.dedupKey) {
			const prev = this.lastByDedup.get(input.dedupKey);
			if (prev !== undefined && now - prev < cooldown) {
				return null;
			}
			this.lastByDedup.set(input.dedupKey, now);
		}

		const notification: StoredNotification = {
			id: randomUUID(),
			kind: input.kind,
			severity: input.severity,
			title: input.title,
			message: input.message,
			dedupKey: input.dedupKey,
			createdAt: now,
			acked: false,
			payload: {
				...(input.payload ?? {}),
				recipient,
				decidingAuthority,
				escalationDepth: input.escalationDepth ?? 0,
				profile: delivery.profile,
				deliverToUser: delivery.deliverToUser,
				deliverIntrusive: delivery.deliverIntrusive,
			},
		};

		if (delivery.storeInActivityLog) {
			if (this.store) {
				this.store.addNotification(notification);
			} else {
				this.memNotifications.unshift(notification);
				if (this.memNotifications.length > 200) {
					this.memNotifications = this.memNotifications.slice(0, 200);
				}
			}
		}

		if (delivery.emitToSse) {
			for (const sink of this.sinks) {
				try {
					await sink(notification);
				} catch {
					/* isolate sink failures */
				}
			}
		}

		// Dispatch OS Desktop & ntfy push ONLY when delivery policy explicitly allows intrusive user alerts
		if (delivery.deliverIntrusive && recipient === 'human') {
			const canDispatchOs = !this.store || this.store.claimIntrusiveDispatch(`os:${notification.dedupKey || notification.id}`);
			if (canDispatchOs) {
				if (cfg.desktopNotifications && pol.desktop !== false) {
					this.sendDesktopNotification(notification);
				}
				if (cfg.ntfyUrl && cfg.ntfyTopic && pol.ntfy !== false) {
					void this.sendNtfyPush(cfg.ntfyUrl, cfg.ntfyTopic, notification);
				}
			}
		}

		return notification;
	}

	private sendDesktopNotification(n: StoredNotification): void {
		const title = `ASK: ${n.title}`;
		const msg = n.message;

		if (process.platform === 'linux') {
			execFile('notify-send', [title, msg], { timeout: 3000 }, () => {});
			return;
		}
		if (process.platform === 'darwin') {
			const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
			execFile(
				'osascript',
				['-e', `display notification "${esc(msg)}" with title "${esc(title)}"`],
				{ timeout: 3000 },
				() => {},
			);
			return;
		}
		if (
			process.platform === 'win32' &&
			(n.severity === 'critical' || n.severity === 'error' || n.kind === 'mission_completed')
		) {
			const safeTitle = title.replace(/'/g, "''");
			const safeMsg = msg.replace(/'/g, "''");
			const psScript = [
				'[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
				'$xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)',
				"$nodes = $xml.GetElementsByTagName('text')",
				`$nodes.Item(0).AppendChild($xml.CreateTextNode('${safeTitle}')) | Out-Null`,
				`$nodes.Item(1).AppendChild($xml.CreateTextNode('${safeMsg}')) | Out-Null`,
				"$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)",
				"[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('ASK').Show($toast)",
			].join('; ');
			execFile(
				'powershell.exe',
				['-NoProfile', '-NonInteractive', '-Command', psScript],
				{ timeout: 4000 },
				() => {},
			);
		}
	}

	private sendNtfyPush(baseUrl: string, topic: string, n: StoredNotification): Promise<void> {
		return new Promise((resolve) => {
			try {
				const url = new URL(`${baseUrl.replace(/\/$/, '')}/${encodeURIComponent(topic)}`);
				const transport = url.protocol === 'https:' ? https : http;
				const priority =
					n.severity === 'critical' ? 'urgent' : n.severity === 'error' ? 'high' : 'default';
				const req = transport.request(
					url,
					{
						method: 'POST',
						headers: {
							Title: `ASK: ${n.title}`,
							Priority: priority,
							Tags: n.kind,
							'Content-Type': 'text/plain; charset=utf-8',
						},
					},
					() => resolve(),
				);
				req.on('error', () => resolve());
				req.setTimeout(4000, () => {
					req.destroy();
					resolve();
				});
				req.write(n.message);
				req.end();
			} catch {
				resolve();
			}
		});
	}
}
