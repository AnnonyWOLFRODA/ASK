import * as vscode from 'vscode';
import { CONFIG_SECTION, readConfig, setProviderEnabled } from './config';
import type { ProviderId } from './providers/types';
import type { CombinedState } from './registry';

function buildShellHtml(): string {
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
* { margin:0; padding:0; box-sizing:border-box; }
body {
	font-family: var(--vscode-font-family);
	font-size: 13px;
	color: var(--vscode-foreground);
	background: var(--vscode-editor-background);
	padding: 20px;
	max-width: 560px;
}
h1 { font-size: 18px; margin-bottom: 4px; }
.subtitle { color: var(--vscode-descriptionForeground); font-size: 11px; margin-bottom: 16px; display:flex; align-items:center; gap:8px; }
.tabs { display:flex; gap:0; margin-bottom:16px; border-bottom:1px solid var(--vscode-panel-border); flex-wrap:wrap; }
.tab { padding:8px 14px; cursor:pointer; font-size:12px; font-weight:500; color:var(--vscode-descriptionForeground); border-bottom:2px solid transparent; transition:all 0.15s; }
.tab:hover { color:var(--vscode-foreground); }
.tab.active { color:var(--vscode-foreground); border-bottom-color:var(--vscode-focusBorder); }
.tab .dot { display:inline-block; width:7px; height:7px; border-radius:50%; margin-right:6px; vertical-align:middle; }
.section { margin-bottom:16px; }
.section-title { font-size:11px; font-weight:600; color:var(--vscode-descriptionForeground); text-transform:uppercase; letter-spacing:0.05em; margin-bottom:10px; }
.bucket { margin-bottom:14px; }
.bucket-header { display:flex; justify-content:space-between; margin-bottom:4px; }
.bucket-label { font-weight:600; }
.bucket-pct { font-weight:700; font-size:14px; }
.progress { width:100%; height:7px; background:var(--vscode-editorWidget-border,#444); border-radius:4px; overflow:hidden; margin-bottom:3px; }
.fill { height:100%; border-radius:4px; transition:width 0.3s; }
.bucket-meta { font-size:11px; color:var(--vscode-descriptionForeground); display:flex; justify-content:space-between; }
.stats-grid { display:grid; grid-template-columns:1fr 1fr; gap:8px; margin-bottom:12px; }
.stat-card { background:var(--vscode-editorWidget-background,#2a2a2a); border:1px solid var(--vscode-panel-border); border-radius:6px; padding:10px; text-align:center; }
.stat-value { font-size:18px; font-weight:700; }
.stat-label { font-size:10px; color:var(--vscode-descriptionForeground); text-transform:uppercase; margin-top:2px; }
.sub-section { margin-top:8px; }
.row { display:flex; justify-content:space-between; padding:4px 0; border-bottom:1px solid var(--vscode-panel-border); font-size:12px; gap:12px; }
.row:last-child { border-bottom:none; }
.label { color:var(--vscode-descriptionForeground); }
.value { font-weight:600; text-align:right; }
.no-data { color:var(--vscode-descriptionForeground); font-size:12px; font-style:italic; }
.error-banner { margin-top:12px; padding:8px 12px; background:#ffd93d20; border-left:3px solid #ffd93d; border-radius:4px; font-size:12px; word-break:break-word; }
.badge { font-size:10px; background:var(--vscode-badge-background); color:var(--vscode-badge-foreground); padding:2px 6px; border-radius:3px; margin-left:6px; }
.mapping-table { width:100%; border-collapse:collapse; font-size:12px; }
.mapping-table th { text-align:left; font-size:10px; text-transform:uppercase; color:var(--vscode-descriptionForeground); padding:4px 6px; border-bottom:1px solid var(--vscode-panel-border); }
.mapping-table td { padding:5px 6px; border-bottom:1px solid var(--vscode-panel-border); }
.mapping-table .arrow { color:var(--vscode-descriptionForeground); text-align:center; width:20px; }
.mapping-input { background:var(--vscode-input-background); color:var(--vscode-input-foreground); border:1px solid var(--vscode-input-border,#3c3c3c); border-radius:3px; padding:3px 6px; font-size:12px; width:140px; font-family:var(--vscode-font-family); }
.mapping-input:focus { border-color:var(--vscode-focusBorder); outline:none; }
.hint { font-size:11px; color:var(--vscode-descriptionForeground); margin-top:8px; font-style:italic; }
.refresh-btn { background:none; border:none; cursor:pointer; color:var(--vscode-descriptionForeground); font-size:11px; padding:0; opacity:0.7; }
.refresh-btn:hover { opacity:1; }
.setting-row { display:flex; justify-content:space-between; align-items:center; padding:5px 0; gap:12px; }
.setting-label { font-size:12px; display:flex; align-items:center; gap:6px; }
.setting-control { background:var(--vscode-dropdown-background); color:var(--vscode-dropdown-foreground); border:1px solid var(--vscode-dropdown-border,#3c3c3c); border-radius:2px; padding:3px 6px; font-size:12px; font-family:var(--vscode-font-family); }
.setting-input { background:var(--vscode-input-background); color:var(--vscode-input-foreground); border:1px solid var(--vscode-input-border,#3c3c3c); border-radius:2px; padding:3px 6px; font-size:12px; width:70px; text-align:right; font-family:var(--vscode-font-family); }
.setting-input.wide { width:230px; text-align:left; }
.setting-input:focus, .setting-control:focus { border-color:var(--vscode-focusBorder); outline:none; }
.color-dot { width:8px; height:8px; border-radius:50%; display:inline-block; }
.provider-card { border:1px solid var(--vscode-panel-border); border-radius:6px; padding:10px 12px; margin-bottom:10px; }
.provider-head { display:flex; justify-content:space-between; align-items:center; gap:10px; }
.provider-name { font-weight:600; display:flex; align-items:center; gap:8px; }
.provider-sub { font-size:11px; color:var(--vscode-descriptionForeground); margin-top:4px; word-break:break-word; }
.toggle { display:inline-flex; align-items:center; gap:6px; font-size:12px; cursor:pointer; }
.toggle input { cursor:pointer; }
.toggle input:disabled { cursor:not-allowed; }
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
let activeTab = null;

function esc(s) {
	return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
		return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
	});
}

function timeAgo(dateStr) {
	const sec = Math.floor((Date.now() - new Date(dateStr).getTime()) / 1000);
	if (sec < 60) return "just now";
	if (sec < 3600) { return Math.floor(sec / 60) + "m ago"; }
	return Math.floor(sec / 3600) + "h ago";
}

function formatTimeRemaining(resetsAt) {
	if (!resetsAt) return "unknown";
	const ms = new Date(resetsAt).getTime() - Date.now();
	if (ms <= 0) return "resetting now";
	const totalMin = Math.floor(ms / 60000);
	const h = Math.floor(totalMin / 60);
	const m = totalMin % 60;
	if (h >= 24) return new Date(resetsAt).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });
	return h > 0 ? h + "h " + m + "m" : m + "m";
}

function formatTokens(tokens) {
	if (tokens >= 1e9) return (tokens / 1e9).toFixed(2) + "B";
	if (tokens >= 1e6) return (tokens / 1e6).toFixed(1) + "M";
	if (tokens >= 1000) return (tokens / 1000).toFixed(1) + "K";
	return "" + tokens;
}

function barColor(pct, warnT, errT) {
	if (pct >= errT) return "#ff6b6b";
	if (pct >= warnT) return "#ffd93d";
	return "#51cf66";
}

function windowRow(w, warnT, errT) {
	const color = barColor(w.percent, warnT, errT);
	const right = w.detail ? esc(w.detail) : w.percent.toFixed(1) + '%';
	const left = w.detail ? w.percent.toFixed(1) + '% used' : '';
	return '<div class="bucket"><div class="bucket-header"><span class="bucket-label">' + esc(w.label) +
		(w.secondary ? '<span class="badge">extra</span>' : '') +
		'</span><span class="bucket-pct" style="color:' + color + '">' + right + '</span></div>' +
		'<div class="progress"><div class="fill" style="width:' + Math.min(w.percent, 100) + '%;background:' + color + '"></div></div>' +
		'<div class="bucket-meta"><span>' + left + '</span><span>' + (w.resetsAt ? '↻ ' + formatTimeRemaining(w.resetsAt) : '') + '</span></div></div>';
}

function rowsHtml(rows) {
	return rows.map(function (r) {
		return '<div class="row"><span class="label">' + esc(r.label) + '</span><span class="value">' + esc(r.value) + '</span></div>';
	}).join('');
}

function switchTab(tabId) {
	activeTab = tabId;
	document.querySelectorAll('.tab').forEach(function (t) { t.classList.toggle('active', t.dataset.tab === tabId); });
	document.querySelectorAll('.tab-content').forEach(function (c) { c.style.display = c.id === tabId ? 'block' : 'none'; });
}

function render(d) {
	const warnT = d.warnT || 60, errT = d.errT || 80;
	const providers = d.providers || [];
	const active = providers.filter(function (p) { return p.active && p.snapshot; });

	document.getElementById('updated-at').textContent = d.fetchedAt ? 'Updated ' + timeAgo(d.fetchedAt) : 'No data yet';

	const tabs = [];
	const contents = [];

	active.forEach(function (p) {
		const id = 'tab-' + p.id;
		const pct = (p.aggregatePercent == null) ? 0 : p.aggregatePercent;
		tabs.push('<div class="tab" data-tab="' + id + '"><span class="dot" style="background:' + barColor(pct, warnT, errT) + '"></span>' + esc(p.label) + '</div>');

		const snap = p.snapshot;
		let html = '<div class="tab-content" id="' + id + '" style="display:none"><div class="section"><div class="section-title">' +
			esc(p.label) + (snap.plan ? ' · ' + esc(snap.plan) : '') + '</div>';
		html += (snap.windows || []).map(function (w) { return windowRow(w, warnT, errT); }).join('') || '<div class="no-data">No quota data</div>';
		if ((snap.stats || []).length) {
			html += '<div class="sub-section" style="margin-top:12px">' + rowsHtml(snap.stats) + '</div>';
		}
		(snap.sections || []).forEach(function (s) {
			html += '<div class="sub-section"><div class="section-title" style="margin-top:12px">' + esc(s.title) + '</div>' + rowsHtml(s.rows) + '</div>';
		});
		html += '</div>';
		if (p.error) html += '<div class="error-banner">⚠️ ' + esc(p.error) + ' — showing cached data</div>';
		html += '</div>';
		contents.push(html);
	});

	// Combined tab: only meaningful once more than one provider is connected.
	if (active.length > 1 && d.aggregate && d.aggregate.percent != null) {
		tabs.push('<div class="tab" data-tab="tab-combined">Combined</div>');
		const agg = d.aggregate;
		const color = barColor(agg.percent, warnT, errT);
		let html = '<div class="tab-content" id="tab-combined" style="display:none"><div class="section">' +
			'<div class="section-title">' + (agg.mode === 'max' ? 'Highest' : 'Average') + ' across ' + agg.contributors.length + ' connected providers</div>' +
			'<div class="bucket"><div class="bucket-header"><span class="bucket-label">Combined quota</span>' +
			'<span class="bucket-pct" style="color:' + color + '">' + agg.percent.toFixed(1) + '%</span></div>' +
			'<div class="progress"><div class="fill" style="width:' + Math.min(agg.percent, 100) + '%;background:' + color + '"></div></div>' +
			'<div class="bucket-meta"><span>' + agg.contributors.map(function (c) { return esc(c.label) + ' ' + c.percent.toFixed(0) + '%'; }).join(' · ') + '</span></div></div>';
		html += '<div class="stats-grid" style="margin-top:12px">' +
			agg.contributors.map(function (c) {
				return '<div class="stat-card"><div class="stat-value">' + c.percent.toFixed(0) + '%</div><div class="stat-label">' + esc(c.label) + ' ' + esc(c.windowLabel) + '</div></div>';
			}).join('') +
			'<div class="stat-card"><div class="stat-value">' + (d.cumulativeRequests || 0) + '</div><div class="stat-label">Requests</div></div>' +
			'<div class="stat-card"><div class="stat-value">' + formatTokens(d.cumulativeTokens || 0) + '</div><div class="stat-label">Tokens</div></div>' +
			'</div></div></div>';
		contents.push(html);
	}

	// Providers tab: detection state + per-provider on/off.
	tabs.push('<div class="tab" data-tab="tab-providers">Providers</div>');
	let provHtml = '<div class="tab-content" id="tab-providers" style="display:none"><div class="section"><div class="section-title">Detected providers</div>';
	providers.forEach(function (p) {
		const status = !p.detected ? 'Not detected' : p.enabled ? (p.error ? 'Error' : 'Connected') : 'Disabled';
		const dotColor = !p.detected ? '#6c757d' : !p.enabled ? '#6c757d' : p.error ? '#ff6b6b' : '#51cf66';
		provHtml += '<div class="provider-card"><div class="provider-head">' +
			'<span class="provider-name"><span class="dot" style="display:inline-block;width:8px;height:8px;border-radius:50%;background:' + dotColor + '"></span>' + esc(p.label) + '<span class="badge">' + status + '</span></span>' +
			'<label class="toggle"><input type="checkbox" data-provider="' + p.id + '"' + (p.enabled ? ' checked' : '') + (p.detected ? '' : ' disabled') + '> Enabled</label>' +
			'</div>';
		if (!p.detected && p.detectionReason) provHtml += '<div class="provider-sub">' + esc(p.detectionReason) + '</div>';
		else if (p.error) provHtml += '<div class="provider-sub">⚠️ ' + esc(p.error) + '</div>';
		else if (p.detected && p.enabled && p.snapshot) provHtml += '<div class="provider-sub">Updated ' + timeAgo(p.snapshot.fetchedAt) + '</div>';
		provHtml += '</div>';
	});
	provHtml += '<p class="hint">Disabled providers are not polled and do not count towards the status bar total.</p></div></div>';
	contents.push(provHtml);

	// Mapping tab (routatic only).
	const routatic = providers.filter(function (p) { return p.id === 'routatic' && p.detected; })[0];
	if (routatic) {
		tabs.push('<div class="tab" data-tab="tab-mapping">Mapping</div>');
		const mappings = d.modelMappings || [];
		let table = '<table class="mapping-table"><thead><tr><th>Claude</th><th></th><th>OpenCode</th><th>Family</th></tr></thead><tbody>';
		mappings.forEach(function (m, k) {
			table += '<tr><td>' + esc(m.claudeModel) + '</td><td class="arrow">→</td><td><input class="mapping-input" data-idx="' + k + '" value="' + esc(m.openCodeModel) + '"></td><td><span class="badge">' + esc(m.family) + '</span></td></tr>';
		});
		table += '</tbody></table>';
		contents.push('<div class="tab-content" id="tab-mapping" style="display:none"><div class="section"><div class="section-title">Model mapping (Claude → OpenCode)</div>' + table + '<p class="hint">Edit OpenCode model names directly. Changes persist across sessions.</p></div></div>');
	}

	// Settings tab.
	const cfg = d.config || {};
	const sel = function (val, opt) { return val === opt ? ' selected' : ''; };
	tabs.push('<div class="tab" data-tab="tab-settings">⚙</div>');
	let s = '<div class="tab-content" id="tab-settings" style="display:none"><div class="section"><div class="section-title">Status bar</div>';
	s += '<div class="setting-row"><span class="setting-label">Countdown window</span><select class="setting-control" data-key="claude-usage-monitor.statusBar"><option value="5h"' + sel(cfg.statusBar, '5h') + '>Short (5h)</option><option value="7d"' + sel(cfg.statusBar, '7d') + '>Long (7d)</option><option value="both"' + sel(cfg.statusBar, 'both') + '>Both</option></select></div>';
	s += '<div class="setting-row"><span class="setting-label">Percentage source</span><select class="setting-control" data-key="claude-usage-monitor.statusBarColorFrom"><option value="5h"' + sel(cfg.colorFrom, '5h') + '>Short window</option><option value="7d"' + sel(cfg.colorFrom, '7d') + '>Long window</option><option value="max"' + sel(cfg.colorFrom, 'max') + '>Highest</option></select></div>';
	s += '<div class="setting-row"><span class="setting-label">Combine providers by</span><select class="setting-control" data-key="claude-usage-monitor.statusBarAggregate"><option value="average"' + sel(cfg.aggregate, 'average') + '>Average</option><option value="max"' + sel(cfg.aggregate, 'max') + '>Highest</option><option value="perProvider"' + sel(cfg.aggregate, 'perProvider') + '>Show each</option></select></div>';
	s += '<div class="setting-row"><span class="setting-label"><span class="color-dot" style="background:#ffd93d"></span>Warning %</span><input type="number" class="setting-input" data-key="claude-usage-monitor.warningThreshold" min="1" max="99" value="' + warnT + '"></div>';
	s += '<div class="setting-row"><span class="setting-label"><span class="color-dot" style="background:#ff6b6b"></span>Error %</span><input type="number" class="setting-input" data-key="claude-usage-monitor.errorThreshold" min="1" max="100" value="' + errT + '"></div>';
	s += '<div class="setting-row"><span class="setting-label">Clock format</span><select class="setting-control" data-key="claude-usage-monitor.clockFormat"><option value="auto"' + sel(cfg.clockFmt, 'auto') + '>Auto</option><option value="12h"' + sel(cfg.clockFmt, '12h') + '>12h</option><option value="24h"' + sel(cfg.clockFmt, '24h') + '>24h</option></select></div>';
	s += '<div class="section-title" style="margin-top:16px">Codex</div>';
	s += '<div class="setting-row"><span class="setting-label">Binary path (blank = auto)</span><input type="text" class="setting-input wide" data-key="claude-usage-monitor.codexPath" value="' + esc(cfg.codexPath || '') + '" placeholder="auto-detected"></div>';
	s += '<div class="section-title" style="margin-top:16px">routatic</div>';
	s += '<div class="setting-row"><span class="setting-label">Database path (blank = default)</span><input type="text" class="setting-input wide" data-key="claude-usage-monitor.routaticDbPath" value="' + esc(cfg.routaticDbPath || '') + '" placeholder="~/.local/share/routatic-proxy/data.db"></div>';
	s += '<div class="setting-row"><span class="setting-label">5-hour budget ($)</span><input type="number" class="setting-input" data-key="claude-usage-monitor.routaticLimits.fiveHour" min="1" value="' + (cfg.routaticLimits ? cfg.routaticLimits.fiveHour : 12) + '"></div>';
	s += '<div class="setting-row"><span class="setting-label">Weekly budget ($)</span><input type="number" class="setting-input" data-key="claude-usage-monitor.routaticLimits.weekly" min="1" value="' + (cfg.routaticLimits ? cfg.routaticLimits.weekly : 30) + '"></div>';
	s += '<div class="setting-row"><span class="setting-label">Monthly budget ($)</span><input type="number" class="setting-input" data-key="claude-usage-monitor.routaticLimits.monthly" min="1" value="' + (cfg.routaticLimits ? cfg.routaticLimits.monthly : 60) + '"></div>';
	s += '<p class="hint">routatic usage is read straight from its SQLite database — the proxy does not need to be running.</p>';
	s += '</div></div>';
	contents.push(s);

	document.getElementById('tabs').innerHTML = tabs.join('');
	document.getElementById('content').innerHTML = contents.join('');

	document.querySelectorAll('.tab').forEach(function (tab) {
		tab.addEventListener('click', function () { switchTab(tab.dataset.tab); });
	});
	document.querySelectorAll('.setting-control, .setting-input').forEach(function (el) {
		el.addEventListener('change', function () {
			vscode.postMessage({ command: 'updateSetting', key: el.dataset.key, value: el.type === 'number' ? Number(el.value) : el.value });
		});
	});
	document.querySelectorAll('.mapping-input').forEach(function (el) {
		el.addEventListener('change', function () {
			vscode.postMessage({ command: 'updateMapping', idx: Number(el.dataset.idx), value: el.value });
		});
	});
	document.querySelectorAll('input[data-provider]').forEach(function (el) {
		el.addEventListener('change', function () {
			vscode.postMessage({ command: 'toggleProvider', provider: el.dataset.provider, value: el.checked });
		});
	});

	const ids = tabs.map(function (t) { return t.match(/data-tab="([^"]+)"/)[1]; });
	switchTab(ids.indexOf(activeTab) >= 0 ? activeTab : ids[0]);
}

window.addEventListener('message', function (event) {
	if (event.data && event.data.type === 'update') render(event.data.data);
});

vscode.postMessage({ command: 'ready' });
</script>
</body>
</html>`;
}

export class UsagePanel {
	private panel: vscode.WebviewPanel | undefined;
	private lastCombined: CombinedState | null = null;
	private configSub: vscode.Disposable;

	constructor(
		private readonly extensionUri: vscode.Uri,
		private readonly onMappingsChanged: (
			mappings: CombinedState['modelMappings'],
		) => Promise<void>,
	) {
		this.configSub = vscode.workspace.onDidChangeConfiguration((e) => {
			if (e.affectsConfiguration(CONFIG_SECTION) && this.panel) {
				this.sendData();
			}
		});
	}

	private sendData(): void {
		if (!this.panel || !this.lastCombined) {
			return;
		}
		const cfg = readConfig();
		const combined = this.lastCombined;
		this.panel.webview.postMessage({
			type: 'update',
			data: {
				providers: combined.providers.map((p) => ({
					...p,
					aggregatePercent:
						combined.aggregate.contributors.find((c) => c.id === p.id)?.percent ?? null,
				})),
				aggregate: combined.aggregate,
				cumulativeTokens: combined.cumulativeTokens,
				cumulativeRequests: combined.cumulativeRequests,
				modelMappings: combined.modelMappings,
				fetchedAt: combined.fetchedAt,
				warnT: cfg.warningThreshold,
				errT: cfg.errorThreshold,
				config: {
					statusBar: cfg.mode,
					colorFrom: cfg.colorSource,
					aggregate: cfg.aggregate,
					clockFmt: cfg.clockFormat,
					codexPath: cfg.codexPath,
					routaticDbPath: cfg.routaticDbPath,
					routaticLimits: cfg.routaticLimits,
				},
			},
		});
	}

	show(combined: CombinedState): void {
		this.lastCombined = combined;
		if (this.panel) {
			this.sendData();
			this.panel.reveal(vscode.ViewColumn.One, true);
			return;
		}
		this.panel = vscode.window.createWebviewPanel(
			'claudeUsage',
			'Usage Monitor',
			{ viewColumn: vscode.ViewColumn.One, preserveFocus: true },
			{ enableScripts: true, retainContextWhenHidden: true },
		);
		this.panel.iconPath = vscode.Uri.joinPath(this.extensionUri, 'resources', 'icon.png');
		this.panel.webview.html = buildShellHtml();
		this.panel.webview.onDidReceiveMessage(async (msg) => {
			if (msg.command === 'ready') {
				this.sendData();
			} else if (msg.command === 'refresh') {
				vscode.commands.executeCommand('claude-usage-monitor.refresh');
			} else if (msg.command === 'updateSetting') {
				await vscode.workspace
					.getConfiguration()
					.update(msg.key, msg.value, vscode.ConfigurationTarget.Global);
			} else if (msg.command === 'toggleProvider') {
				await setProviderEnabled(msg.provider as ProviderId, Boolean(msg.value));
				vscode.commands.executeCommand('claude-usage-monitor.refresh');
			} else if (msg.command === 'updateMapping') {
				const mappings = [...(this.lastCombined?.modelMappings ?? [])];
				if (mappings[msg.idx]) {
					mappings[msg.idx] = { ...mappings[msg.idx], openCodeModel: msg.value };
					await this.onMappingsChanged(mappings);
				}
			}
		});
		this.panel.onDidDispose(() => {
			this.panel = undefined;
		});
	}

	update(combined: CombinedState): void {
		this.lastCombined = combined;
		this.sendData();
	}

	dispose(): void {
		this.panel?.dispose();
		this.configSub.dispose();
	}
}
