import * as vscode from "vscode";
import { CombinedUsageData, QuotaBucket, CostBucket, ModelMapping } from "./types";

function timeAgo(date: Date): string {
	const sec = Math.floor((Date.now() - date.getTime()) / 1000);
	if (sec < 60) { return "just now"; }
	if (sec < 3600) { const m = Math.floor(sec / 60); return `${m}m ago`; }
	const h = Math.floor(sec / 3600);
	return `${h}h ago`;
}

function formatTimeRemaining(resetsAt: string): string {
	const ms = new Date(resetsAt).getTime() - Date.now();
	if (ms <= 0) { return "resetting now"; }
	const totalMin = Math.floor(ms / 60_000);
	const h = Math.floor(totalMin / 60);
	const m = totalMin % 60;
	if (h >= 24) { return new Date(resetsAt).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' }); }
	return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function formatTokens(tokens: number): string {
	if (tokens >= 1_000_000) { return `${(tokens / 1_000_000).toFixed(1)}M`; }
	if (tokens >= 1_000) { return `${(tokens / 1_000).toFixed(1)}K`; }
	return `${tokens}`;
}

function barColor(pct: number, warnT: number, errT: number): string {
	if (pct >= errT) { return "#ff6b6b"; }
	if (pct >= warnT) { return "#ffd93d"; }
	return "#51cf66";
}

function bucketRow(label: string, bucket: QuotaBucket, warnT: number, errT: number): string {
	const pct = bucket.utilization;
	const color = barColor(pct, warnT, errT);
	const timeLeft = formatTimeRemaining(bucket.resetsAt);
	return `
		<div class="bucket">
			<div class="bucket-header">
				<span class="bucket-label">${label}</span>
				<span class="bucket-pct" style="color:${color}">${pct.toFixed(1)}%</span>
			</div>
			<div class="progress"><div class="fill" style="width:${Math.min(pct, 100)}%;background:${color}"></div></div>
			<div class="bucket-meta"><span>↻ ${timeLeft}</span></div>
		</div>`;
}

function costBucketRow(label: string, bucket: CostBucket, warnT: number, errT: number): string {
	const pct = bucket.percentage;
	const color = barColor(pct, warnT, errT);
	return `
		<div class="bucket">
			<div class="bucket-header">
				<span class="bucket-label">${label}</span>
				<span class="bucket-pct" style="color:${color}">$${bucket.spent.toFixed(2)} / $${bucket.limit}</span>
			</div>
			<div class="progress"><div class="fill" style="width:${Math.min(pct, 100)}%;background:${color}"></div></div>
			<div class="bucket-meta"><span>${pct.toFixed(1)}% used</span></div>
		</div>`;
}

function readPanelConfig() {
	const cfg = vscode.workspace.getConfiguration('claude-usage-monitor');
	return {
		warnT: cfg.get<number>('warningThreshold', 60),
		errT: cfg.get<number>('errorThreshold', 80),
	};
}

function buildHtml(combined: CombinedUsageData): string {
	const { claude, openCode, modelMappings, cumulativeTokens, cumulativeRequests, claudeError, openCodeError } = combined;
	const { warnT, errT } = readPanelConfig();

	if (!claude && !openCode) {
		const errMsg = claudeError || openCodeError;
		return `<!DOCTYPE html><html><body class="base">
			<h3 style="color:#ff6b6b">${errMsg ? 'Error' : 'Loading...'}</h3>
			${errMsg ? `<p style="font-size:12px">${errMsg}</p>` : '<p>Fetching usage data...</p>'}
		</body></html>`;
	}

	let claudeSection = '';
	if (claude) {
		const buckets: string[] = [];
		if (claude.fiveHour) { buckets.push(bucketRow("5-Hour Window", claude.fiveHour, warnT, errT)); }
		if (claude.sevenDay) { buckets.push(bucketRow("7-Day Window", claude.sevenDay, warnT, errT)); }
		if (claude.sevenDaySonnet) { buckets.push(bucketRow("7-Day Sonnet", claude.sevenDaySonnet, warnT, errT)); }
		if (claude.sevenDayOpus) { buckets.push(bucketRow("7-Day Opus", claude.sevenDayOpus, warnT, errT)); }

		const eu = claude.extraUsage;
		const extraHtml = eu?.isEnabled ? `
			<div class="sub-section">
				<div class="row"><span class="label">Extra Usage</span><span class="value">${eu.usedCredits !== null ? `$${(eu.usedCredits / 100).toFixed(2)}` : 'N/A'}${eu.monthlyLimit !== null ? ` / $${(eu.monthlyLimit / 100).toFixed(2)}` : ''}</span></div>
			</div>` : '';

		claudeSection = `
		<div class="tab-content" id="tab-claude">
			<div class="section">
				<div class="section-title">Claude Pro Quota</div>
				${buckets.length > 0 ? buckets.join("") : '<div class="no-data">No quota data</div>'}
				${extraHtml}
			</div>
			${claudeError ? `<div class="error-banner">⚠️ Last poll failed — showing cached data</div>` : ''}
		</div>`;
	}

	let openCodeSection = '';
	if (openCode) {
		const costBuckets: string[] = [];
		if (openCode.fiveHour) { costBuckets.push(costBucketRow("5-Hour Rolling", openCode.fiveHour, warnT, errT)); }
		if (openCode.weekly) { costBuckets.push(costBucketRow("Weekly", openCode.weekly, warnT, errT)); }
		if (openCode.monthly) { costBuckets.push(costBucketRow("Monthly", openCode.monthly, warnT, errT)); }

		const modelRows = Object.entries(openCode.modelCounts)
			.sort((a, b) => b[1] - a[1])
			.map(([model, count]) => `<div class="row"><span class="label">${model}</span><span class="value">${count} req</span></div>`)
			.join('');

		const perfRows = openCode.modelPerf.slice(0, 5)
			.map(p => `<div class="row"><span class="label">${p.model}</span><span class="value">${p.count} req · p50 ${p.p50Ms}ms · p99 ${p.p99Ms}ms</span></div>`)
			.join('');

		openCodeSection = `
		<div class="tab-content" id="tab-opencode" style="display:none">
			<div class="section">
				<div class="section-title">OpenCode Go Quota</div>
				${costBuckets.length > 0 ? costBuckets.join("") : '<div class="no-data">No cost data</div>'}
				<div class="sub-section" style="margin-top:12px">
					<div class="row"><span class="label">Total Requests</span><span class="value">${openCode.totalRequests} (${openCode.totalFailed} failed)</span></div>
					<div class="row"><span class="label">Total Tokens</span><span class="value">${formatTokens(cumulativeTokens)}</span></div>
				</div>
				${modelRows ? `<div class="sub-section"><div class="section-title" style="margin-top:12px">Model Breakdown</div>${modelRows}</div>` : ''}
				${perfRows ? `<div class="sub-section"><div class="section-title" style="margin-top:12px">Performance (24h)</div>${perfRows}</div>` : ''}
			</div>
			${openCodeError ? `<div class="error-banner">⚠️ Proxy unreachable — showing cached data</div>` : ''}
		</div>`;
	}

	let cumulativeSection = '';
	if (claude && openCode) {
		const fhPct = claude.fiveHour?.utilization ?? 0;
		const ocPct = openCode.fiveHour?.percentage ?? 0;
		const combinedPct = (fhPct + ocPct) / 2;
		const combinedColor = barColor(combinedPct, warnT, errT);

		cumulativeSection = `
		<div class="tab-content" id="tab-cumulative" style="display:none">
			<div class="section">
				<div class="section-title">Cumulative Usage</div>
				<div class="bucket">
					<div class="bucket-header">
						<span class="bucket-label">Combined Quota (avg)</span>
						<span class="bucket-pct" style="color:${combinedColor}">${combinedPct.toFixed(1)}%</span>
					</div>
					<div class="progress"><div class="fill" style="width:${Math.min(combinedPct, 100)}%;background:${combinedColor}"></div></div>
					<div class="bucket-meta"><span>Claude: ${fhPct.toFixed(0)}% · OpenCode: ${ocPct.toFixed(0)}%</span></div>
				</div>
				<div class="stats-grid" style="margin-top:12px">
					<div class="stat-card"><div class="stat-value">${fhPct.toFixed(0)}%</div><div class="stat-label">Claude 5h</div></div>
					<div class="stat-card"><div class="stat-value">${ocPct.toFixed(0)}%</div><div class="stat-label">OpenCode 5h</div></div>
					<div class="stat-card"><div class="stat-value">${cumulativeRequests}</div><div class="stat-label">Total Requests</div></div>
					<div class="stat-card"><div class="stat-value">${formatTokens(cumulativeTokens)}</div><div class="stat-label">Total Tokens</div></div>
				</div>
			</div>
		</div>`;
	}

	const mappingRows = modelMappings.map((m, i) => `
		<tr>
			<td>${m.claudeModel}</td>
			<td class="arrow">→</td>
			<td><input class="mapping-input" data-idx="${i}" value="${m.openCodeModel}" onchange="updateMapping(${i}, this.value)"></td>
			<td><span class="family-tag">${m.family}</span></td>
		</tr>`).join('');

	let mappingSection = `
	<div class="tab-content" id="tab-mapping" style="display:none">
		<div class="section">
			<div class="section-title">Model Mapping (Claude → OpenCode)</div>
			<table class="mapping-table">
				<thead><tr><th>Claude</th><th></th><th>OpenCode</th><th>Family</th></tr></thead>
				<tbody>${mappingRows}</tbody>
			</table>
			<p class="hint">Edit OpenCode model names directly. Changes persist across sessions.</p>
		</div>
	</div>`;

	const sel = (val: string, opt: string) => val === opt ? ' selected' : '';
	const cfg = vscode.workspace.getConfiguration('claude-usage-monitor');
	const statusBar = cfg.get<string>('statusBar', '5h');
	const colorFrom = cfg.get<string>('statusBarColorFrom', 'max');
	const clockFmt = cfg.get<string>('clockFormat', 'auto');

	let settingsSection = `
	<div class="tab-content" id="tab-settings" style="display:none">
		<div class="section">
			<div class="section-title">Settings</div>
			<div class="setting-row">
				<span class="setting-label">Status Bar Display</span>
				<select class="setting-control" onchange="updateSetting('claude-usage-monitor.statusBar', this.value)">
					<option value="5h"${sel(statusBar, '5h')}>5-Hour</option>
					<option value="7d"${sel(statusBar, '7d')}>7-Day</option>
					<option value="both"${sel(statusBar, 'both')}>Both</option>
				</select>
			</div>
			<div class="setting-row">
				<span class="setting-label">Color Source</span>
				<select class="setting-control" onchange="updateSetting('claude-usage-monitor.statusBarColorFrom', this.value)">
					<option value="5h"${sel(colorFrom, '5h')}>5-Hour</option>
					<option value="7d"${sel(colorFrom, '7d')}>7-Day</option>
					<option value="max"${sel(colorFrom, 'max')}>Highest</option>
				</select>
			</div>
			<div class="setting-row">
				<span class="setting-label"><span class="color-dot" style="background:#ffd93d"></span>Warning %</span>
				<input type="number" class="setting-input" min="1" max="99" value="${warnT}" onchange="updateSetting('claude-usage-monitor.warningThreshold', Number(this.value))">
			</div>
			<div class="setting-row">
				<span class="setting-label"><span class="color-dot" style="background:#ff6b6b"></span>Error %</span>
				<input type="number" class="setting-input" min="1" max="100" value="${errT}" onchange="updateSetting('claude-usage-monitor.errorThreshold', Number(this.value))">
			</div>
			<div class="setting-row">
				<span class="setting-label">Clock Format</span>
				<select class="setting-control" onchange="updateSetting('claude-usage-monitor.clockFormat', this.value)">
					<option value="auto"${sel(clockFmt, 'auto')}>Auto</option>
					<option value="12h"${sel(clockFmt, '12h')}>12h</option>
					<option value="24h"${sel(clockFmt, '24h')}>24h</option>
				</select>
			</div>
			<div class="setting-row">
				<span class="setting-label">Proxy URL</span>
				<input type="text" class="setting-input" style="width:180px" value="${cfg.get<string>('routaticProxyUrl', 'http://127.0.0.1:3445')}" onchange="updateSetting('claude-usage-monitor.routaticProxyUrl', this.value)">
			</div>
		</div>
	</div>`;

	const fetchedAt = claude?.fetchedAt ?? openCode?.fetchedAt ?? new Date();

	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
* { margin:0; padding:0; box-sizing:border-box; }
body.base, body {
	font-family: var(--vscode-font-family);
	font-size: 13px;
	color: var(--vscode-foreground);
	background: var(--vscode-editor-background);
	padding: 20px;
	max-width: 520px;
}
h1 { font-size: 18px; margin-bottom: 4px; }
.subtitle { color: var(--vscode-descriptionForeground); font-size: 11px; margin-bottom: 16px; display:flex; align-items:center; gap:8px; }
.tabs { display:flex; gap:0; margin-bottom:16px; border-bottom:1px solid var(--vscode-panel-border); }
.tab { padding:8px 14px; cursor:pointer; font-size:12px; font-weight:500; color:var(--vscode-descriptionForeground); border-bottom:2px solid transparent; transition:all 0.15s; }
.tab:hover { color:var(--vscode-foreground); }
.tab.active { color:var(--vscode-foreground); border-bottom-color:var(--vscode-focusBorder); }
.section { margin-bottom:16px; }
.section-title { font-size:11px; font-weight:600; color:var(--vscode-descriptionForeground); text-transform:uppercase; letter-spacing:0.05em; margin-bottom:10px; }
.bucket { margin-bottom:14px; }
.bucket-header { display:flex; justify-content:space-between; margin-bottom:4px; }
.bucket-label { font-weight:600; }
.bucket-pct { font-weight:700; font-size:14px; }
.progress { width:100%; height:7px; background:var(--vscode-editorWidget-border,#444); border-radius:4px; overflow:hidden; margin-bottom:3px; }
.fill { height:100%; border-radius:4px; transition:width 0.3s; }
.bucket-meta { font-size:11px; color:var(--vscode-descriptionForeground); }
.stats-grid { display:grid; grid-template-columns:1fr 1fr; gap:8px; margin-bottom:12px; }
.stat-card { background:var(--vscode-editorWidget-background,#2a2a2a); border:1px solid var(--vscode-panel-border); border-radius:6px; padding:10px; text-align:center; }
.stat-value { font-size:18px; font-weight:700; }
.stat-label { font-size:10px; color:var(--vscode-descriptionForeground); text-transform:uppercase; margin-top:2px; }
.sub-section { margin-top:8px; }
.row { display:flex; justify-content:space-between; padding:4px 0; border-bottom:1px solid var(--vscode-panel-border); font-size:12px; }
.row:last-child { border-bottom:none; }
.label { color:var(--vscode-descriptionForeground); }
.value { font-weight:600; }
.no-data { color:var(--vscode-descriptionForeground); font-size:12px; font-style:italic; }
.error-banner { margin-top:12px; padding:8px 12px; background:#ffd93d20; border-left:3px solid #ffd93d; border-radius:4px; font-size:12px; }
.mapping-table { width:100%; border-collapse:collapse; font-size:12px; }
.mapping-table th { text-align:left; font-size:10px; text-transform:uppercase; color:var(--vscode-descriptionForeground); padding:4px 6px; border-bottom:1px solid var(--vscode-panel-border); }
.mapping-table td { padding:5px 6px; border-bottom:1px solid var(--vscode-panel-border); }
.mapping-table .arrow { color:var(--vscode-descriptionForeground); text-align:center; width:20px; }
.mapping-input { background:var(--vscode-input-background); color:var(--vscode-input-foreground); border:1px solid var(--vscode-input-border,#3c3c3c); border-radius:3px; padding:3px 6px; font-size:12px; width:120px; font-family:var(--vscode-font-family); }
.mapping-input:focus { border-color:var(--vscode-focusBorder); outline:none; }
.family-tag { font-size:10px; background:var(--vscode-badge-background); color:var(--vscode-badge-foreground); padding:2px 6px; border-radius:3px; }
.hint { font-size:11px; color:var(--vscode-descriptionForeground); margin-top:8px; font-style:italic; }
.refresh-btn { background:none; border:none; cursor:pointer; color:var(--vscode-descriptionForeground); font-size:11px; padding:0; opacity:0.7; }
.refresh-btn:hover { opacity:1; }
.setting-row { display:flex; justify-content:space-between; align-items:center; padding:5px 0; }
.setting-label { font-size:12px; display:flex; align-items:center; gap:6px; }
.setting-control { background:var(--vscode-dropdown-background); color:var(--vscode-dropdown-foreground); border:1px solid var(--vscode-dropdown-border,#3c3c3c); border-radius:2px; padding:3px 6px; font-size:12px; font-family:var(--vscode-font-family); }
.setting-input { background:var(--vscode-input-background); color:var(--vscode-input-foreground); border:1px solid var(--vscode-input-border,#3c3c3c); border-radius:2px; padding:3px 6px; font-size:12px; width:54px; text-align:right; font-family:var(--vscode-font-family); }
.setting-input:focus, .setting-control:focus { border-color:var(--vscode-focusBorder); outline:none; }
.color-dot { width:8px; height:8px; border-radius:50%; display:inline-block; }
</style>
</head>
<body>
<h1>Usage Monitor</h1>
<div class="subtitle">
	<span>Updated ${timeAgo(fetchedAt)}</span>
	<button class="refresh-btn" onclick="vscode.postMessage({command:'refresh'})" title="Refresh now">↻ Refresh</button>
</div>

<div class="tabs">
	${claude ? '<div class="tab active" data-tab="tab-claude">Claude Pro</div>' : ''}
	${openCode ? '<div class="tab" data-tab="tab-opencode">OpenCode</div>' : ''}
	${cumulativeSection ? '<div class="tab" data-tab="tab-cumulative">Cumulative</div>' : ''}
	<div class="tab" data-tab="tab-mapping">Mapping</div>
	<div class="tab" data-tab="tab-settings">⚙</div>
</div>

${claudeSection}
${openCodeSection}
${cumulativeSection}
${mappingSection}
${settingsSection}

<script>
const vscode = acquireVsCodeApi();

document.querySelectorAll('.tab').forEach(tab => {
	tab.addEventListener('click', () => {
		document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
		document.querySelectorAll('.tab-content').forEach(c => c.style.display = 'none');
		tab.classList.add('active');
		const target = document.getElementById(tab.dataset.tab);
		if (target) { target.style.display = 'block'; }
	});
});

function updateSetting(key, value) {
	vscode.postMessage({ command: 'updateSetting', key, value });
}

function updateMapping(idx, value) {
	vscode.postMessage({ command: 'updateMapping', idx, value });
}
</script>
</body>
</html>`;
}

export class UsagePanel {
	private panel: vscode.WebviewPanel | undefined;
	private lastCombined: CombinedUsageData | null = null;
	private configSub: vscode.Disposable;

	constructor(private extensionUri: vscode.Uri) {
		this.configSub = vscode.workspace.onDidChangeConfiguration((e) => {
			if (e.affectsConfiguration('claude-usage-monitor') && this.panel) {
				this.panel.webview.html = buildHtml(this.lastCombined!);
			}
		});
	}

	public show(combined: CombinedUsageData) {
		this.lastCombined = combined;
		const html = buildHtml(combined);

		if (this.panel) {
			this.panel.webview.html = html;
			this.panel.reveal(vscode.ViewColumn.One, true);
			return;
		}

		this.panel = vscode.window.createWebviewPanel(
			"claudeUsage",
			"Usage Monitor",
			{ viewColumn: vscode.ViewColumn.One, preserveFocus: true },
			{ enableScripts: true, retainContextWhenHidden: false },
		);
		this.panel.iconPath = vscode.Uri.joinPath(this.extensionUri, "resources", "icon.png");
		this.panel.webview.html = html;
		this.panel.webview.onDidReceiveMessage(async (msg) => {
			if (msg.command === 'refresh') {
				vscode.commands.executeCommand('claude-usage-monitor.refresh');
			} else if (msg.command === 'updateSetting') {
				await vscode.workspace.getConfiguration().update(msg.key, msg.value, vscode.ConfigurationTarget.Global);
				if (this.panel) { this.panel.webview.html = buildHtml(this.lastCombined!); }
			} else if (msg.command === 'updateMapping') {
				const mappings = [...(combined.modelMappings || [])];
				if (mappings[msg.idx]) {
					mappings[msg.idx] = { ...mappings[msg.idx], openCodeModel: msg.value };
					await vscode.workspace.getConfiguration().update('claude-usage-monitor.modelMappings', mappings, vscode.ConfigurationTarget.Global);
					if (this.lastCombined) { this.lastCombined.modelMappings = mappings; }
					if (this.panel) { this.panel.webview.html = buildHtml(this.lastCombined!); }
				}
			}
		});
		this.panel.onDidDispose(() => { this.panel = undefined; });
	}

	public update(combined: CombinedUsageData) {
		this.lastCombined = combined;
		if (this.panel) { this.panel.webview.html = buildHtml(combined); }
	}

	public dispose() {
		this.panel?.dispose();
		this.configSub.dispose();
	}
}
