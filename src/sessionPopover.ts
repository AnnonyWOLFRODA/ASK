import * as vscode from "vscode";
import { CombinedUsageData } from "./types";

function buildShellHtml(): string {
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
	<span id="updated-at">Loading...</span>
	<button class="refresh-btn" onclick="vscode.postMessage({command:'refresh'})" title="Refresh now">↻ Refresh</button>
</div>
<div class="tabs" id="tabs"></div>
<div id="content"></div>

<script>
const vscode = acquireVsCodeApi();
let activeTab = 'tab-claude';
let currentData = null;

function timeAgo(dateStr) {
	const sec = Math.floor((Date.now() - new Date(dateStr).getTime()) / 1000);
	if (sec < 60) return "just now";
	if (sec < 3600) { const m = Math.floor(sec / 60); return m + "m ago"; }
	const h = Math.floor(sec / 3600);
	return h + "h ago";
}

function formatTimeRemaining(resetsAt) {
	const ms = new Date(resetsAt).getTime() - Date.now();
	if (ms <= 0) return "resetting now";
	const totalMin = Math.floor(ms / 60000);
	const h = Math.floor(totalMin / 60);
	const m = totalMin % 60;
	if (h >= 24) return new Date(resetsAt).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });
	return h > 0 ? h + "h " + m + "m" : m + "m";
}

function formatTokens(tokens) {
	if (tokens >= 1000000) return (tokens / 1000000).toFixed(1) + "M";
	if (tokens >= 1000) return (tokens / 1000).toFixed(1) + "K";
	return "" + tokens;
}

function barColor(pct, warnT, errT) {
	if (pct >= errT) return "#ff6b6b";
	if (pct >= warnT) return "#ffd93d";
	return "#51cf66";
}

function bucketRow(label, pct, resetsAt, warnT, errT) {
	const color = barColor(pct, warnT, errT);
	const timeLeft = formatTimeRemaining(resetsAt);
	return '<div class="bucket"><div class="bucket-header"><span class="bucket-label">' + label + '</span><span class="bucket-pct" style="color:' + color + '">' + pct.toFixed(1) + '%</span></div><div class="progress"><div class="fill" style="width:' + Math.min(pct, 100) + '%;background:' + color + '"></div></div><div class="bucket-meta"><span>↻ ' + timeLeft + '</span></div></div>';
}

function costBucketRow(label, bucket, warnT, errT) {
	const pct = bucket.percentage;
	const color = barColor(pct, warnT, errT);
	return '<div class="bucket"><div class="bucket-header"><span class="bucket-label">' + label + '</span><span class="bucket-pct" style="color:' + color + '">$' + bucket.spent.toFixed(2) + ' / $' + bucket.limit + '</span></div><div class="progress"><div class="fill" style="width:' + Math.min(pct, 100) + '%;background:' + color + '"></div></div><div class="bucket-meta"><span>' + pct.toFixed(1) + '% used</span></div></div>';
}

function switchTab(tabId) {
	activeTab = tabId;
	document.querySelectorAll('.tab').forEach(function(t) { t.classList.toggle('active', t.dataset.tab === tabId); });
	document.querySelectorAll('.tab-content').forEach(function(c) { c.style.display = c.id === tabId ? 'block' : 'none'; });
}

