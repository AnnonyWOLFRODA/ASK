import * as http from 'http';
import * as https from 'https';
import { execFile } from 'child_process';
import { randomUUID } from 'crypto';
import type { CoreConfig } from './config';
import type { StateStore, StoredNotification } from './stateStore';

export type NotificationKind =
	| 'quota_warning'
	| 'quota_critical'
	| 'quota_exhausted'
	| 'predictive_exhaustion'
	| 'session_completed'
	| 'session_error'
	| 'intervention_required'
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

/**
 * Determines whether a notification should raise an intrusive desktop or IDE popup.
 * Low-confidence observations and routine warnings stay in the Activity Log.
 */
export function shouldTriggerIntrusiveAlert(
	n: { kind: string; severity: NotificationSeverity },
	cfg: CoreConfig,
	now = Date.now(),
): boolean {
	if (
		n.kind === 'unprotected_file_edit' ||
		n.kind === 'quota_warning' ||
		n.kind === 'predictive_exhaustion' ||
		n.kind === 'session_completed'
	) {
		return false;
	}
	const quiet = isWithinQuietHours(cfg.quietHoursStart, cfg.quietHoursEnd, new Date(now).getHours());
	if (quiet && n.kind !== 'intervention_required' && n.severity !== 'critical') {
		return false;
	}
	const minSev = cfg.minimumNotificationSeverity ?? 'warning';
	if (severityRank(n.severity) < severityRank(minSev)) {
		return false;
	}
	return (
		n.kind === 'intervention_required' ||
		n.kind === 'lock_conflict' ||
		n.kind === 'quota_exhausted' ||
		n.kind === 'quota_critical' ||
		n.kind === 'session_error' ||
		n.severity === 'critical'
	);
}

export interface EmitNotificationInput {
	kind: NotificationKind;
	severity: NotificationSeverity;
	title: string;
	message: string;
	dedupKey?: string;
	cooldownMs?: number;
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

	async emit(input: EmitNotificationInput, now = Date.now()): Promise<StoredNotification | null> {
		const cfg = this.getConfig();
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
			payload: input.payload,
		};

		if (this.store) {
			this.store.addNotification(notification);
		} else {
			this.memNotifications.unshift(notification);
			if (this.memNotifications.length > 200) {
				this.memNotifications = this.memNotifications.slice(0, 200);
			}
		}

		for (const sink of this.sinks) {
			try {
				await sink(notification);
			} catch {
				/* isolate sink failures */
			}
		}

		// Suppress desktop/push popups for low-confidence observations, routine warnings, or quiet hours
		if (shouldTriggerIntrusiveAlert(notification, cfg, now)) {
			const canDispatchOs = !this.store || this.store.claimIntrusiveDispatch(`os:${notification.dedupKey || notification.id}`);
			if (canDispatchOs) {
				if (cfg.desktopNotifications) {
					this.sendDesktopNotification(notification);
				}
				if (cfg.ntfyUrl && cfg.ntfyTopic) {
					void this.sendNtfyPush(cfg.ntfyUrl, cfg.ntfyTopic, notification);
				}
			}
		}

		return notification;
	}

	private sendDesktopNotification(n: StoredNotification): void {
		const title = `COCRUTV: ${n.title}`;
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
		// On Windows, keep desktop notifications non-blocking via PowerShell Toast only when critical/error/warning
		// and avoid spawning noisy windows.
		if (process.platform === 'win32' && (n.severity === 'critical' || n.severity === 'error')) {
			const safeTitle = title.replace(/'/g, "''");
			const safeMsg = msg.replace(/'/g, "''");
			const psScript = [
				'[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
				'$xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)',
				"$nodes = $xml.GetElementsByTagName('text')",
				`$nodes.Item(0).AppendChild($xml.CreateTextNode('${safeTitle}')) | Out-Null`,
				`$nodes.Item(1).AppendChild($xml.CreateTextNode('${safeMsg}')) | Out-Null`,
				"$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)",
				"[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('COCRUTV').Show($toast)",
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
							Title: n.title,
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
