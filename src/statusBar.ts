import * as vscode from 'vscode';
import { CombinedUsageData, QuotaBucket, CostBucket } from './types';

type StatusBarMode = '5h' | '7d' | 'both';
type ColorSource = '5h' | '7d' | 'max';

interface StatusBarConfig {
	mode: StatusBarMode;
	colorSource: ColorSource;
	warningThreshold: number;
	errorThreshold: number;
}

function readConfig(): StatusBarConfig {
	const cfg = vscode.workspace.getConfiguration('claude-usage-monitor');
	return {
		mode: cfg.get<StatusBarMode>('statusBar', '5h'),
		colorSource: cfg.get<ColorSource>('statusBarColorFrom', 'max'),
		warningThreshold: cfg.get<number>('warningThreshold', 60),
		errorThreshold: cfg.get<number>('errorThreshold', 80),
	};
}

function timeAgo(date: Date): string {
	const sec = Math.floor((Date.now() - date.getTime()) / 1000);
	if (sec < 60) { return 'just now'; }
	if (sec < 3600) { const m = Math.floor(sec / 60); return `${m}m ago`; }
	const h = Math.floor(sec / 3600);
	return `${h}h ago`;
}

function formatTimeRemaining(resetsAt: string): string {
	const ms = new Date(resetsAt).getTime() - Date.now();
	if (ms <= 0) { return 'resetting'; }
	const totalMin = Math.floor(ms / 60_000);
	const h = Math.floor(totalMin / 60);
	const m = totalMin % 60;
	if (h >= 24) {
		return new Date(resetsAt).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });
	}
	return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function utilizationColor(pct: number, warnT: number, errT: number): vscode.ThemeColor | undefined {
	if (pct >= errT) { return new vscode.ThemeColor('statusBarItem.errorBackground'); }
	if (pct >= warnT) { return new vscode.ThemeColor('statusBarItem.warningBackground'); }
	return undefined;
}

function pickColorPct(colorSource: ColorSource, fh: QuotaBucket, sd: QuotaBucket | null): number {
	switch (colorSource) {
		case '5h': return fh.utilization;
		case '7d': return sd ? sd.utilization : fh.utilization;
		case 'max': return sd ? Math.max(fh.utilization, sd.utilization) : fh.utilization;
	}
}

function formatTokens(tokens: number): string {
	if (tokens >= 1_000_000) { return `${(tokens / 1_000_000).toFixed(1)}M`; }
	if (tokens >= 1_000) { return `${(tokens / 1_000).toFixed(1)}K`; }
	return `${tokens}`;
}

export class StatusBarManager {
	private item: vscode.StatusBarItem;
	private lastCombined: CombinedUsageData | null = null;
	private configSub: vscode.Disposable;

	constructor() {
		this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
		this.item.command = 'claude-usage-monitor.showPopup';
		this.item.show();

		this.configSub = vscode.workspace.onDidChangeConfiguration((e) => {
			if (e.affectsConfiguration('claude-usage-monitor') && this.lastCombined) {
				this.update(this.lastCombined);
			}
		});
	}

	public update(combined: CombinedUsageData) {
		this.lastCombined = combined;
		const { claude, openCode, cumulativeTokens, cumulativeRequests, claudeError, openCodeError } = combined;
		const hasError = claudeError || openCodeError;

		const fh = claude?.fiveHour;
		const sd = claude?.sevenDay;
		const oc5h = openCode?.fiveHour;

		if (!fh && !openCode) {
			this.item.text = '$(claude-icon) No data';
			this.item.tooltip = 'No usage data available yet';
			this.item.backgroundColor = undefined;
			return;
		}

		const { mode, colorSource, warningThreshold, errorThreshold } = readConfig();

		const claudePct = fh ? fh.utilization : 0;
		const ocPct = oc5h ? oc5h.percentage : 0;
		const combinedPct = fh && oc5h ? (claudePct + ocPct) / 2 : claudePct || ocPct;

		let text = '$(claude-icon)';
		text += ` ${combinedPct.toFixed(0)}%`;

		if (fh && (mode === '5h' || mode === 'both')) {
			text += ` · ${formatTimeRemaining(fh.resetsAt)}`;
		}

		if (hasError) { text += ' $(warning)'; }
		this.item.text = text;

		const colorPct = combinedPct;
		this.item.backgroundColor = hasError
			? new vscode.ThemeColor('statusBarItem.warningBackground')
			: utilizationColor(colorPct, warningThreshold, errorThreshold);

		const bar = (p: number) => {
			const filled = Math.round(Math.min(p, 100) / 10);
			const color = p >= errorThreshold ? '🔴' : p >= warningThreshold ? '🟡' : '🟢';
			return `[${('█'.repeat(filled)).padEnd(10, '—')}] ${p.toFixed(0)}% ${color}`;
		};

		const costBar = (bucket: CostBucket) => {
			const p = bucket.percentage;
			const filled = Math.round(Math.min(p, 100) / 10);
			const color = p >= errorThreshold ? '🔴' : p >= warningThreshold ? '🟡' : '🟢';
			return `[${('█'.repeat(filled)).padEnd(10, '—')}] $${bucket.spent.toFixed(2)} / $${bucket.limit} ${color}`;
		};

		const lines: string[] = ['$(claude-icon) **Usage Monitor**', '---'];

		if (fh) {
			lines.push('**Claude Pro**', '');
			lines.push(`**5-Hour** \`${bar(fh.utilization)}\``, `↻ ${formatTimeRemaining(fh.resetsAt)}`);
			if (sd) { lines.push(`**7-Day** \`${bar(sd.utilization)}\``, `↻ ${formatTimeRemaining(sd.resetsAt)}`); }
			if (claude?.sevenDaySonnet) { lines.push(`**Sonnet** \`${bar(claude.sevenDaySonnet.utilization)}\``); }
			if (claude?.sevenDayOpus) { lines.push(`**Opus** \`${bar(claude.sevenDayOpus.utilization)}\``); }
		}

		if (openCode) {
			lines.push('', '---', '**OpenCode Go**', '');
			if (openCode.fiveHour) { lines.push(`**5-Hour** \`${costBar(openCode.fiveHour)}\``); }
			if (openCode.weekly) { lines.push(`**Weekly** \`${costBar(openCode.weekly)}\``); }
			if (openCode.monthly) { lines.push(`**Monthly** \`${costBar(openCode.monthly)}\``); }
			lines.push(`Requests: **${openCode.totalRequests}** · Tokens: **${formatTokens(cumulativeTokens)}**`);
		}

		if (fh && openCode) {
			lines.push('', '---', '**Combined**', '');
			lines.push(`Average quota: **${combinedPct.toFixed(0)}%**`);
			lines.push(`Total requests: **${cumulativeRequests}**`);
		}

		if (hasError) {
			lines.push('', `⚠️ *${claudeError ? 'Claude' : 'OpenCode'} poll failed — cached data shown*`);
		}

		lines.push(`\n---\n_Updated ${timeAgo(claude?.fetchedAt ?? openCode?.fetchedAt ?? new Date())} · Click to open panel_`);

		const md = new vscode.MarkdownString(lines.join('\n\n'));
		md.supportThemeIcons = true;
		this.item.tooltip = md;
	}

	public showInitializing() {
		this.item.text = '$(claude-icon) Connecting…';
		this.item.tooltip = 'Fetching usage data…';
		this.item.backgroundColor = undefined;
	}

	public showError(message: string) {
		this.item.text = '$(claude-icon) Error';
		this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
		this.item.tooltip = message;
	}

	public dispose() {
		this.item.dispose();
		this.configSub.dispose();
	}
}