function render(d) {
	currentData = d;
	var warnT = d.warnT || 60, errT = d.errT || 80;
	var claude = d.claude, openCode = d.openCode, mappings = d.modelMappings || [];
	var cumTokens = d.cumulativeTokens || 0, cumReqs = d.cumulativeRequests || 0;

	var fetchedAt = (claude && claude.fetchedAt) || (openCode && openCode.fetchedAt) || new Date().toISOString();
	document.getElementById('updated-at').textContent = 'Updated ' + timeAgo(fetchedAt);

	var tabs = [];
	if (claude) tabs.push('<div class="tab" data-tab="tab-claude">Claude Pro</div>');
	if (openCode) tabs.push('<div class="tab" data-tab="tab-opencode">OpenCode</div>');
	if (claude && openCode) tabs.push('<div class="tab" data-tab="tab-cumulative">Cumulative</div>');
	tabs.push('<div class="tab" data-tab="tab-mapping">Mapping</div>');
	tabs.push('<div class="tab" data-tab="tab-settings">⚙</div>');
	document.getElementById('tabs').innerHTML = tabs.join('');
	document.querySelectorAll('.tab').forEach(function(tab) {
		tab.addEventListener('click', function() { switchTab(tab.dataset.tab); });
	});

	var html = '';

	if (claude) {
		var buckets = '';
		if (claude.fiveHour) buckets += bucketRow("5-Hour Window", claude.fiveHour.utilization, claude.fiveHour.resetsAt, warnT, errT);
		if (claude.sevenDay) buckets += bucketRow("7-Day Window", claude.sevenDay.utilization, claude.sevenDay.resetsAt, warnT, errT);
		if (claude.sevenDaySonnet) buckets += bucketRow("7-Day Sonnet", claude.sevenDaySonnet.utilization, claude.sevenDaySonnet.resetsAt, warnT, errT);
		if (claude.sevenDayOpus) buckets += bucketRow("7-Day Opus", claude.sevenDayOpus.utilization, claude.sevenDayOpus.resetsAt, warnT, errT);
		var eu = claude.extraUsage;
		var extraHtml = '';
		if (eu && eu.isEnabled) {
			extraHtml = '<div class="sub-section"><div class="row"><span class="label">Extra Usage</span><span class="value">' + (eu.usedCredits !== null ? '$' + (eu.usedCredits / 100).toFixed(2) : 'N/A') + (eu.monthlyLimit !== null ? ' / $' + (eu.monthlyLimit / 100).toFixed(2) : '') + '</span></div></div>';
		}
		html += '<div class="tab-content" id="tab-claude"><div class="section"><div class="section-title">Claude Pro Quota</div>' + (buckets || '<div class="no-data">No quota data</div>') + extraHtml + '</div>' + (d.claudeError ? '<div class="error-banner">⚠️ Last poll failed — showing cached data</div>' : '') + '</div>';
	}

	if (openCode) {
		var costBuckets = '';
		if (openCode.fiveHour) costBuckets += costBucketRow("5-Hour Rolling", openCode.fiveHour, warnT, errT);
		if (openCode.weekly) costBuckets += costBucketRow("Weekly", openCode.weekly, warnT, errT);
		if (openCode.monthly) costBuckets += costBucketRow("Monthly", openCode.monthly, warnT, errT);
		var modelRows = '';
		var mc = openCode.modelCounts || {};
		var mcKeys = Object.keys(mc).sort(function(a, b) { return mc[b] - mc[a]; });
		for (var i = 0; i < mcKeys.length; i++) { modelRows += '<div class="row"><span class="label">' + mcKeys[i] + '</span><span class="value">' + mc[mcKeys[i]] + ' req</span></div>'; }
		var perfRows = '';
		var perf = (openCode.modelPerf || []).slice(0, 5);
		for (var j = 0; j < perf.length; j++) { perfRows += '<div class="row"><span class="label">' + perf[j].model + '</span><span class="value">' + perf[j].count + ' req · p50 ' + perf[j].p50Ms + 'ms · p99 ' + perf[j].p99Ms + 'ms</span></div>'; }
		html += '<div class="tab-content" id="tab-opencode" style="display:none"><div class="section"><div class="section-title">OpenCode Go Quota</div>' + (costBuckets || '<div class="no-data">No cost data</div>') + '<div class="sub-section" style="margin-top:12px"><div class="row"><span class="label">Total Requests</span><span class="value">' + openCode.totalRequests + ' (' + openCode.totalFailed + ' failed)</span></div><div class="row"><span class="label">Total Tokens</span><span class="value">' + formatTokens(cumTokens) + '</span></div></div>' + (modelRows ? '<div class="sub-section"><div class="section-title" style="margin-top:12px">Model Breakdown</div>' + modelRows + '</div>' : '') + (perfRows ? '<div class="sub-section"><div class="section-title" style="margin-top:12px">Performance (24h)</div>' + perfRows + '</div>' : '') + '</div>' + (d.openCodeError ? '<div class="error-banner">⚠️ Proxy unreachable — showing cached data</div>' : '') + '</div>';
	}

	if (claude && openCode) {
		var fhPct = (claude.fiveHour && claude.fiveHour.utilization) || 0;
		var ocPct = (openCode.fiveHour && openCode.fiveHour.percentage) || 0;
		var combinedPct = (fhPct + ocPct) / 2;
		var combinedColor = barColor(combinedPct, warnT, errT);
		html += '<div class="tab-content" id="tab-cumulative" style="display:none"><div class="section"><div class="section-title">Cumulative Usage</div><div class="bucket"><div class="bucket-header"><span class="bucket-label">Combined Quota (avg)</span><span class="bucket-pct" style="color:' + combinedColor + '">' + combinedPct.toFixed(1) + '%</span></div><div class="progress"><div class="fill" style="width:' + Math.min(combinedPct, 100) + '%;background:' + combinedColor + '"></div></div><div class="bucket-meta"><span>Claude: ' + fhPct.toFixed(0) + '% · OpenCode: ' + ocPct.toFixed(0) + '%</span></div></div><div class="stats-grid" style="margin-top:12px"><div class="stat-card"><div class="stat-value">' + fhPct.toFixed(0) + '%</div><div class="stat-label">Claude 5h</div></div><div class="stat-card"><div class="stat-value">' + ocPct.toFixed(0) + '%</div><div class="stat-label">OpenCode 5h</div></div><div class="stat-card"><div class="stat-value">' + cumReqs + '</div><div class="stat-label">Total Requests</div></div><div class="stat-card"><div class="stat-value">' + formatTokens(cumTokens) + '</div><div class="stat-label">Total Tokens</div></div></div></div></div>';
	}

	var mappingRows = '<table class="mapping-table"><thead><tr><th>Claude</th><th></th><th>OpenCode</th><th>Family</th></tr></thead><tbody>';
	for (var k = 0; k < mappings.length; k++) {
		mappingRows += '<tr><td>' + mappings[k].claudeModel + '</td><td class="arrow">→</td><td><input class="mapping-input" data-idx="' + k + '" value="' + mappings[k].openCodeModel + '"></td><td><span class="family-tag">' + mappings[k].family + '</span></td></tr>';
	}
	mappingRows += '</tbody></table>';
	html += '<div class="tab-content" id="tab-mapping" style="display:none"><div class="section"><div class="section-title">Model Mapping (Claude → OpenCode)</div>' + mappingRows + '<p class="hint">Edit OpenCode model names directly. Changes persist across sessions.</p></div></div>';

	var cfg = d.config || {};
	var sel = function(val, opt) { return val === opt ? ' selected' : ''; };
	html += '<div class="tab-content" id="tab-settings" style="display:none"><div class="section"><div class="section-title">Settings</div>';
	html += '<div class="setting-row"><span class="setting-label">Status Bar Display</span><select class="setting-control" data-key="claude-usage-monitor.statusBar"><option value="5h"' + sel(cfg.statusBar, '5h') + '>5-Hour</option><option value="7d"' + sel(cfg.statusBar, '7d') + '>7-Day</option><option value="both"' + sel(cfg.statusBar, 'both') + '>Both</option></select></div>';
	html += '<div class="setting-row"><span class="setting-label">Color Source</span><select class="setting-control" data-key="claude-usage-monitor.statusBarColorFrom"><option value="5h"' + sel(cfg.colorFrom, '5h') + '>5-Hour</option><option value="7d"' + sel(cfg.colorFrom, '7d') + '>7-Day</option><option value="max"' + sel(cfg.colorFrom, 'max') + '>Highest</option></select></div>';
	html += '<div class="setting-row"><span class="setting-label"><span class="color-dot" style="background:#ffd93d"></span>Warning %</span><input type="number" class="setting-input" data-key="claude-usage-monitor.warningThreshold" min="1" max="99" value="' + warnT + '"></div>';
	html += '<div class="setting-row"><span class="setting-label"><span class="color-dot" style="background:#ff6b6b"></span>Error %</span><input type="number" class="setting-input" data-key="claude-usage-monitor.errorThreshold" min="1" max="100" value="' + errT + '"></div>';
	html += '<div class="setting-row"><span class="setting-label">Clock Format</span><select class="setting-control" data-key="claude-usage-monitor.clockFormat"><option value="auto"' + sel(cfg.clockFmt, 'auto') + '>Auto</option><option value="12h"' + sel(cfg.clockFmt, '12h') + '>12h</option><option value="24h"' + sel(cfg.clockFmt, '24h') + '>24h</option></select></div>';
	html += '<div class="setting-row"><span class="setting-label">Proxy URL</span><input type="text" class="setting-input" data-key="claude-usage-monitor.routaticProxyUrl" style="width:180px" value="' + (cfg.proxyUrl || 'http://127.0.0.1:3445') + '"></div>';
	html += '</div></div>';

	document.getElementById('content').innerHTML = html;

	document.querySelectorAll('.setting-control, .setting-input').forEach(function(el) {
		el.addEventListener('change', function() {
			vscode.postMessage({ command: 'updateSetting', key: el.dataset.key, value: el.type === 'number' ? Number(el.value) : el.value });
		});
	});
	document.querySelectorAll('.mapping-input').forEach(function(el) {
		el.addEventListener('change', function() {
			vscode.postMessage({ command: 'updateMapping', idx: Number(el.dataset.idx), value: el.value });
		});
	});

	switchTab(activeTab);
}

