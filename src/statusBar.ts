import * as vscode from 'vscode';
import { readConfig, windowPreference, CONFIG_SECTION } from './config';
import { selectWindow, type QuotaWindow } from './providers/types';
import type { CombinedState, ProviderState } from './registry';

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

export function formatTimeRemaining(resetsAt: Date | null): string {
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
		return resetsAt.toLocaleString(undefined, {
			weekday: 'short',
			hour: 'numeric',
			minute: '2-digit',
		});
	}
	return h > 0 ? `${h}h ${m}m` : `${m}m`;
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
	routatic: 'OC',
};

export class StatusBarManager {
	private item: vscode.StatusBarItem;
	private lastCombined: CombinedState | null = null;
	private configSub: vscode.Disposable;

	constructor() {
		this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
		this.item.command = 'claude-usage-monitor.showPopup';
		this.item.show();
		this.configSub = vscode.workspace.onDidChangeConfiguration((e) => {
			if (e.affectsConfiguration(CONFIG_SECTION) && this.lastCombined) {
				this.update(this.lastCombined);
			}
		});
	}

	update(combined: CombinedState): void {
		this.lastCombined = combined;
		const cfg = readConfig();
		const { aggregate, providers } = combined;
		const active = providers.filter((p) => p.active && p.snapshot);
		const hasError = providers.some((p) => p.active && p.error);

		if (aggregate.percent === null) {
			const detectedButOff = providers.filter((p) => p.detected && !p.enabled);
			this.item.text = hasError ? '$(claude-icon) Error $(warning)' : '$(claude-icon) No data';
			this.item.backgroundColor = hasError
				? new vscode.ThemeColor('statusBarItem.warningBackground')
				: undefined;
			this.item.tooltip = this.buildTooltip(combined, cfg.warningThreshold, cfg.errorThreshold);
			if (!hasError && detectedButOff.length > 0) {
				this.item.text = '$(claude-icon) Off';
			}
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

		// Countdown of the soonest reset among the windows the user cares about.
		const soonest = this.soonestReset(active, cfg.mode);
		if (soonest) {
			text += ` · ${formatTimeRemaining(soonest)}`;
		}
		if (hasError) {
			text += ' $(warning)';
		}

		this.item.text = text;
		this.item.backgroundColor = hasError
			? new vscode.ThemeColor('statusBarItem.warningBackground')
			: utilizationColor(aggregate.percent, cfg.warningThreshold, cfg.errorThreshold);
		this.item.tooltip = this.buildTooltip(combined, cfg.warningThreshold, cfg.errorThreshold);
	}

	private soonestReset(active: ProviderState[], mode: '5h' | '7d' | 'both'): Date | null {
		const preference = mode === '7d' ? 'long' : 'short';
		let soonest: Date | null = null;
		for (const state of active) {
			const candidates: (QuotaWindow | null)[] =
				mode === 'both'
					? [
							selectWindow(state.snapshot!.windows, 'short'),
							selectWindow(state.snapshot!.windows, 'long'),
						]
					: [selectWindow(state.snapshot!.windows, preference)];
			for (const window of candidates) {
				if (window?.resetsAt && (!soonest || window.resetsAt < soonest)) {
					soonest = window.resetsAt;
				}
			}
		}
		return soonest;
	}

	private buildTooltip(
		combined: CombinedState,
		warnT: number,
		errT: number,
	): vscode.MarkdownString {
		const bar = (p: number, right: string) => {
			const filled = Math.round(Math.min(p, 100) / 10);
			const color = p >= errT ? '🔴' : p >= warnT ? '🟡' : '🟢';
			return `[${'█'.repeat(filled).padEnd(10, '—')}] ${right} ${color}`;
		};

		const lines: string[] = ['$(claude-icon) **Usage Monitor**', '---'];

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
				lines.push(`**${window.label}** \`${bar(window.percent, right)}\``);
				if (window.resetsAt) {
					lines.push(`↻ ${formatTimeRemaining(window.resetsAt)}`);
				}
			}
			if (state.error) {
				lines.push(`⚠️ _${state.error}_`);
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

	dispose(): void {
		this.item.dispose();
		this.configSub.dispose();
	}
}

export { windowPreference };
