import * as vscode from 'vscode';
import { readConfig, windowPreference, CONFIG_SECTION } from './config';
import { deriveSessionIndicator, type AgentSession } from './core/agentCoordinator';
import type { ResourceLock } from './core/lockEngine';
import { selectWindow, type QuotaWindow } from './providers/types';
import type { CombinedState, ProviderState } from './registry';

export interface SupervisionSummary {
	agents: AgentSession[];
	locks: ResourceLock[];
	unreadNotifications: number;
	daemonUrl?: string | null;
	activeMissions?: number;
	pendingMissionApprovals?: number;
}

function timeAgo(date: Date): string {
	const sec = Math.floor((Date.now() - date.getTime()) / 1000);
	if (sec < 60) {
		return 'just now';
	}
	if (sec < 3600) {
		return `${Math.floor(sec / 60)}m ago`;
	}
	return `${Math.floor(sec / 3600)}h ago`;
}

export function formatTimeRemaining(
	resetsAt: Date | null,
	clockFormat: 'auto' | '12h' | '24h' = 'auto',
): string {
	if (!resetsAt) {
		return 'unknown';
	}
	const ms = resetsAt.getTime() - Date.now();
	if (ms <= 0) {
		return 'resetting';
	}
	const totalMin = Math.floor(ms / 60000);
	const h = Math.floor(totalMin / 60);
	const m = totalMin % 60;
	if (h >= 24) {
		const hour12 = clockFormat === '12h' ? true : clockFormat === '24h' ? false : undefined;
		return resetsAt.toLocaleString(undefined, {
			weekday: 'short',
			hour: 'numeric',
			minute: '2-digit',
			hour12,
		});
	}
	return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

/** Formats an exact localized date and time for reset hover tooltips. */
export function formatExactDateTime(
	date: Date | null,
	clockFormat: 'auto' | '12h' | '24h' = 'auto',
): string {
	if (!date || Number.isNaN(date.getTime())) {
		return 'unknown';
	}
	const hour12 = clockFormat === '12h' ? true : clockFormat === '24h' ? false : undefined;
	return date.toLocaleString(undefined, {
		weekday: 'short',
		year: 'numeric',
		month: 'short',
		day: 'numeric',
		hour: '2-digit',
		minute: '2-digit',
		second: '2-digit',
		hour12,
	});
}

export function formatTokens(tokens: number): string {
	if (tokens >= 1e9) {
		return `${(tokens / 1e9).toFixed(2)}B`;
	}
	if (tokens >= 1e6) {
		return `${(tokens / 1e6).toFixed(1)}M`;
	}
	if (tokens >= 1e3) {
		return `${(tokens / 1e3).toFixed(1)}K`;
	}
	return `${tokens}`;
}

function utilizationColor(pct: number, warnT: number, errT: number): vscode.ThemeColor | undefined {
	if (pct >= errT) {
		return new vscode.ThemeColor('statusBarItem.errorBackground');
	}
	if (pct >= warnT) {
		return new vscode.ThemeColor('statusBarItem.warningBackground');
	}
	return undefined;
}

/** Two-letter tag used when the bar shows each provider separately. */
const SHORT_TAG: Record<string, string> = {
	claude: 'CL',
	codex: 'CX',
	antigravity: 'AG',
	routatic: 'OC',
	copilot: 'CP',
	direct: 'AP',
};

export class StatusBarManager {
	private item: vscode.StatusBarItem;
	private lastCombined: CombinedState | null = null;
	private lastSupervision: SupervisionSummary = { agents: [], locks: [], unreadNotifications: 0 };
	private configSub: vscode.Disposable;

	constructor() {
		this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
		this.item.command = 'ask.showPopup';
		this.item.show();
		this.configSub = vscode.workspace.onDidChangeConfiguration((e) => {
			if (e.affectsConfiguration(CONFIG_SECTION) && this.lastCombined) {
				this.update(this.lastCombined, this.lastSupervision);
			}
		});
	}

	update(combined: CombinedState, supervision?: SupervisionSummary): void {
		this.lastCombined = combined;
		if (supervision) {
			this.lastSupervision = supervision;
		}
		const sup = this.lastSupervision;
		const cfg = readConfig();
		const { aggregate, providers } = combined;
		const active = providers.filter((p) => p.active && p.snapshot);
		const hasError = providers.some((p) => p.active && p.error);
		const activeAgents = sup.agents.filter(
			(a) => a.status !== 'completed' && a.status !== 'stopped' && a.status !== 'disconnected',
		);
		const waitingApprovals =
			activeAgents.filter((a) => deriveSessionIndicator(a).indicator === 'waiting_input').length +
			(sup.pendingMissionApprovals ?? 0);
		const activeMissions = sup.activeMissions ?? 0;
		const unreadCompletions = sup.agents.filter(
			(a) => deriveSessionIndicator(a).indicator === 'completed_unread',
		).length;

		if (aggregate.percent === null) {
			const detectedButOff = providers.filter((p) => p.detected && !p.enabled);
			let emptyText = hasError ? '$(claude-icon) Error $(warning)' : '$(claude-icon) No data';
			if (!hasError && detectedButOff.length > 0) {
				emptyText = '$(claude-icon) Off';
			}
			if (activeMissions > 0) {
				emptyText += ` · $(rocket)${activeMissions}`;
			}
			if (sup.locks.length > 0) {
				emptyText += ` · $(lock)${sup.locks.length}`;
			}
			if (activeAgents.length > 0) {
				emptyText += ` · $(hubot)${activeAgents.length}`;
			}
			if (waitingApprovals > 0) {
				emptyText += ` $(bell-dot)${waitingApprovals}`;
			}
			if (unreadCompletions > 0) {
				emptyText += ` $(check)${unreadCompletions}`;
			}
			this.item.text = emptyText;
			this.item.backgroundColor =
				waitingApprovals > 0 || hasError
					? new vscode.ThemeColor('statusBarItem.warningBackground')
					: undefined;
			this.item.tooltip = this.buildTooltip(
				combined,
				cfg.warningThreshold,
				cfg.errorThreshold,
				cfg.clockFormat,
				sup,
			);
			return;
		}

		let text: string;
		if (cfg.aggregate === 'perProvider') {
			text =
				'$(claude-icon) ' +
				aggregate.contributors
					.map((c) => `${SHORT_TAG[c.id] ?? c.id} ${c.percent.toFixed(0)}%`)
					.join(' · ');
		} else {
			text = `$(claude-icon) ${aggregate.percent.toFixed(0)}%`;
			if (aggregate.contributors.length > 1) {
				text += ` (${aggregate.contributors.length})`;
			}
		}

		const soonest = this.soonestReset(active, cfg.mode);
		if (soonest) {
			text += ` · ${formatTimeRemaining(soonest, cfg.clockFormat)}`;
		}
		if (activeMissions > 0) {
			text += ` · $(rocket)${activeMissions}`;
		}
		if (activeAgents.length > 0) {
			text += ` · $(hubot)${activeAgents.length}`;
		}
		if (sup.locks.length > 0) {
			text += ` $(lock)${sup.locks.length}`;
		}
		if (waitingApprovals > 0) {
			text += ` $(bell-dot)${waitingApprovals}`;
		}
		if (unreadCompletions > 0) {
			text += ` $(check)${unreadCompletions}`;
		}
		if (hasError) {
			text += ' $(warning)';
		}

		const colorPercent =
			cfg.aggregate === 'perProvider' && aggregate.contributors.length > 0
				? Math.max(...aggregate.contributors.map((c) => c.percent))
				: (aggregate.percent ?? 0);

		this.item.text = text;
		this.item.backgroundColor =
			waitingApprovals > 0 || hasError
				? new vscode.ThemeColor('statusBarItem.warningBackground')
				: utilizationColor(colorPercent, cfg.warningThreshold, cfg.errorThreshold);
		this.item.tooltip = this.buildTooltip(
			combined,
			cfg.warningThreshold,
			cfg.errorThreshold,
			cfg.clockFormat,
			sup,
		);
	}

	private soonestReset(active: ProviderState[], mode: '5h' | '7d' | 'both'): Date | null {
		const preference = mode === '7d' ? 'long' : 'short';
		const now = Date.now();
		let soonestFuture: Date | null = null;
		let mostRecentPast: Date | null = null;

		for (const state of active) {
			const candidates: (QuotaWindow | null)[] =
				mode === 'both'
					? [
							selectWindow(state.snapshot!.windows, 'short'),
							selectWindow(state.snapshot!.windows, 'long'),
						]
					: [selectWindow(state.snapshot!.windows, preference)];
			for (const window of candidates) {
				if (!window?.resetsAt) {
					continue;
				}
				const t = window.resetsAt.getTime();
				if (t > now) {
					if (!soonestFuture || window.resetsAt < soonestFuture) {
						soonestFuture = window.resetsAt;
					}
				} else {
					if (!mostRecentPast || window.resetsAt > mostRecentPast) {
						mostRecentPast = window.resetsAt;
					}
				}
			}
		}
		return soonestFuture ?? mostRecentPast;
	}

	private buildTooltip(
		combined: CombinedState,
		warnT: number,
		errT: number,
		clockFormat: 'auto' | '12h' | '24h' = 'auto',
		sup: SupervisionSummary = { agents: [], locks: [], unreadNotifications: 0 },
	): vscode.MarkdownString {
		const bar = (p: number, right: string) => {
			const filled = Math.round(Math.min(p, 100) / 10);
			const color = p >= errT ? '🔴' : p >= warnT ? '🟡' : '🟢';
			return `[${'█'.repeat(filled).padEnd(10, '—')}] ${right} ${color}`;
		};

		const lines: string[] = ['$(claude-icon) **ASK — Agent Supervision Kernel**', '---'];

		for (const state of combined.providers) {
			if (!state.detected) {
				continue;
			}
			if (!state.enabled) {
				lines.push(`**${state.label}** — _disabled_`);
				continue;
			}
			if (!state.snapshot) {
				lines.push(`**${state.label}** — ${state.error ? '⚠️ ' + state.error : 'no data yet'}`);
				continue;
			}
			const plan = state.snapshot.plan ? ` · ${state.snapshot.plan}` : '';
			lines.push(`**${state.label}**${plan}`, '');
			for (const window of state.snapshot.windows) {
				if (window.secondary) {
					continue;
				}
				const right = window.detail ?? `${window.percent.toFixed(0)}%`;
				const rateNote =
					window.burnRatePerHour && window.burnRatePerHour > 0
						? ` · ${window.burnRatePerHour.toFixed(1)}%/h`
						: '';
				lines.push(`**${window.label}** \`${bar(window.percent, right)}\`${rateNote}`);
				if (window.resetsAt) {
					const exhaustWarn = window.willExhaustBeforeReset ? ' ⚠️ _may exhaust before reset_' : '';
					const exactReset = formatExactDateTime(window.resetsAt, clockFormat);
					lines.push(
						`↻ ${formatTimeRemaining(window.resetsAt, clockFormat)} _(${exactReset})_${exhaustWarn}`,
					);
				}
			}
			if (state.error) {
				lines.push(`⚠️ _${state.error}_`);
			}
			lines.push('---');
		}

		const activeAgents = sup.agents.filter(
			(a) => a.status !== 'completed' && a.status !== 'stopped' && a.status !== 'disconnected',
		);
		const unreadCompleted = sup.agents.filter(
			(a) => deriveSessionIndicator(a).indicator === 'completed_unread',
		);
		if (activeAgents.length > 0 || unreadCompleted.length > 0 || sup.locks.length > 0) {
			lines.push(
				`**Supervision** · ${activeAgents.length} active · ${unreadCompleted.length} unread completion(s) · ${sup.locks.length} lock(s)`,
			);
			for (const a of activeAgents.slice(0, 4)) {
				const meta = deriveSessionIndicator(a);
				lines.push(`- **${a.name}** (${meta.label} · _${meta.confidence}_): _${a.currentTask}_`);
			}
			for (const a of unreadCompleted.slice(0, 3)) {
				lines.push(`- ✅ **${a.name}** (Completed · Unread): _${a.stepProgress || a.currentTask}_`);
			}
			for (const l of sup.locks.slice(0, 4)) {
				lines.push(`- 🔒 \`${l.path}\` by **${l.agentName}** (#${l.fencingToken})`);
			}
			lines.push('---');
		}

		const notDetected = combined.providers.filter((p) => !p.detected);
		if (notDetected.length > 0) {
			lines.push(`_Not detected: ${notDetected.map((p) => p.label).join(', ')}_`);
		}

		const agg = combined.aggregate;
		if (agg.percent !== null && agg.contributors.length > 1) {
			const verb = agg.mode === 'max' ? 'Highest' : 'Average';
			lines.push(
				`**Combined** · ${verb} across ${agg.contributors.length} providers: **${agg.percent.toFixed(0)}%**`,
				agg.contributors.map((c) => `${c.label} ${c.percent.toFixed(0)}%`).join(' · '),
			);
		}
		if (combined.cumulativeTokens > 0) {
			lines.push(`Tokens: **${formatTokens(combined.cumulativeTokens)}**`);
		}
		if (sup.daemonUrl) {
			lines.push(`Daemon: \`${sup.daemonUrl}\` · Alerts: **${sup.unreadNotifications}** unread`);
		}

		lines.push(
			`\n---\n_Updated ${combined.fetchedAt ? timeAgo(combined.fetchedAt) : 'never'} · Click to open panel_`,
		);

		const md = new vscode.MarkdownString(lines.join('\n\n'));
		md.supportThemeIcons = true;
		return md;
	}

	showInitializing(): void {
		this.item.text = '$(claude-icon) Connecting…';
		this.item.tooltip = 'Fetching usage data…';
		this.item.backgroundColor = undefined;
	}

	showError(message: string): void {
		this.item.text = '$(claude-icon) Error';
		this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
		this.item.tooltip = message;
	}

	getText(): string {
		return this.item.text;
	}

	getTooltip(): string {
		if (typeof this.item.tooltip === 'string') {
			return this.item.tooltip;
		}
		return this.item.tooltip?.value ?? '';
	}

	getBackgroundColor(): string | undefined {
		const bg = this.item.backgroundColor as { id?: string } | undefined;
		return bg?.id;
	}

	dispose(): void {
		this.item.dispose();
		this.configSub.dispose();
	}
}

export { windowPreference };