window.addEventListener('message', function(event) {
	var msg = event.data;
	if (msg.type === 'update') { render(msg.data); }
});

vscode.postMessage({ command: 'ready' });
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
				this.sendData();
			}
		});
	}

	private sendData() {
		if (!this.panel || !this.lastCombined) { return; }
		const cfg = vscode.workspace.getConfiguration('claude-usage-monitor');
		this.panel.webview.postMessage({
			type: 'update',
			data: {
				...this.lastCombined,
				warnT: cfg.get<number>('warningThreshold', 60),
				errT: cfg.get<number>('errorThreshold', 80),
				config: {
					statusBar: cfg.get<string>('statusBar', '5h'),
					colorFrom: cfg.get<string>('statusBarColorFrom', 'max'),
					clockFmt: cfg.get<string>('clockFormat', 'auto'),
					proxyUrl: cfg.get<string>('routaticProxyUrl', 'http://127.0.0.1:3445'),
				},
			},
		});
	}

	public show(combined: CombinedUsageData) {
		this.lastCombined = combined;

		if (this.panel) {
			this.sendData();
			this.panel.reveal(vscode.ViewColumn.One, true);
			return;
		}

		this.panel = vscode.window.createWebviewPanel(
			"claudeUsage",
			"Usage Monitor",
			{ viewColumn: vscode.ViewColumn.One, preserveFocus: true },
			{ enableScripts: true, retainContextWhenHidden: true },
		);
		this.panel.iconPath = vscode.Uri.joinPath(this.extensionUri, "resources", "icon.png");
		this.panel.webview.html = buildShellHtml();
		this.panel.webview.onDidReceiveMessage(async (msg) => {
			if (msg.command === 'ready') {
				this.sendData();
			} else if (msg.command === 'refresh') {
				vscode.commands.executeCommand('claude-usage-monitor.refresh');
			} else if (msg.command === 'updateSetting') {
				await vscode.workspace.getConfiguration().update(msg.key, msg.value, vscode.ConfigurationTarget.Global);
			} else if (msg.command === 'updateMapping') {
				const mappings = [...(combined.modelMappings || [])];
				if (mappings[msg.idx]) {
					mappings[msg.idx] = { ...mappings[msg.idx], openCodeModel: msg.value };
					await vscode.workspace.getConfiguration().update('claude-usage-monitor.modelMappings', mappings, vscode.ConfigurationTarget.Global);
					if (this.lastCombined) { this.lastCombined.modelMappings = mappings; }
				}
			}
		});
		this.panel.onDidDispose(() => { this.panel = undefined; });
	}

	public update(combined: CombinedUsageData) {
		this.lastCombined = combined;
		this.sendData();
	}

	public dispose() {
		this.panel?.dispose();
		this.configSub.dispose();
	}
}
