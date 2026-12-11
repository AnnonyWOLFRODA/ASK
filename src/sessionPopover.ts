import * as vscode from 'vscode';
import { CONFIG_SECTION, readConfig, setProviderEnabled } from './config';
import type { AgentSession } from './core/agentCoordinator';
import type { KitProfileCatalog } from './core/kitManager';
import type { ResourceLock } from './core/lockEngine';
import type { AuthorizationMandate } from './core/mandateManager';
import type { MissionApprovalRequest, MissionRecord } from './core/orchestrator';
import type { PeerDirectoryEntry, PeerMessageEnvelope } from './core/peerBus';
import type { AskPolicyConfig } from './core/policyConfig';
import type { AssistantRecommendation, DiscoveredModelInfo, SharedFinding } from './core/projectGraph';
import type { EngineHealthStatus } from './core/providerAdapters';
import type { StoredNotification } from './core/stateStore';
import type { ConnectorStatus } from './kanban/hub';
import type { KanbanSource, KanbanStatus, KanbanTask } from './kanban/types';
import type { ProviderId } from './providers/types';
import type { CombinedState } from './registry';

export interface PanelProtectionFile {
	label: string;
	scope: 'workspace' | 'global';
	targetPath: string;
	configured: boolean;
}

export interface PanelProtectionSummary {
	workspaceConfigured: number;
	workspaceTotal: number;
	globalConfigured: number;
	globalTotal: number;
	hooksEnforced: boolean;
	mcpConfigured: boolean;
	files: PanelProtectionFile[];
}

export interface PanelAvailableModel extends DiscoveredModelInfo {
	family: string;
	connected: boolean;
}

export interface PanelSupervisionData {
	agents: AgentSession[];
	historicalAgents?: AgentSession[];
	historicalAgentsTotal?: number;
	agentSummary?: { active: number; historical: number; zombies: number; total: number };
	locks: ResourceLock[];
	kanbanTasks: KanbanTask[];
	kanbanConnectors: ConnectorStatus[];
	findings: SharedFinding[];
	recommendation: AssistantRecommendation;
	notifications: StoredNotification[];
	daemonUrl: string | null;
	listeningUrls?: string[];
	daemonDetached?: boolean;
	protection?: PanelProtectionSummary;
	availableModels?: PanelAvailableModel[];
	missions?: MissionRecord[];
	approvals?: MissionApprovalRequest[];
	mandates?: AuthorizationMandate[];
	peers?: PeerDirectoryEntry[];
	peerMessages?: PeerMessageEnvelope[];
	policy?: AskPolicyConfig;
	profiles?: KitProfileCatalog;
	engines?: EngineHealthStatus[];
}

export interface PanelActionHandlers {
	onMappingsChanged: (mappings: CombinedState['modelMappings']) => Promise<void>;
	onAgentAction?: (agentId: string, action: 'approve' | 'reject' | 'pause' | 'stop' | 'mark_read') => Promise<void>;
	onMarkAllAgentsRead?: () => Promise<void>;
	onScanAgents?: () => Promise<void>;
	onReleaseLock?: (lockPath: string) => Promise<void>;
	onReleaseAllLocks?: () => Promise<void>;
	onCreateTask?: (title: string) => Promise<void>;
	onMoveTask?: (taskId: string, status: KanbanStatus) => Promise<void>;
	onSyncKanban?: () => Promise<void>;
	onConnectKanbanProvider?: (provider: KanbanSource) => Promise<void>;
	onTestKanbanProvider?: (provider: KanbanSource) => Promise<void>;
	onDisconnectKanbanProvider?: (provider: KanbanSource) => Promise<void>;
	onAckNotification?: (id: string) => Promise<void>;
	onAckAllNotifications?: () => Promise<void>;
	onCopyMcpConfig?: () => Promise<void>;
	onIntegrationAction?: (action: string) => Promise<void>;
	onRunDoctor?: () => Promise<void>;
	onCreateMission?: (input: { title: string; objective: string; startImmediately: boolean }) => Promise<void>;
	onMissionAction?: (missionId: string, action: 'start' | 'pause' | 'resume' | 'cancel' | 'consolidate') => Promise<void>;
	onCloseMission?: (missionId: string, reason: 'abandoned' | 'superseded' | 'partial_complete') => Promise<void>;
	onReassignTask?: (
		missionId: string,
		taskId: string,
		assignment: { provider?: string; engine?: string; model?: string; effort?: string },
	) => Promise<void>;
	onDecideApproval?: (
		approvalId: string,
		decision: 'approved' | 'rejected',
		opts?: { persistAsMandate?: boolean },
	) => Promise<void>;
	onGrantDevMandates?: () => Promise<void>;
	onRevokeMandate?: (mandateId: string) => Promise<void>;
	onGeneratePairingQr?: () => Promise<void>;
	onSyncProfile?: (profile: string) => Promise<void>;
	onInstallUpdateAsk?: () => Promise<void>;
}

/** Builds the complete self-contained HTML shell for ASK — Agent Supervision Kernel. */
export function buildShellHtml(): string {
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>ASK — Agent Supervision Kernel</title>
<style>
* { margin:0; padding:0; box-sizing:border-box; }
body {
	font-family: var(--vscode-font-family);
	font-size: 13px;
	color: var(--vscode-foreground);
	background: var(--vscode-editor-background);
	padding: 16px 20px 28px;
	max-width: 820px;
}
.ask-header { display:flex; justify-content:space-between; align-items:flex-start; gap:12px; flex-wrap:wrap; margin-bottom:10px; }
.ask-brand { display:flex; align-items:baseline; gap:8px; flex-wrap:wrap; }
.ask-brand h1 { font-size: 17px; font-weight: 700; letter-spacing: -0.01em; }
.ask-brand .brand-tag { font-size: 10px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.06em; padding: 2px 6px; border-radius: 3px; background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); }
.subtitle { color: var(--vscode-descriptionForeground); font-size: 11px; margin-bottom: 12px; display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
.tabs { display:flex; gap:2px; margin-bottom:14px; border-bottom:1px solid var(--vscode-panel-border); flex-wrap:wrap; }
.tab { padding:8px 12px; cursor:pointer; font-size:12px; font-weight:500; color:var(--vscode-descriptionForeground); border-bottom:2px solid transparent; transition:all 0.15s; user-select:none; display:inline-flex; align-items:center; gap:6px; border-radius:3px 3px 0 0; }
.tab:hover { color:var(--vscode-foreground); background:var(--vscode-list-hoverBackground,rgba(128,128,128,0.08)); }
.tab:focus { outline:1px solid var(--vscode-focusBorder); outline-offset:-1px; }
.tab.active { color:var(--vscode-foreground); border-bottom-color:var(--vscode-focusBorder); font-weight:600; }
.tab .pill-count { font-size:10px; padding:1px 5px; border-radius:10px; background:var(--vscode-badge-background); color:var(--vscode-badge-foreground); }
.section { margin-bottom:16px; }
.section-title { font-size:11px; font-weight:600; color:var(--vscode-descriptionForeground); text-transform:uppercase; letter-spacing:0.05em; margin-bottom:10px; display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; }
.grid-2 { display:grid; grid-template-columns:repeat(auto-fit,minmax(320px,1fr)); gap:10px; }
.bucket { margin-bottom:11px; }
.bucket:last-child { margin-bottom:0; }
.bucket-header { display:flex; justify-content:space-between; align-items:baseline; margin-bottom:4px; gap:8px; }
.bucket-label { font-weight:600; font-size:12px; }
.bucket-pct { font-weight:700; font-size:13px; white-space:nowrap; }
.progress { width:100%; height:6px; background:var(--vscode-editorWidget-border,rgba(128,128,128,0.28)); border-radius:4px; overflow:hidden; margin-bottom:3px; }
.fill { height:100%; border-radius:4px; transition:width 0.3s; }
.bucket-meta { font-size:11px; color:var(--vscode-descriptionForeground); display:flex; justify-content:space-between; gap:8px; flex-wrap:wrap; }
.reset-countdown { cursor:help; border-bottom:1px dotted var(--vscode-descriptionForeground); }
.sub-section { margin-top:8px; padding-top:8px; border-top:1px solid var(--vscode-panel-border); }
.row { display:flex; justify-content:space-between; padding:3px 0; font-size:12px; gap:12px; }
.label { color:var(--vscode-descriptionForeground); font-size:11px; }
.value { font-weight:600; text-align:right; font-size:12px; }
.no-data { color:var(--vscode-descriptionForeground); font-size:12px; font-style:italic; padding:8px 0; }
.banner { margin-top:8px; padding:8px 10px; border-radius:4px; font-size:12px; word-break:break-word; }
.error-banner { margin-top:8px; padding:8px 10px; background:rgba(255,217,61,0.12); border-left:3px solid #ffd93d; border-radius:4px; font-size:12px; word-break:break-word; }
.confirm-banner { margin-top:8px; padding:8px 10px; background:rgba(255,107,107,0.12); border:1px solid rgba(255,107,107,0.45); border-radius:4px; font-size:12px; display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; }
.badge { font-size:10px; background:var(--vscode-badge-background); color:var(--vscode-badge-foreground); padding:2px 6px; border-radius:3px; font-weight:600; display:inline-block; }
.badge-warn { background:rgba(255,217,61,0.18); color:#e6a700; }
.badge-err { background:rgba(255,107,107,0.2); color:#ff6b6b; }
.badge-ok { background:rgba(81,207,102,0.18); color:#37b24d; }
.badge-info { background:rgba(77,171,247,0.2); color:#4dabf7; }
.badge-unread { background:rgba(32,201,151,0.22); color:#20c997; border:1px solid rgba(32,201,151,0.45); }
.badge-muted { background:rgba(134,142,150,0.2); color:var(--vscode-descriptionForeground); }
.badge-confidence { background:transparent; border:1px solid var(--vscode-panel-border); color:var(--vscode-descriptionForeground); font-weight:500; }
.legend-strip { display:flex; gap:10px; flex-wrap:wrap; font-size:10px; color:var(--vscode-descriptionForeground); margin-bottom:8px; align-items:center; }
.legend-item { display:inline-flex; align-items:center; gap:4px; }
.legend-dot { width:7px; height:7px; border-radius:50%; display:inline-block; }
.connector-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(240px,1fr)); gap:8px; margin-bottom:10px; }
.model-list { max-height:220px; overflow-y:auto; border:1px solid var(--vscode-panel-border); border-radius:4px; margin-top:8px; }
.model-group-hdr { padding:5px 8px; font-size:10px; font-weight:700; text-transform:uppercase; color:var(--vscode-descriptionForeground); background:var(--vscode-editorWidget-background,rgba(128,128,128,0.08)); border-bottom:1px solid var(--vscode-panel-border); }
.model-row { display:flex; justify-content:space-between; align-items:center; gap:8px; padding:5px 8px; border-bottom:1px solid var(--vscode-panel-border); font-size:11px; flex-wrap:wrap; }
.model-row:last-child { border-bottom:none; }
.card { background:var(--vscode-editorWidget-background,transparent); border:1px solid var(--vscode-panel-border); border-radius:6px; padding:10px 12px; margin-bottom:10px; }
.card-head { display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap; }
.card-title { font-weight:600; display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
.card-sub { font-size:11px; color:var(--vscode-descriptionForeground); margin-top:4px; word-break:break-word; line-height:1.45; }
.card-actions { display:flex; gap:6px; margin-top:8px; flex-wrap:wrap; align-items:center; }
.filter-bar { display:flex; gap:6px; flex-wrap:wrap; align-items:center; margin-bottom:10px; }
.filter-pill { background:transparent; border:1px solid var(--vscode-panel-border); color:var(--vscode-descriptionForeground); padding:3px 9px; font-size:11px; border-radius:12px; cursor:pointer; }
.filter-pill:hover { color:var(--vscode-foreground); border-color:var(--vscode-focusBorder); }
.filter-pill.active { background:var(--vscode-button-background); color:var(--vscode-button-foreground); border-color:var(--vscode-button-background); }
.mapping-table { width:100%; border-collapse:collapse; font-size:12px; }
.mapping-table th { text-align:left; font-size:10px; text-transform:uppercase; color:var(--vscode-descriptionForeground); padding:4px 6px; border-bottom:1px solid var(--vscode-panel-border); }
.mapping-table td { padding:5px 6px; border-bottom:1px solid var(--vscode-panel-border); }
.mapping-table .arrow { color:var(--vscode-descriptionForeground); text-align:center; width:20px; }
.mapping-input { background:var(--vscode-input-background); color:var(--vscode-input-foreground); border:1px solid var(--vscode-input-border,#3c3c3c); border-radius:3px; padding:4px 7px; font-size:12px; width:170px; font-family:var(--vscode-font-family); }
.mapping-input:focus { border-color:var(--vscode-focusBorder); outline:none; }
.hint { font-size:11px; color:var(--vscode-descriptionForeground); margin-top:6px; line-height:1.4; }
.refresh-btn { background:none; border:1px solid var(--vscode-panel-border); border-radius:3px; cursor:pointer; color:var(--vscode-descriptionForeground); font-size:11px; padding:2px 8px; }
.refresh-btn:hover { color:var(--vscode-foreground); border-color:var(--vscode-focusBorder); }
.setting-row { display:flex; justify-content:space-between; align-items:center; padding:5px 0; gap:12px; border-bottom:1px solid var(--vscode-panel-border); }
.setting-row:last-child { border-bottom:none; }
.setting-label { font-size:12px; display:flex; align-items:center; gap:6px; }
.setting-control { background:var(--vscode-dropdown-background); color:var(--vscode-dropdown-foreground); border:1px solid var(--vscode-dropdown-border,#3c3c3c); border-radius:3px; padding:4px 6px; font-size:12px; font-family:var(--vscode-font-family); }
.setting-input { background:var(--vscode-input-background); color:var(--vscode-input-foreground); border:1px solid var(--vscode-input-border,#3c3c3c); border-radius:3px; padding:4px 6px; font-size:12px; width:76px; text-align:right; font-family:var(--vscode-font-family); }
.setting-input.wide { width:240px; text-align:left; }
.setting-input:focus, .setting-control:focus { border-color:var(--vscode-focusBorder); outline:none; }
.color-dot { width:8px; height:8px; border-radius:50%; display:inline-block; }
.toggle { display:inline-flex; align-items:center; gap:6px; font-size:12px; cursor:pointer; }
.toggle input { cursor:pointer; }
.toggle input:disabled { cursor:not-allowed; }
.btn { background:var(--vscode-button-background); color:var(--vscode-button-foreground); border:none; padding:4px 10px; font-size:11px; border-radius:3px; cursor:pointer; }
.btn:hover { background:var(--vscode-button-hoverBackground); }
.btn-secondary { background:var(--vscode-button-secondaryBackground,#3a3d41); color:var(--vscode-button-secondaryForeground,#fff); }
.btn-secondary:hover { background:var(--vscode-button-secondaryHoverBackground,#45494e); }
.btn-danger { background:#c92a2a; color:#fff; }
.btn-danger:hover { background:#e03131; }
.icon-btn { background:none; border:none; cursor:pointer; color:var(--vscode-descriptionForeground); font-size:12px; padding:2px 6px; }
.icon-btn:hover { color:var(--vscode-errorForeground,#f48771); }
.add-mapping-form { display:flex; gap:6px; margin-top:8px; flex-wrap:wrap; align-items:center; }
.add-mapping-form input { flex:1; min-width:130px; }
details.ask-details { margin-top:8px; }
details.ask-details summary { cursor:pointer; font-size:11px; color:var(--vscode-descriptionForeground); user-select:none; padding:4px 0; }
details.ask-details summary:hover { color:var(--vscode-foreground); }
.ask-textarea { background:var(--vscode-input-background); color:var(--vscode-input-foreground); border:1px solid var(--vscode-input-border,#3c3c3c); border-radius:3px; padding:6px 8px; font-size:12px; width:100%; font-family:var(--vscode-font-family); resize:vertical; min-height:54px; }
.ask-textarea:focus { border-color:var(--vscode-focusBorder); outline:none; }
.dag-task { border-left:2px solid var(--vscode-panel-border); padding:6px 0 6px 10px; margin-top:8px; }
.dag-task.status-completed { border-left-color:#37b24d; }
.dag-task.status-running, .dag-task.status-qualifying { border-left-color:#4dabf7; }
.dag-task.status-waiting_approval { border-left-color:#ffd93d; }
.dag-task.status-failed { border-left-color:#ff6b6b; }
.log-box { background:var(--vscode-textCodeBlock-background,rgba(128,128,128,0.12)); border:1px solid var(--vscode-panel-border); border-radius:4px; padding:6px 8px; font-family:var(--vscode-editor-font-family,monospace); font-size:11px; max-height:140px; overflow-y:auto; white-space:pre-wrap; word-break:break-word; margin-top:6px; }
code { background:var(--vscode-textCodeBlock-background,rgba(128,128,128,0.16)); padding:1px 4px; border-radius:3px; font-size:11px; }
a.task-link { color:var(--vscode-textLink-foreground); text-decoration:none; }
a.task-link:hover { text-decoration:underline; }
</style>
</head>
<body>
<div class="ask-header">
	<div class="ask-brand">
		<h1>ASK — Agent Supervision Kernel</h1>
		<span class="brand-tag">ASK Core</span>
	</div>
	<button class="refresh-btn" id="btn-refresh" title="Refresh quotas, processes, and boards now">↻ Refresh</button>
</div>
<div class="subtitle">
	<span id="updated-at">Loading...</span>
	<span id="daemon-pill"></span>
</div>
<div class="tabs" id="tabs" role="tablist" aria-label="ASK Supervision Sections"></div>
<div id="content"></div>

<script>
const vscode = acquireVsCodeApi();
const savedState = vscode.getState();
let activeTab = (savedState && savedState.activeTab) || 'tab-missions';
let missionStatusFilter = (savedState && savedState.missionStatusFilter) || 'all';
let missionSearchQuery = (savedState && savedState.missionSearchQuery) || '';
let collapsedSections = (savedState && savedState.collapsedSections) || {};
let historyAgentPage = 0;
let agentStateFilter = (savedState && savedState.agentStateFilter) || 'active';
let taskStatusFilter = (savedState && savedState.taskStatusFilter) || 'all';
let taskSourceFilter = (savedState && savedState.taskSourceFilter) || 'all';
let taskProjectFilter = (savedState && savedState.taskProjectFilter) || 'all';
let taskSearchQuery = (savedState && savedState.taskSearchQuery) || '';
let taskConnectorsExpanded = (savedState && typeof savedState.taskConnectorsExpanded === 'boolean') ? savedState.taskConnectorsExpanded : null;
let activitySevFilter = (savedState && savedState.activitySevFilter) || 'all';
let activityCatFilter = (savedState && savedState.activityCatFilter) || 'all';
let activityShowAcked = Boolean(savedState && savedState.activityShowAcked);
let modelProviderFilter = (savedState && savedState.modelProviderFilter) || 'connected';
let modelCompatFilter = (savedState && savedState.modelCompatFilter) || 'all';
let modelSearchQuery = (savedState && savedState.modelSearchQuery) || '';
let draftMappingSource = '';
let draftMappingTarget = '';
let draftMissionTitle = '';
let draftMissionObjective = '';
let pendingConfirmStopId = null;
let pendingConfirmReleaseAll = false;
let pendingConfirmApplyHooks = false;
let lastRenderData = null;

function persistUiState() {
	try {
		vscode.setState({
			activeTab: activeTab,
			missionStatusFilter: missionStatusFilter,
			missionSearchQuery: missionSearchQuery,
			collapsedSections: collapsedSections,
			agentStateFilter: agentStateFilter,
			taskStatusFilter: taskStatusFilter,
			taskSourceFilter: taskSourceFilter,
			taskProjectFilter: taskProjectFilter,
			taskSearchQuery: taskSearchQuery,
			taskConnectorsExpanded: taskConnectorsExpanded,
			activitySevFilter: activitySevFilter,
			activityCatFilter: activityCatFilter,
			activityShowAcked: activityShowAcked,
			modelProviderFilter: modelProviderFilter,
			modelCompatFilter: modelCompatFilter,
			modelSearchQuery: modelSearchQuery
		});
	} catch (e) {}
}

function esc(s) {
	return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
		return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
	});
}

function timeAgo(dateStr) {
	if (!dateStr) return 'unknown';
	const sec = Math.floor((Date.now() - new Date(dateStr).getTime()) / 1000);
	if (sec < 60) return 'just now';
	if (sec < 3600) return Math.floor(sec / 60) + 'm ago';
	if (sec < 86400) return Math.floor(sec / 3600) + 'h ago';
	return Math.floor(sec / 86400) + 'd ago';
}

function formatExactDate(dateStr, clockFmt) {
	if (!dateStr) return 'Unknown timestamp';
	const d = new Date(dateStr);
	if (isNaN(d.getTime())) return 'Unknown timestamp';
	const hour12 = clockFmt === '12h' ? true : clockFmt === '24h' ? false : undefined;
	const localStr = d.toLocaleString(undefined, {
		weekday: 'short',
		year: 'numeric',
		month: 'short',
		day: 'numeric',
		hour: '2-digit',
		minute: '2-digit',
		second: '2-digit',
		hour12: hour12
	});
	return localStr + ' (' + d.toISOString() + ')';
}

function formatTimeRemaining(resetsAt, clockFmt) {
	if (!resetsAt) return 'unknown';
	const ms = new Date(resetsAt).getTime() - Date.now();
	if (ms <= 0) return 'resetting now';
	const totalMin = Math.floor(ms / 60000);
	const h = Math.floor(totalMin / 60);
	const m = totalMin % 60;
	if (h >= 24) {
		const hour12 = clockFmt === '12h' ? true : clockFmt === '24h' ? false : undefined;
		return new Date(resetsAt).toLocaleString(undefined, {
			weekday: 'short',
			hour: 'numeric',
			minute: '2-digit',
			hour12: hour12
		});
	}
	return h > 0 ? h + 'h ' + m + 'm' : m + 'm';
}

function formatTokens(tokens) {
	if (tokens >= 1e9) return (tokens / 1e9).toFixed(2) + 'B';
	if (tokens >= 1e6) return (tokens / 1e6).toFixed(1) + 'M';
	if (tokens >= 1000) return (tokens / 1000).toFixed(1) + 'K';
	return '' + tokens;
}

function barColor(pct, warnT, errT) {
	if (pct >= errT) return '#ff6b6b';
	if (pct >= warnT) return '#ffd93d';
	return '#37b24d';
}

function windowRow(w, warnT, errT, clockFmt) {
	const isUnknown = w.confidence === 'unknown';
	const color = isUnknown ? '#868e96' : barColor(w.percent, warnT, errT);
	const right = isUnknown ? (w.detail ? esc(w.detail) : 'Unknown') : (w.detail ? esc(w.detail) : w.percent.toFixed(1) + '%');
	const burnTxt = (!isUnknown && w.burnRatePerHour && w.burnRatePerHour > 0) ? (' · ' + w.burnRatePerHour.toFixed(1) + '%/h') : '';
	let exhaustHtml = '';
	if (!isUnknown && w.willExhaustBeforeReset) {
		const exhaustTitle = w.estimatedExhaustionAt ? ('Estimated exhaustion: ' + formatExactDate(w.estimatedExhaustionAt, clockFmt)) : 'Projected to reach 100% before reset';
		exhaustHtml = ' <span class="badge badge-warn reset-countdown" title="' + esc(exhaustTitle) + '">exhausts early</span>';
	}
	let confBadge = '';
	if (w.confidence === 'verified') {
		confBadge = ' <span class="badge badge-ok" title="Verified from official provider quota source">Verified</span>';
	} else if (w.confidence === 'estimated') {
		confBadge = ' <span class="badge badge-confidence" title="Estimated from local cost/usage telemetry">Estimated</span>';
	} else if (w.confidence === 'unknown') {
		confBadge = ' <span class="badge badge-confidence" title="Provider does not expose a reliable quota endpoint">Unknown</span>';
	}
	const left = (isUnknown ? 'Quota state unavailable' : (w.detail ? w.percent.toFixed(1) + '% used' : '')) + burnTxt;
	let resetHtml = '';
	if (w.resetsAt) {
		const exactResetTitle = 'Exact reset: ' + formatExactDate(w.resetsAt, clockFmt);
		resetHtml = '<span class="reset-countdown" title="' + esc(exactResetTitle) + '">↻ ' + esc(formatTimeRemaining(w.resetsAt, clockFmt)) + '</span>';
	}
	return '<div class="bucket">' +
		'<div class="bucket-header"><span class="bucket-label">' + esc(w.label) +
		(w.secondary ? '<span class="badge">extra</span>' : '') + confBadge + exhaustHtml +
		'</span><span class="bucket-pct" style="color:' + color + '">' + right + '</span></div>' +
		'<div class="progress"><div class="fill" style="width:' + (isUnknown ? 0 : Math.min(w.percent, 100)) + '%;background:' + color + '"></div></div>' +
		'<div class="bucket-meta"><span>' + esc(left) + '</span><span>' + resetHtml + '</span></div>' +
		'</div>';
}

function rowsHtml(rows) {
	return rows.map(function (r) {
		return '<div class="row"><span class="label">' + esc(r.label) + '</span><span class="value">' + esc(r.value) + '</span></div>';
	}).join('');
}

function resolveAgentIndicator(a) {
	if (!a) return 'idle';
	const ind = a.indicator;
	if (ind === 'waiting_input') {
		return (a.stateConfidence === 'confirmed' || (a.pendingApproval && !a.pendingApproval.decision)) ? 'waiting_input' : 'working';
	}
	if (ind === 'working' || ind === 'completed_unread' || ind === 'idle' || ind === 'blocked' || ind === 'failed' || ind === 'disconnected') {
		return ind;
	}
	if (a.pendingApproval && !a.pendingApproval.decision && a.stateConfidence === 'confirmed') return 'waiting_input';
	if (a.status === 'waiting_approval' && a.stateConfidence === 'confirmed') return 'waiting_input';
	if (a.status === 'blocked') return 'blocked';
	if (a.status === 'error') return 'failed';
	if (a.status === 'disconnected') return 'disconnected';
	if (a.status === 'completed' || a.status === 'stopped') return a.unreadCompletion ? 'completed_unread' : 'idle';
	if (a.status === 'executing_tool' || a.status === 'thinking') return 'working';
	return 'idle';
}

function agentStateMeta(agent) {
	const a = typeof agent === 'string' ? { status: agent } : (agent || {});
	const ind = resolveAgentIndicator(a);
	if (a.status === 'completed' && !a.unreadCompletion && a.indicator !== 'completed_unread') {
		return { key: 'completed', icon: '✓', label: 'Completed', dot: '#6c757d', cls: 'badge-muted', group: 'terminated' };
	}
	if (a.status === 'stopped') {
		return { key: 'stopped', icon: '■', label: 'Stopped', dot: '#6c757d', cls: 'badge-muted', group: 'terminated' };
	}
	if (ind === 'working') return { key: 'working', icon: '●', label: 'Working', dot: '#4dabf7', cls: 'badge-info', group: 'running' };
	if (ind === 'waiting_input') return { key: 'waiting_input', icon: '⏸', label: 'Waiting Input', dot: '#ffd93d', cls: 'badge-warn', group: 'attention' };
	if (ind === 'completed_unread') return { key: 'completed_unread', icon: '✓', label: 'Unread Result', dot: '#20c997', cls: 'badge-unread', group: 'attention' };
	if (ind === 'blocked') return { key: 'blocked', icon: '⛔', label: 'Blocked', dot: '#ff6b6b', cls: 'badge-err', group: 'attention' };
	if (ind === 'failed') return { key: 'failed', icon: '✕', label: 'Failed', dot: '#ff6b6b', cls: 'badge-err', group: 'attention' };
	if (ind === 'disconnected') return { key: 'disconnected', icon: '◌', label: 'Disconnected', dot: '#6c757d', cls: 'badge-muted', group: 'terminated' };
	return { key: 'idle', icon: '○', label: 'Idle', dot: '#868e96', cls: 'badge-muted', group: 'idle' };
}

function confidenceMeta(a) {
	const c = a && a.stateConfidence;
	if (c === 'confirmed') return { label: 'Confirmed', cls: 'badge-ok', title: 'Verified via native hooks, MCP tool call, or session event' };
	if (c === 'inferred') return { label: 'Inferred', cls: 'badge-confidence', title: 'Inferred from OS process / filesystem telemetry; awaiting hook confirmation' };
	return { label: 'Unknown', cls: 'badge-confidence', title: 'Session state confidence is unknown (legacy or stale entry)' };
}

function activityCategory(kind) {
	if (kind === 'intervention_required' || kind === 'lock_conflict') return 'locks';
	if (kind === 'unprotected_file_edit') return 'observations';
	if (kind && kind.indexOf('quota') === 0 || kind === 'predictive_exhaustion') return 'quotas';
	return 'sessions';
}

function switchTab(tabId) {
	activeTab = tabId;
	persistUiState();
	document.querySelectorAll('.tab').forEach(function (t) {
		const isSelected = t.dataset.tab === tabId;
		t.classList.toggle('active', isSelected);
		if (t.setAttribute) t.setAttribute('aria-selected', isSelected ? 'true' : 'false');
	});
	document.querySelectorAll('.tab-content').forEach(function (c) {
		c.style.display = c.id === tabId ? 'block' : 'none';
	});
}

function inferFamilyJs(modelId) {
	const m = String(modelId || '').toLowerCase();
	if (m.indexOf('opus') >= 0) return 'opus';
	if (m.indexOf('sonnet') >= 0) return 'sonnet';
	if (m.indexOf('haiku') >= 0 || m.indexOf('flash') >= 0 || m.indexOf('mini') >= 0) return 'haiku';
	return 'custom';
}

function render(d) {
	lastRenderData = d;
	const warnT = d.warnT || 60, errT = d.errT || 80;
	const cfg = d.config || {};
	const clockFmt = cfg.clockFmt || 'auto';
	const providers = d.providers || [];
	const sup = d.supervision || { agents: [], locks: [], kanbanTasks: [], kanbanConnectors: [], findings: [], notifications: [] };

	const updatedEl = document.getElementById('updated-at');
	if (updatedEl) {
		updatedEl.textContent = d.fetchedAt ? 'Updated ' + timeAgo(d.fetchedAt) : 'No data yet';
		if (updatedEl.setAttribute && d.fetchedAt) {
			updatedEl.setAttribute('title', formatExactDate(d.fetchedAt, clockFmt));
		}
	}

	const protection = sup.protection || { workspaceConfigured: 0, workspaceTotal: 0, globalConfigured: 0, globalTotal: 0, hooksEnforced: false, mcpConfigured: false, files: [] };
	const daemonEl = document.getElementById('daemon-pill');
	if (daemonEl) {
		let pills = '';
		if (sup.daemonUrl) {
			const modeTxt = sup.daemonDetached ? 'Daemon (Detached)' : 'Daemon';
			pills += '<span class="badge badge-ok" title="' + (sup.daemonDetached ? 'Background daemon continues running missions if VS Code closes' : 'Active ASK Core HTTP/SSE daemon') + '">' + modeTxt + ': ' + esc(sup.daemonUrl) + '</span> ';
		} else {
			pills += '<span class="badge badge-muted">Daemon: In-Process</span> ';
		}
		if (protection.hooksEnforced) {
			pills += '<span class="badge badge-ok" title="Lock & approval hooks configured">Hooks: Enforced</span>';
		} else {
			pills += '<span class="badge badge-warn" title="Configure hooks in Agents or Settings so agents honor file locks">Hooks: Advisory Only</span>';
		}
		daemonEl.innerHTML = pills;
	}

	const agents = sup.agents || [];
	const historicalAgents = sup.historicalAgents || [];
	const historicalAgentsTotal = sup.historicalAgentsTotal != null ? sup.historicalAgentsTotal : historicalAgents.length;
	const locks = sup.locks || [];
	const tasks = sup.kanbanTasks || [];
	const connectors = sup.kanbanConnectors || [];
	const notifications = sup.notifications || [];
	const missions = sup.missions || [];
	const approvals = sup.approvals || [];
	const mandates = sup.mandates || [];
	// Strictly human-addressed pending arbitrations at the very top of the hierarchy
	const pendingApprovals = approvals.filter(function (ap) {
		return ap.status === 'pending' && (ap.requestRecipient || 'human') === 'human';
	});
	const activeMissionsCount = missions.filter(function (m) {
		return m.status === 'running' || m.status === 'waiting_approval' || m.status === 'paused';
	}).length;
	const peers = sup.peers || [];
	const peerMessages = sup.peerMessages || [];
	const unreadNotifs = notifications.filter(function (n) { return !n.acked && !n.resolvedAt; }).length;
	const unreadAgents = agents.filter(function (a) { return Boolean(a.unreadCompletion); }).length;
	const activeAgents = agents.filter(function (a) {
		if (typeof a.isActive === 'boolean') return a.isActive;
		return !a.isZombie && a.status !== 'completed' && a.status !== 'stopped' && a.status !== 'disconnected';
	});
	const activeProviders = providers.filter(function (p) { return p.active && p.snapshot; });
	const errorProviders = providers.filter(function (p) { return p.detected && p.enabled && p.error && !p.snapshot; });
	const inactiveProviders = providers.filter(function (p) { return !p.active && !p.error; });

	// Mission-First Navigation Hierarchy: 1. Decisions & Missions -> 2. Active Agents -> 3. Quotas -> 4. Projects & Backlog -> 5. Alerts, Mandates & History -> 6. Settings
	const tabs = [
		'<div class="tab" role="tab" tabindex="0" data-tab="tab-missions">Missions <span class="pill-count">' + (pendingApprovals.length > 0 ? pendingApprovals.length + '⚠ · ' : '') + activeMissionsCount + '/' + missions.length + '</span></div>',
		'<div class="tab" role="tab" tabindex="0" data-tab="tab-agents">Agents <span class="pill-count">' + activeAgents.length + (historicalAgentsTotal > 0 ? ' (+' + historicalAgentsTotal + ' hist)' : '') + ' / ' + locks.length + '🔒</span></div>',
		'<div class="tab" role="tab" tabindex="0" data-tab="tab-quotas">Quotas <span class="pill-count">' + activeProviders.length + '</span></div>',
		'<div class="tab" role="tab" tabindex="0" data-tab="tab-tasks">Backlog <span class="pill-count">' + tasks.length + '</span></div>',
		'<div class="tab" role="tab" tabindex="0" data-tab="tab-activity">Policies &amp; History' + (unreadNotifs > 0 ? ' <span class="pill-count">' + unreadNotifs + '</span>' : '') + '</div>',
		'<div class="tab" role="tab" tabindex="0" data-tab="tab-settings">Settings</div>'
	];

	const contents = [];

	// =========================================================================
	// 1. QUOTAS TAB — Consolidated per-provider windows without misleading totals
	// =========================================================================
	let qHtml = '<div class="tab-content" id="tab-quotas" style="display:none">';
	qHtml += '<div class="section"><div class="section-title"><span>Connected Providers & Quota Windows</span>' +
		'<span class="label">Hover reset countdowns for exact timestamp · Total observed: ' + formatTokens(d.cumulativeTokens || 0) + ' tok / ' + (d.cumulativeRequests || 0) + ' req</span></div>';

	if (activeProviders.length === 0 && errorProviders.length === 0) {
		qHtml += '<div class="card"><div class="no-data">No connected providers reporting quota windows yet. Check Credentials & Paths in Settings.</div>' +
			'<div class="card-actions"><button class="btn btn-secondary" data-jump-tab="tab-settings">Open Settings →</button></div></div>';
	} else {
		qHtml += '<div class="grid-2">';
		activeProviders.forEach(function (p) {
			const snap = p.snapshot;
			const pct = (p.aggregatePercent == null) ? 0 : p.aggregatePercent;
			const isCompatWarn = snap.availability === 'incompatible_version' || snap.availability === 'unauthenticated';
			const dotCol = isCompatWarn ? '#ffd93d' : (snap.quotaStatus === 'unknown' ? '#868e96' : barColor(pct, warnT, errT));
			const fetchedTitle = snap.fetchedAt ? formatExactDate(snap.fetchedAt, clockFmt) : '';
			const availBadge = snap.availability === 'incompatible_version'
				? '<span class="badge badge-warn">Incompatible CLI</span>'
				: snap.availability === 'unauthenticated'
					? '<span class="badge badge-warn">Login Required</span>'
					: '';
			qHtml += '<div class="card">' +
				'<div class="card-head" style="margin-bottom:8px">' +
				'<span class="card-title"><span class="color-dot" style="background:' + dotCol + '"></span>' + esc(p.label) +
				(snap.plan ? '<span class="badge">' + esc(snap.plan) + '</span>' : '') +
				availBadge +
				(snap.source ? '<span class="badge badge-confidence">' + esc(snap.source) + '</span>' : '') +
				'</span>' +
				'<span class="label" title="' + esc(fetchedTitle) + '">' + (snap.fetchedAt ? 'Freshness: ' + timeAgo(snap.fetchedAt) : '') + '</span>' +
				'</div>';
			if (snap.availabilityDetail) {
				qHtml += '<div class="error-banner" style="margin-top:0;margin-bottom:8px">' + esc(snap.availabilityDetail) + '</div>';
			}
			qHtml += (snap.windows || []).map(function (w) {
				return windowRow(w, warnT, errT, clockFmt);
			}).join('') || '<div class="no-data">No quota windows reported</div>';

			if ((snap.stats || []).length > 0) {
				qHtml += '<div class="sub-section">' + rowsHtml(snap.stats) + '</div>';
			}
			(snap.sections || []).forEach(function (sec, sIdx) {
				if (sIdx === 0 && (sec.rows || []).length <= 4) {
					qHtml += '<div class="sub-section"><div class="section-title" style="margin-bottom:4px">' + esc(sec.title) + '</div>' + rowsHtml(sec.rows) + '</div>';
				} else {
					qHtml += '<details class="ask-details"><summary>' + esc(sec.title) + ' (' + (sec.rows ? sec.rows.length : 0) + ')</summary>' + rowsHtml(sec.rows || []) + '</details>';
				}
			});
			if (p.error) {
				qHtml += '<div class="error-banner">⚠️ ' + esc(p.error) + ' — showing cached data</div>';
			}
			qHtml += '</div>';
		});
		errorProviders.forEach(function (p) {
			qHtml += '<div class="card"><div class="card-head"><span class="card-title">' + esc(p.label) + '<span class="badge badge-err">Error</span></span></div>' +
				'<div class="error-banner">⚠️ ' + esc(p.error) + '</div></div>';
		});
		qHtml += '</div>';
	}

	if (d.aggregate && d.aggregate.basis) {
		qHtml += '<div class="hint" style="margin-top:6px"><strong>Aggregate basis:</strong> ' + esc(d.aggregate.basis) +
			((d.aggregate.incompatibleSkipped && d.aggregate.incompatibleSkipped.length > 0) ? (' · Skipped: ' + esc(d.aggregate.incompatibleSkipped.join(', '))) : '') +
			'</div>';
	}
	if (sup.recommendation && sup.recommendation.recommendedProvider) {
		qHtml += '<div class="card" style="margin-top:4px"><div class="card-head"><span class="card-title">Routing Recommendation: ' + esc(sup.recommendation.label) +
			'</span><span class="badge badge-info">Advisor</span></div>' +
			'<div class="card-sub">' + esc(sup.recommendation.reason) + '</div></div>';
	}

	if (inactiveProviders.length > 0) {
		qHtml += '<div class="card"><div class="card-head"><span class="label">Other Providers (' + inactiveProviders.length + '): ' +
			inactiveProviders.map(function (p) { return esc(p.label) + ' (' + (!p.detected ? 'not detected' : 'disabled') + ')'; }).join(' · ') +
			'</span><button class="btn btn-secondary" data-jump-tab="tab-settings">Configure →</button></div></div>';
	}
	qHtml += '</div></div>';
	contents.push(qHtml);

	// =========================================================================
	// 1B. MISSIONS TAB — Multi-Provider Orchestration, Task DAG & Arbitrations
	// =========================================================================
	function missionStatusBadge(st) {
		if (st === 'completed') return 'badge-ok';
		if (st === 'running' || st === 'qualifying') return 'badge-info';
		if (st === 'waiting_approval' || st === 'paused') return 'badge-warn';
		if (st === 'failed' || st === 'cancelled') return 'badge-err';
		return 'badge-muted';
	}
	let mHtml = '<div class="tab-content" id="tab-missions" style="display:none">';

	// 1. HUMAN DECISIONS ACTUALLY NEEDED (Top of Mission-First Hierarchy)
	if (pendingApprovals.length > 0) {
		mHtml += '<div class="section"><div class="section-title"><span>1. Human Decisions Required (' + pendingApprovals.length + ')</span></div>';
		pendingApprovals.forEach(function (ap) {
			const expiresTxt = ap.expiresAt ? ('Expires ' + formatTimeRemaining(new Date(ap.expiresAt).toISOString(), clockFmt)) : 'No expiry';
			const risks = Array.isArray(ap.risksAndConsequences) ? ap.risksAndConsequences : [];
			const resList = Array.isArray(ap.affectedResources) ? ap.affectedResources : [];
			const evLogs = Array.isArray(ap.evidenceLogs) ? ap.evidenceLogs : [];
			mHtml += '<div class="card" style="border-color:rgba(255,217,61,0.6)">' +
				'<div class="card-head"><span class="card-title">⚠ ' + esc(ap.title) +
				'<span class="badge badge-warn">' + esc(ap.exactAction || ap.kind) + '</span>' +
				(ap.failureCategory ? '<span class="badge badge-err">' + esc(ap.failureCategory) + '</span>' : '') +
				(ap.environment ? '<span class="badge badge-info">' + esc(ap.environment) + '</span>' : '') +
				'<span class="badge">' + esc(ap.missionId) + (ap.taskId ? ' / ' + esc(ap.taskId) : '') + '</span></span>' +
				'<span class="label">' + timeAgo(ap.createdAt) + ' · ' + esc(expiresTxt) + '</span></div>' +
				'<div class="card-sub">' +
				'<strong>Action:</strong> ' + esc(ap.prompt) +
				(ap.initiator ? '<br><strong>Initiator:</strong> ' + esc(ap.initiator) + ' · <strong>Authority:</strong> ' + esc(ap.decidingAuthority || 'human') : '') +
				(ap.justification ? '<br><strong>Justification:</strong> ' + esc(ap.justification) : (ap.reason ? '<br><strong>Reason:</strong> ' + esc(ap.reason) : '')) +
				(ap.repo || ap.branch ? '<br><strong>Scope:</strong> ' + (ap.repo ? '<code>' + esc(ap.repo) + '</code>' : '') + (ap.branch ? ' branch <code>' + esc(ap.branch) + '</code>' : '') + (ap.targetBranch ? ' → <code>' + esc(ap.targetBranch) + '</code>' : '') : '') +
				(resList.length > 0 ? '<br><strong>Affected resources:</strong> ' + resList.slice(0, 6).map(function (r) { return '<code>' + esc(r) + '</code>'; }).join(', ') : '') +
				(risks.length > 0 ? '<br><strong>Risks &amp; consequences:</strong> ' + esc(risks.join(' · ')) : '') +
				(ap.acceptEffect || ap.rejectEffect ? '<br><strong>Accept:</strong> ' + esc(ap.acceptEffect || 'Proceeds') + ' · <strong>Reject:</strong> ' + esc(ap.rejectEffect || 'Cancels') : '') +
				'</div>' +
				(evLogs.length > 0 ? '<details class="ask-details"><summary>Evidence Logs (' + evLogs.length + ')</summary><div class="log-box">' + esc(evLogs.join('\\n')) + '</div></details>' : '') +
				'<div class="card-actions">' +
				'<button class="btn" data-decide-approval="approved" data-approval-id="' + esc(ap.id) + '">✓ Approve Once &amp; Resume</button>' +
				(ap.canPersistAsMandate ? '<button class="btn btn-secondary" data-decide-approval="approved" data-persist-mandate="1" data-approval-id="' + esc(ap.id) + '">✓ Approve &amp; Persist Mandate</button>' : '') +
				'<button class="btn btn-danger" data-decide-approval="rejected" data-approval-id="' + esc(ap.id) + '">✕ Reject</button>' +
				'</div></div>';
		});
		mHtml += '</div>';
	}

	// New Mission Composer (collapsible remembered)
	const composerOpen = collapsedSections['composer'] !== true;
	mHtml += '<details class="card ask-details" data-collapsible="composer"' + (composerOpen ? ' open' : '') + '><summary style="font-weight:600;color:var(--vscode-foreground)">+ Launch Orchestrated Mission</summary>' +
		'<div class="hint" style="margin-bottom:6px">Closing VS Code does not stop missions running on the detached daemon.</div>' +
		'<div style="display:flex;flex-direction:column;gap:6px">' +
		'<input class="mapping-input" style="width:100%" id="new-mission-title" value="' + esc(draftMissionTitle) + '" placeholder="Optional short mission title...">' +
		'<textarea class="ask-textarea" id="new-mission-objective" placeholder="Describe the global goal (separate clauses with newlines or semicolons for automatic multi-task DAG decomposition)...">' + esc(draftMissionObjective) + '</textarea>' +
		'</div>' +
		'<div class="card-actions">' +
		'<button class="btn" id="btn-create-start-mission">▶ Create &amp; Start Mission</button>' +
		'<button class="btn btn-secondary" id="btn-create-draft-mission">Save as Draft</button>' +
		'</div></details>';

	// 2. ACTIVE & BLOCKED MISSIONS (active sorted before historical/closed)
	const isActiveMission = function (m) {
		return m.status === 'running' || m.status === 'waiting_approval' || m.status === 'paused' || m.status === 'draft' || m.status === 'failed';
	};
	const sortedMissions = missions.slice().sort(function (a, b) {
		const aAct = isActiveMission(a) ? 1 : 0;
		const bAct = isActiveMission(b) ? 1 : 0;
		if (aAct !== bAct) return bAct - aAct;
		return (b.updatedAt || 0) - (a.updatedAt || 0);
	}).filter(function (m) {
		if (missionStatusFilter === 'active' && !isActiveMission(m)) return false;
		if (missionStatusFilter === 'closed' && isActiveMission(m)) return false;
		if (missionSearchQuery) {
			const q = missionSearchQuery.toLowerCase();
			if ((m.id + ' ' + m.title + ' ' + m.objective + ' ' + m.status).toLowerCase().indexOf(q) < 0) return false;
		}
		return true;
	});

	mHtml += '<div class="section"><div class="section-title"><span>2. Orchestrated Missions (' + sortedMissions.length + '/' + missions.length + ')</span></div>' +
		'<div class="filter-bar">' +
		'<button class="filter-pill' + (missionStatusFilter === 'all' ? ' active' : '') + '" data-mission-filter="all">All (' + missions.length + ')</button>' +
		'<button class="filter-pill' + (missionStatusFilter === 'active' ? ' active' : '') + '" data-mission-filter="active">Active &amp; Blocked (' + missions.filter(isActiveMission).length + ')</button>' +
		'<button class="filter-pill' + (missionStatusFilter === 'closed' ? ' active' : '') + '" data-mission-filter="closed">Completed &amp; Closed (' + missions.filter(function (m) { return !isActiveMission(m); }).length + ')</button>' +
		'<input class="mapping-input" style="flex:1;min-width:140px" id="filter-mission-search" placeholder="Search missions..." value="' + esc(missionSearchQuery) + '">' +
		'</div>';
	if (sortedMissions.length === 0) {
		mHtml += '<div class="no-data">No missions match this filter. Submit an objective above or run <code>ask mission create --objective "..." --start</code>.</div>';
	} else {
		sortedMissions.forEach(function (m) {
			const mTasks = m.tasks || [];
			const doneTasks = mTasks.filter(function (t) { return t.status === 'completed'; }).length;
			const pct = mTasks.length > 0 ? Math.round((doneTasks / mTasks.length) * 100) : 0;
			const modes = (m.executionModesObserved || []).map(function (md) {
				const cls = md === 'real' ? 'badge-ok' : md === 'deterministic' ? 'badge-info' : 'badge-warn';
				return '<span class="badge ' + cls + '">' + esc(md) + '</span>';
			}).join(' ');
			mHtml += '<div class="card">' +
				'<div class="card-head"><span class="card-title"><strong>' + esc(m.title) + '</strong>' +
				'<span class="badge ' + missionStatusBadge(m.status) + '">' + esc(m.status) + '</span>' +
				'<span class="badge badge-confidence" title="Lifecycle stage: planned → implemented → tested → audited → integrated → published">' + esc(m.stage || 'planned') + '</span> ' +
				modes + '</span>' +
				'<span class="label"><code>' + esc(m.id) + '</code> · ' + doneTasks + '/' + mTasks.length + ' tasks · ' + timeAgo(m.updatedAt) + '</span></div>' +
				'<div class="card-sub">' + esc(m.objective) + '<br><strong>Workspace:</strong> <code>' + esc(m.workspaceRoot) + '</code></div>' +
				'<div class="progress" style="margin-top:6px"><div class="fill" style="width:' + pct + '%;background:' + (m.status === 'failed' ? '#ff6b6b' : '#37b24d') + '"></div></div>' +
				'<div class="card-actions">';
			if (m.status === 'draft') {
				mHtml += '<button class="btn" data-mission-action="start" data-mission-id="' + esc(m.id) + '">▶ Start</button>';
			}
			if (m.status === 'paused' || m.status === 'waiting_approval' || m.status === 'failed') {
				mHtml += '<button class="btn" data-mission-action="resume" data-mission-id="' + esc(m.id) + '">▶ Resume</button>';
			}
			if (m.status === 'running') {
				mHtml += '<button class="btn btn-secondary" data-mission-action="pause" data-mission-id="' + esc(m.id) + '">⏸ Pause</button>';
			}
			if (m.status === 'running' || m.status === 'paused' || m.status === 'waiting_approval' || m.status === 'draft' || m.status === 'failed') {
				mHtml += '<button class="btn btn-secondary" data-close-mission="partial_complete" data-mission-id="' + esc(m.id) + '" title="Close cleanly without falsifying incomplete tasks">Close (Partial)</button>';
				mHtml += '<button class="btn btn-danger" data-close-mission="abandoned" data-mission-id="' + esc(m.id) + '">Close (Abandoned)</button>';
			}
			if (doneTasks > 0 && m.stage !== 'integrated' && m.stage !== 'published') {
				mHtml += '<button class="btn btn-secondary" data-mission-action="consolidate" data-mission-id="' + esc(m.id) + '">⚡ Consolidate</button>';
			}
			mHtml += '</div>';

			if (m.consolidationSummary) {
				mHtml += '<div class="banner" style="background:rgba(81,207,102,0.1);border-left:3px solid #37b24d">' + esc(m.consolidationSummary) + '</div>';
			}

			// Task DAG nodes
			mTasks.forEach(function (t) {
				const asg = t.assigned || t.assignmentOverride || {};
				const asgText = [asg.provider, asg.engine, asg.model ? ':' + asg.model : '', asg.effort ? '(' + asg.effort + ')' : ''].filter(Boolean).join(' ');
				const deps = (t.dependsOn || []).length > 0 ? ' ← depends on: ' + t.dependsOn.map(function (dp) { return '<code>' + esc(dp) + '</code>'; }).join(', ') : '';
				mHtml += '<div class="dag-task status-' + esc(t.status) + '">' +
					'<div class="card-head"><span class="card-title"><code>' + esc(t.id) + '</code> ' + esc(t.title) +
					'<span class="badge ' + missionStatusBadge(t.status) + '">' + esc(t.status) + '</span>' +
					(t.lastFailureCategory ? '<span class="badge badge-err">' + esc(t.lastFailureCategory) + '</span>' : '') +
					'<span class="badge badge-confidence">' + esc(t.stage || 'planned') + '</span>' +
					'<span class="badge">' + esc(t.role) + '/' + esc(t.complexity) + '</span>' +
					'</span><span class="label">' + esc(asgText || 'auto-routed') + '</span></div>' +
					'<div class="card-sub">' +
					(deps ? '<span>' + deps + '</span><br>' : '') +
					(t.branchName ? '<span>Branch: <code>' + esc(t.branchName) + '</code></span> ' : '') +
					((t.writeScopes || []).length > 0 ? '<span>Scopes: ' + t.writeScopes.map(function (ws) { return '<code>' + esc(ws) + '</code>'; }).join(', ') + '</span> ' : '') +
					'<span>Attempts: ' + ((t.attempts || []).length) + '</span>' +
					'</div>';
				if (t.lastError) {
					mHtml += '<div class="error-banner">' + esc(t.lastError) + '</div>';
				}
				if (t.status !== 'completed' && t.status !== 'cancelled') {
					mHtml += '<div class="card-actions" style="margin-top:4px">' +
						'<select class="setting-control" data-reassign-engine="' + esc(m.id + '::' + t.id) + '">' +
						'<option value="claude-code"' + (asg.engine === 'claude-code' ? ' selected' : '') + '>claude-code</option>' +
						'<option value="codex-cli"' + (asg.engine === 'codex-cli' ? ' selected' : '') + '>codex-cli</option>' +
						'<option value="gemini-cli"' + (asg.engine === 'gemini-cli' ? ' selected' : '') + '>gemini-cli</option>' +
						'<option value="opencode-cli"' + (asg.engine === 'opencode-cli' ? ' selected' : '') + '>opencode-cli</option>' +
						'<option value="deterministic-local"' + (asg.engine === 'deterministic-local' ? ' selected' : '') + '>deterministic-local</option>' +
						'</select>' +
						'<input class="mapping-input" style="width:130px" data-reassign-model="' + esc(m.id + '::' + t.id) + '" value="' + esc(asg.model || 'auto') + '" placeholder="model (or auto)">' +
						'<button class="btn btn-secondary" data-reassign-btn="' + esc(m.id + '::' + t.id) + '">Reassign</button>' +
						'</div>';
				}
				const logs = t.logs || [];
				const arts = t.artifacts || [];
				if (logs.length > 0 || arts.length > 0) {
					mHtml += '<details class="ask-details"><summary>Logs (' + logs.length + ') &amp; Artifacts (' + arts.length + ')</summary>';
					if (logs.length > 0) {
						mHtml += '<div class="log-box">' + esc(logs.slice(-20).join('\\n')) + '</div>';
					}
					if (arts.length > 0) {
						arts.forEach(function (ar) {
							mHtml += '<div class="card-sub"><strong>' + esc(ar.name) + '</strong> (' + esc(ar.kind) + '): ' + esc((ar.content || '').slice(0, 260)) + '</div>';
						});
					}
					mHtml += '</details>';
				}
				mHtml += '</div>';
			});

			mHtml += '</div>';
		});
	}
	mHtml += '</div></div>';
	contents.push(mHtml);

	// =========================================================================
	// 2. AGENTS TAB — Protection status, separated Process vs Lock state, safe Stop
	// =========================================================================
	let agHtml = '<div class="tab-content" id="tab-agents" style="display:none">';

	// Protection & Enforcement banner
	agHtml += '<div class="card">' +
		'<div class="card-head"><span class="card-title">Lock Enforcement & Hook Status ' +
		(protection.hooksEnforced ? '<span class="badge badge-ok">Enforced</span>' : '<span class="badge badge-warn">Advisory Only — Hooks Not Configured</span>') +
		'</span>' +
		'<span class="label">Workspace: ' + protection.workspaceConfigured + '/' + protection.workspaceTotal + ' · Global: ' + protection.globalConfigured + '/' + protection.globalTotal + '</span></div>' +
		'<div class="card-sub">Process detection observes running Claude Code / Codex / OpenCode sessions passively. Hooks &amp; MCP configuration are required for agents to acquire and honor anti-collision file locks.</div>' +
		'<div class="card-actions">' +
		'<button class="btn btn-secondary" data-integration="preview-workspace">Preview Workspace Hooks</button>' +
		'<button class="btn" id="btn-confirm-apply-hooks">Apply Workspace Hooks</button>' +
		'<button class="btn btn-secondary" data-integration="preview-global">Preview Global Diff</button>' +
		'<button class="btn btn-secondary" id="btn-copy-mcp">Copy MCP Config</button>' +
		'</div>';
	if (pendingConfirmApplyHooks) {
		agHtml += '<div class="confirm-banner"><span>Merge ASK hooks &amp; MCP server into this workspace (.claude, .codex, .mcp.json)? Automatic backup created.</span>' +
			'<span style="display:flex;gap:6px"><button class="btn" id="btn-exec-apply-hooks">Confirm Apply</button>' +
			'<button class="btn btn-secondary" id="btn-cancel-apply-hooks">Cancel</button></span></div>';
	}
	agHtml += '</div>';

	// Agents Section
	const runningCount = agents.filter(function (a) { return agentStateMeta(a).group === 'running'; }).length;
	const idleCount = agents.filter(function (a) { return agentStateMeta(a).group === 'idle'; }).length;
	const attentionCount = agents.filter(function (a) { return agentStateMeta(a).group === 'attention'; }).length;
	const terminatedCount = agents.filter(function (a) { return agentStateMeta(a).group === 'terminated'; }).length;

	agHtml += '<div class="section"><div class="section-title"><span>Detected Processes &amp; Sessions</span>' +
		'<span style="display:flex;gap:6px;flex-wrap:wrap">' +
		(unreadAgents > 0 ? '<button class="btn" id="btn-mark-all-read">✓ Mark All Read (' + unreadAgents + ')</button>' : '') +
		'<button class="btn btn-secondary" id="btn-scan-agents">↻ Scan Processes</button>' +
		'</span></div>';
	agHtml += '<div class="legend-strip">' +
		'<span class="legend-item"><span class="legend-dot" style="background:#4dabf7"></span>Working</span>' +
		'<span class="legend-item"><span class="legend-dot" style="background:#ffd93d"></span>Waiting Input</span>' +
		'<span class="legend-item"><span class="legend-dot" style="background:#20c997"></span>Completed (Unread)</span>' +
		'<span class="legend-item"><span class="legend-dot" style="background:#868e96"></span>Idle</span>' +
		'<span class="legend-item"><span class="legend-dot" style="background:#ff6b6b"></span>Blocked / Failed</span>' +
		'<span class="legend-item"><span class="legend-dot" style="background:#6c757d"></span>Disconnected</span>' +
		'</div>';
	agHtml += '<div class="filter-bar">' +
		'<button class="filter-pill' + (agentStateFilter === 'active' ? ' active' : '') + '" data-agent-filter="active">Active &amp; Attention (' + (agents.length - terminatedCount) + ')</button>' +
		'<button class="filter-pill' + (agentStateFilter === 'running' ? ' active' : '') + '" data-agent-filter="running">Working (' + runningCount + ')</button>' +
		'<button class="filter-pill' + (agentStateFilter === 'idle' ? ' active' : '') + '" data-agent-filter="idle">Idle (' + idleCount + ')</button>' +
		'<button class="filter-pill' + (agentStateFilter === 'attention' ? ' active' : '') + '" data-agent-filter="attention">Attention / Unread (' + attentionCount + ')</button>' +
		'<button class="filter-pill' + (agentStateFilter === 'terminated' ? ' active' : '') + '" data-agent-filter="terminated">Ended / Disconnected (' + terminatedCount + ')</button>' +
		'</div>';

	const locksByAgent = {};
	locks.forEach(function (l) {
		if (!locksByAgent[l.agentId]) locksByAgent[l.agentId] = [];
		locksByAgent[l.agentId].push(l);
	});

	function renderAgentCard(a) {
		const meta = agentStateMeta(a);
		const conf = confidenceMeta(a);
		const ownedLocks = locksByAgent[a.id] || [];
		const lastActiveTitle = a.updatedAt ? formatExactDate(a.updatedAt, clockFmt) : '';
		const allowed = Array.isArray(a.allowedControls) ? a.allowedControls : null;
		const canApprove = allowed ? allowed.indexOf('approve') >= 0 : Boolean(a.pendingApproval && !a.pendingApproval.decision && a.stateConfidence === 'confirmed');
		const canMarkRead = allowed ? allowed.indexOf('mark_read') >= 0 : Boolean(a.unreadCompletion);
		const canPause = allowed ? allowed.indexOf('pause') >= 0 : (!a.isZombie && meta.group !== 'terminated');
		const canStop = allowed ? allowed.indexOf('stop') >= 0 : (!a.isZombie && meta.group !== 'terminated');
		let card = '<div class="card"><div class="card-head">' +
			'<span class="card-title"><span class="color-dot" style="background:' + meta.dot + '"></span>' + esc(a.name) +
			'<span class="badge ' + meta.cls + '">' + esc(meta.icon + ' ' + meta.label) + '</span>' +
			(a.entityKind ? '<span class="badge badge-confidence">' + esc(a.entityKind) + '</span>' : '') +
			'<span class="badge ' + conf.cls + '" title="' + esc(conf.title) + '">' + esc(conf.label) + '</span>' +
			(a.pid ? '<span class="badge">PID ' + a.pid + '</span>' : '') +
			'</span>' +
			'<span class="label">' + esc(a.provider) + ' · source: ' + esc(a.source) +
			' · <span class="reset-countdown" title="' + esc(lastActiveTitle) + '">' + timeAgo(a.updatedAt) + '</span></span>' +
			'</div>';
		card += '<div class="card-sub"><strong>Process / Task:</strong> ' + esc(a.currentTask) +
			(a.stepProgress ? '<br><strong>Activity:</strong> ' + esc(a.stepProgress) : '') +
			(a.workspace ? '<br><strong>Workspace:</strong> <code>' + esc(a.workspace) + '</code>' : '') +
			'</div>';
		if (ownedLocks.length > 0) {
			card += '<div class="card-sub"><strong>Locks Owned (' + ownedLocks.length + '):</strong> ' +
				ownedLocks.map(function (l) { return '<code>' + esc(l.path) + '</code> (fence #' + l.fencingToken + ')'; }).join(', ') +
				'</div>';
		} else {
			card += '<div class="card-sub"><strong>Lock Protection:</strong> No file locks currently held by this session</div>';
		}
		if (canApprove && a.pendingApproval && !a.pendingApproval.decision) {
			card += '<div class="error-banner">⏸ Intervention requested: ' + esc(a.pendingApproval.prompt) + '</div>' +
				'<div class="card-actions">' +
				'<button class="btn" data-agent-action="approve" data-agent-id="' + esc(a.id) + '">Approve</button>' +
				'<button class="btn btn-danger" data-agent-action="reject" data-agent-id="' + esc(a.id) + '">Reject</button>' +
				(canMarkRead ? '<button class="btn btn-secondary" data-agent-action="mark_read" data-agent-id="' + esc(a.id) + '">✓ Mark Read</button>' : '') +
				'</div>';
		} else if (canMarkRead || canPause || canStop) {
			card += '<div class="card-actions">' +
				(canMarkRead ? '<button class="btn" data-agent-action="mark_read" data-agent-id="' + esc(a.id) + '">✓ Mark Read</button>' : '') +
				(canPause ? '<button class="btn btn-secondary" data-agent-action="pause" data-agent-id="' + esc(a.id) + '">Pause</button>' : '') +
				(canStop ? '<button class="btn btn-danger" data-confirm-stop="' + esc(a.id) + '">Stop…</button>' : '') +
				'</div>';
			if (canStop && pendingConfirmStopId === a.id) {
				card += '<div class="confirm-banner"><span>Confirm stopping <strong>' + esc(a.name) + '</strong>' + (a.pid && a.source === 'process' ? ' (terminates OS PID ' + a.pid + ')' : '') + '?</span>' +
					'<span style="display:flex;gap:6px"><button class="btn btn-danger" data-agent-action="stop" data-agent-id="' + esc(a.id) + '">Confirm Stop</button>' +
					'<button class="btn btn-secondary" data-cancel-stop="1">Cancel</button></span></div>';
			}
		}
		card += '</div>';
		return card;
	}

	const filteredAgents = agents.filter(function (a) {
		const meta = agentStateMeta(a);
		if (agentStateFilter === 'active') return meta.group !== 'terminated';
		return meta.group === agentStateFilter;
	});

	if (filteredAgents.length === 0) {
		agHtml += '<div class="no-data">No agents match this state filter.</div>';
	} else {
		agHtml += filteredAgents.map(renderAgentCard).join('');
	}

	const allHistorySessions = historicalAgents.length > 0
		? historicalAgents
		: agents.filter(function (a) { return agentStateMeta(a).group === 'terminated'; });
	if (allHistorySessions.length > 0) {
		const pageSize = 15;
		const totalPages = Math.max(1, Math.ceil(allHistorySessions.length / pageSize));
		if (historyAgentPage >= totalPages) historyAgentPage = 0;
		const slice = allHistorySessions.slice(historyAgentPage * pageSize, (historyAgentPage + 1) * pageSize);
		const histOpen = collapsedSections['agentHistory'] === false;
		agHtml += '<details class="ask-details" data-collapsible="agentHistory"' + (histOpen ? ' open' : '') + '><summary>Historical, Disconnected &amp; Zombie Sessions (' + historicalAgentsTotal + ' total · page ' + (historyAgentPage + 1) + '/' + totalPages + ')</summary>' +
			slice.map(renderAgentCard).join('') +
			(totalPages > 1 ? '<div class="card-actions"><button class="btn btn-secondary" id="btn-hist-prev"' + (historyAgentPage === 0 ? ' disabled' : '') + '>← Prev</button><button class="btn btn-secondary" id="btn-hist-next"' + (historyAgentPage >= totalPages - 1 ? ' disabled' : '') + '>Next →</button></div>' : '') +
			'</details>';
	}
	agHtml += '</div>';

	// Lock Ownership Section (distinct from processes)
	agHtml += '<div class="section"><div class="section-title"><span>Lock Ownership &amp; Active Leases (' + locks.length + ')</span>' +
		(locks.length > 0 ? '<button class="btn btn-danger" id="btn-confirm-release-all">Release All Locks…</button>' : '') +
		'</div>';
	if (pendingConfirmReleaseAll && locks.length > 0) {
		agHtml += '<div class="confirm-banner" style="margin-bottom:8px"><span>Force-release all ' + locks.length + ' active file lock(s)? Active agents will lose fencing leases.</span>' +
			'<span style="display:flex;gap:6px"><button class="btn btn-danger" id="btn-release-all-locks">Confirm Release All</button>' +
			'<button class="btn btn-secondary" id="btn-cancel-release-all">Cancel</button></span></div>';
	}
	if (locks.length === 0) {
		agHtml += '<div class="no-data">No active file locks. Locks appear here when coordinated agents acquire write leases.</div>';
	} else {
		locks.forEach(function (l) {
			const ttlSec = Math.max(0, Math.round((l.expiresAt - Date.now()) / 1000));
			const exactExpiry = formatExactDate(l.expiresAt, clockFmt);
			agHtml += '<div class="card"><div class="card-head"><span class="card-title"><code>' + esc(l.path) + '</code>' +
				'<span class="badge badge-info">fence #' + l.fencingToken + '</span></span>' +
				'<button class="btn btn-secondary" data-release-lock="' + esc(l.path) + '">Release</button></div>' +
				'<div class="card-sub">Owner: <strong>' + esc(l.agentName) + '</strong> · Reason: ' + esc(l.reason) +
				' · Lease: <span class="reset-countdown" title="' + esc('Expires: ' + exactExpiry) + '">' + ttlSec + 's remaining</span></div></div>';
		});
	}
	agHtml += '</div>';

	// Peer Directory & Inter-Agent Bus (ask-peer/v1)
	agHtml += '<div class="section"><div class="section-title"><span>Peer Directory &amp; Inter-Agent Bus (ask-peer/v1)</span>' +
		'<span class="label">' + peers.length + ' peers · ' + peerMessages.length + ' messages</span></div>';
	if (peers.length === 0 && peerMessages.length === 0) {
		agHtml += '<div class="no-data">No active peers registered on the inter-agent bus yet.</div>';
	} else {
		peers.forEach(function (pr) {
			agHtml += '<div class="card"><div class="card-head"><span class="card-title"><strong>@' + esc(pr.alias) + '</strong>' +
				'<span class="badge ' + (pr.status === 'live' ? 'badge-ok' : 'badge-muted') + '">' + esc(pr.status) + '</span>' +
				'<span class="badge">' + esc(pr.provider + '/' + pr.engine) + '</span>' +
				(pr.role ? '<span class="badge badge-info">' + esc(pr.role) + '</span>' : '') +
				'</span><span class="label">' + esc(pr.model || 'auto') + '</span></div>' +
				'<div class="card-sub">' +
				(pr.branch ? 'Branch: <code>' + esc(pr.branch) + '</code> · ' : '') +
				(pr.responsibility ? esc(pr.responsibility) : esc(pr.identity)) +
				'</div></div>';
		});
		if (peerMessages.length > 0) {
			agHtml += '<details class="ask-details"><summary>Recent Untrusted Peer Messages (' + peerMessages.length + ')</summary>';
			peerMessages.slice(0, 12).forEach(function (pm) {
				agHtml += '<div class="card"><div class="card-head"><span class="card-title">' +
					esc(pm.fromAlias || pm.fromId) + ' → ' + esc(pm.toId) + ' · ' + esc(pm.subject) +
					'<span class="badge badge-confidence">' + esc(pm.deliveryStage) + '</span></span>' +
					'<span class="label">' + timeAgo(pm.createdAt) + '</span></div>' +
					'<div class="card-sub">' + esc(pm.body) + '</div></div>';
			});
			agHtml += '</details>';
		}
	}
	agHtml += '</div></div>';
	contents.push(agHtml);

	// =========================================================================
	// 3. TASKS TAB — Linear/GitHub/Notion/Local Kanban with Project, Source, Status
	// =========================================================================
	const projectSet = {};
	const sourceSet = {};
	tasks.forEach(function (t) {
		if (t.project) projectSet[t.project] = true;
		if (t.source) sourceSet[t.source] = true;
	});
	const projectOpts = Object.keys(projectSet).sort();
	const sourceOpts = Object.keys(sourceSet).sort();

	const connectorsOpen = taskConnectorsExpanded !== null
		? taskConnectorsExpanded
		: (tasks.length === 0 || connectors.some(function (c) { return Boolean(c.error); }));

	let kbHtml = '<div class="tab-content" id="tab-tasks" style="display:none"><div class="section">' +
		'<div class="section-title"><span>Tasks &amp; Kanban Connectors</span>' +
		'<span style="display:flex;gap:6px;flex-wrap:wrap">' +
		'<button class="btn btn-secondary" id="btn-toggle-connectors">' + (connectorsOpen ? 'Hide Board Setup' : 'Connect / Configure Boards') + '</button>' +
		'<button class="btn btn-secondary" id="btn-sync-kanban">↻ Sync Boards</button>' +
		'</span></div>';

	if (connectors.length > 0) {
		kbHtml += '<div class="filter-bar" style="margin-bottom:8px">' +
			connectors.map(function (c) {
				const cls = c.available ? 'badge-ok' : c.error ? 'badge-err' : c.configured ? 'badge-warn' : 'badge-muted';
				const labelText = c.available ? ('Connected (' + (c.taskCount || 0) + ')') : c.error ? 'Error' : c.configured ? 'Configured' : 'Not Set';
				const titleAttr = c.error ? ' title="' + esc(c.error) + '"' : '';
				return '<span class="badge ' + cls + '"' + titleAttr + '>' + esc(c.label) + ': ' + labelText + '</span>';
			}).join('') +
			'</div>';
	}

	if (connectorsOpen && connectors.length > 0) {
		kbHtml += '<div class="connector-grid">' + connectors.map(function (c) {
			const statusBadge = c.available
				? '<span class="badge badge-ok">Connected</span>'
				: c.error
					? '<span class="badge badge-err">Error</span>'
					: c.configured
						? '<span class="badge badge-warn">Configured</span>'
						: '<span class="badge badge-muted">Not Set</span>';
			const syncText = c.lastSyncedAt ? (' · Synced ' + timeAgo(new Date(c.lastSyncedAt).toISOString())) : '';
			const connectLabel = c.id === 'local'
				? (c.configured ? 'Ensure &amp; Sync' : 'Create kanban.md')
				: c.id === 'cli'
					? 'Check CLI'
					: (c.configured ? 'Update Key / Config…' : 'Connect / Update Key…');
			const canDisconnect = (c.id === 'linear' || c.id === 'github' || c.id === 'notion') && (c.configured || c.available);
			return '<div class="card">' +
				'<div class="card-head"><span class="card-title">' + esc(c.label) + statusBadge + '</span>' +
				'<span class="label">' + (c.taskCount || 0) + ' tasks' + syncText + '</span></div>' +
				'<div class="card-sub"><strong>Auth:</strong> ' + esc(c.authMethod || 'None') +
				(c.guidance ? '<br>' + esc(c.guidance) : '') + '</div>' +
				(c.error ? '<div class="error-banner">' + esc(c.error) + '</div>' : '') +
				'<div class="card-actions">' +
				'<button class="btn" data-connect-kanban="' + esc(c.id) + '">' + connectLabel + '</button>' +
				'<button class="btn btn-secondary" data-test-kanban="' + esc(c.id) + '">Test &amp; Sync</button>' +
				(canDisconnect ? '<button class="btn btn-danger" data-disconnect-kanban="' + esc(c.id) + '">Disconnect</button>' : '') +
				'</div></div>';
		}).join('') + '</div>';
	}

	kbHtml += '<div class="filter-bar">' +
		'<select class="setting-control" id="filter-task-project" title="Filter by Project">' +
		'<option value="all">All Projects (' + projectOpts.length + ')</option>' +
		projectOpts.map(function (pr) { return '<option value="' + esc(pr) + '"' + (taskProjectFilter === pr ? ' selected' : '') + '>' + esc(pr) + '</option>'; }).join('') +
		'</select>' +
		'<select class="setting-control" id="filter-task-source" title="Filter by Source">' +
		'<option value="all">All Sources</option>' +
		sourceOpts.map(function (sr) { return '<option value="' + esc(sr) + '"' + (taskSourceFilter === sr ? ' selected' : '') + '>' + esc(sr) + '</option>'; }).join('') +
		'</select>' +
		'<select class="setting-control" id="filter-task-status" title="Filter by Status">' +
		'<option value="all"' + (taskStatusFilter === 'all' ? ' selected' : '') + '>All Statuses</option>' +
		'<option value="todo"' + (taskStatusFilter === 'todo' ? ' selected' : '') + '>Todo</option>' +
		'<option value="in_progress"' + (taskStatusFilter === 'in_progress' ? ' selected' : '') + '>In Progress</option>' +
		'<option value="in_review"' + (taskStatusFilter === 'in_review' ? ' selected' : '') + '>In Review</option>' +
		'<option value="done"' + (taskStatusFilter === 'done' ? ' selected' : '') + '>Done</option>' +
		'</select>' +
		'<input class="mapping-input" style="flex:1;min-width:130px" id="filter-task-search" placeholder="Filter tasks..." value="' + esc(taskSearchQuery) + '">' +
		'</div>';

	kbHtml += '<div class="add-mapping-form" style="margin-bottom:12px">' +
		'<input class="mapping-input" id="new-kanban-title" placeholder="New local task title (saved to kanban.md)...">' +
		'<button class="btn" id="btn-add-kanban">+ Add Task</button></div>';

	const filteredTasks = tasks.filter(function (t) {
		if (taskProjectFilter !== 'all' && (t.project || '') !== taskProjectFilter) return false;
		if (taskSourceFilter !== 'all' && t.source !== taskSourceFilter) return false;
		if (taskStatusFilter !== 'all' && t.status !== taskStatusFilter) return false;
		if (taskSearchQuery) {
			const q = taskSearchQuery.toLowerCase();
			const hay = (t.id + ' ' + t.title + ' ' + (t.project || '') + ' ' + (t.assignedAgentId || '') + ' ' + (t.labels || []).join(' ')).toLowerCase();
			if (hay.indexOf(q) < 0) return false;
		}
		return true;
	});

	if (filteredTasks.length === 0) {
		kbHtml += '<div class="no-data">No tasks match the current filters. Adjust filters above or add/sync tasks.</div>';
	} else {
		filteredTasks.forEach(function (t) {
			const titleNode = t.url
				? '<a class="task-link" href="' + esc(t.url) + '" target="_blank"><strong>' + esc(t.id) + '</strong></a> ' + esc(t.title)
				: '<strong>' + esc(t.id) + '</strong> ' + esc(t.title);
			kbHtml += '<div class="card"><div class="card-head"><span class="card-title">' + titleNode +
				'<span class="badge">' + esc(t.source) + '</span>' +
				(t.repo ? '<span class="badge badge-confidence">' + esc(t.repo) + '</span>' : '') +
				(t.project && t.project !== t.repo ? '<span class="badge badge-info">' + esc(t.project) + '</span>' : '') +
				(Array.isArray(t.projectRefs) ? t.projectRefs.map(function (pr) {
					return '<span class="badge badge-info" title="GitHub Project v2">' + esc(pr.projectTitle + (pr.statusColumn ? ': ' + pr.statusColumn : '')) + '</span>';
				}).join('') : '') +
				(t.priority ? '<span class="badge badge-warn">' + esc(t.priority) + '</span>' : '') +
				'</span>' +
				'<select class="setting-control kanban-status-select" data-task-id="' + esc(t.id) + '">' +
				'<option value="todo"' + (t.status === 'todo' ? ' selected' : '') + '>Todo</option>' +
				'<option value="in_progress"' + (t.status === 'in_progress' ? ' selected' : '') + '>In Progress</option>' +
				'<option value="in_review"' + (t.status === 'in_review' ? ' selected' : '') + '>In Review</option>' +
				'<option value="done"' + (t.status === 'done' ? ' selected' : '') + '>Done</option>' +
				'</select></div>';
			const metaParts = [];
			if (t.assignedAgentId) metaParts.push('Agent: @' + esc(t.assignedAgentId));
			if (t.tokensUsed) metaParts.push('Tokens: ' + formatTokens(t.tokensUsed));
			if ((t.labels || []).length > 0) metaParts.push('Labels: ' + t.labels.map(esc).join(', '));
			if (metaParts.length > 0) {
				kbHtml += '<div class="card-sub">' + metaParts.join(' · ') + '</div>';
			}
			kbHtml += '</div>';
		});
	}

	const findings = sup.findings || [];
	kbHtml += '<details class="ask-details"><summary>Shared Project Graph Findings (' + findings.length + ')</summary>';
	if (findings.length === 0) {
		kbHtml += '<div class="no-data">No shared agent context findings recorded yet.</div>';
	} else {
		findings.slice(0, 8).forEach(function (f) {
			kbHtml += '<div class="card"><div class="card-head"><span class="card-title">' + esc(f.title) + '<span class="badge">' + esc(f.agentId) + '</span></span></div>' +
				'<div class="card-sub">' + esc(f.summary) + '</div></div>';
		});
	}
	kbHtml += '</details></div></div>';
	contents.push(kbHtml);

	// =========================================================================
	// 4. ACTIVITY & POLICIES TAB — Persistent Mandates, Deduplicated Alerts & History
	// =========================================================================
	let actHtml = '<div class="tab-content" id="tab-activity" style="display:none">';

	// Persistent Revocable Mandates Section
	actHtml += '<div class="section"><div class="section-title"><span>Persistent Autonomy Mandates (' + mandates.length + ' active)</span>' +
		'<button class="btn btn-secondary" id="btn-grant-dev-mandates">+ Install Dev Autonomy Preset</button></div>';
	if (mandates.length === 0) {
		actHtml += '<div class="card"><div class="no-data">No persistent mandates configured. Routine dev/preprod actions can be delegated safely while merge-to-main, production deploy, release publish, secrets, and real-data destruction remain human-only.</div></div>';
	} else {
		mandates.forEach(function (mnd) {
			actHtml += '<div class="card"><div class="card-head"><span class="card-title"><strong>' + esc(mnd.name) + '</strong>' +
				'<span class="badge badge-ok">' + esc(mnd.status || 'active') + '</span>' +
				'<span class="badge badge-info">' + esc(mnd.environment || '*') + '</span></span>' +
				'<button class="btn btn-danger" data-revoke-mandate="' + esc(mnd.id) + '">Revoke</button></div>' +
				'<div class="card-sub"><strong>Actions:</strong> ' + esc((mnd.actions || []).join(', ')) +
				' · <strong>Repo:</strong> <code>' + esc(mnd.repo || '*') + '</code>' +
				' · <strong>Target branch:</strong> <code>' + esc(mnd.targetBranchPattern || '*') + '</code>' +
				' · <strong>Used:</strong> ' + (mnd.usageCount || 0) + '×</div></div>';
		});
	}
	actHtml += '</div>';

	actHtml += '<div class="section">' +
		'<div class="section-title"><span>Activity &amp; Deduplicated Notification Center</span>' +
		(unreadNotifs > 0 ? '<button class="btn btn-secondary" id="btn-ack-all">Acknowledge All (' + unreadNotifs + ')</button>' : '') +
		'</div>';

	actHtml += '<div class="filter-bar">' +
		'<select class="setting-control" id="filter-act-sev">' +
		'<option value="all"' + (activitySevFilter === 'all' ? ' selected' : '') + '>All Severities</option>' +
		'<option value="critical"' + (activitySevFilter === 'critical' ? ' selected' : '') + '>Critical &amp; Error</option>' +
		'<option value="warning"' + (activitySevFilter === 'warning' ? ' selected' : '') + '>Warning+</option>' +
		'<option value="info"' + (activitySevFilter === 'info' ? ' selected' : '') + '>Info / Observations</option>' +
		'</select>' +
		'<select class="setting-control" id="filter-act-cat">' +
		'<option value="all"' + (activityCatFilter === 'all' ? ' selected' : '') + '>All Categories</option>' +
		'<option value="locks"' + (activityCatFilter === 'locks' ? ' selected' : '') + '>Interventions &amp; Lock Conflicts</option>' +
		'<option value="quotas"' + (activityCatFilter === 'quotas' ? ' selected' : '') + '>Quotas &amp; Forecasts</option>' +
		'<option value="sessions"' + (activityCatFilter === 'sessions' ? ' selected' : '') + '>Agent Sessions</option>' +
		'<option value="observations"' + (activityCatFilter === 'observations' ? ' selected' : '') + '>Low-Confidence File Observations</option>' +
		'</select>' +
		'<label class="toggle"><input type="checkbox" id="toggle-act-acked"' + (activityShowAcked ? ' checked' : '') + '> Show acknowledged</label>' +
		'</div>';

	// Deduplicate consecutive/repeated items by dedupKey or (kind|title|message)
	const groupMap = {};
	const grouped = [];
	notifications.forEach(function (n) {
		const cat = activityCategory(n.kind);
		if (activityCatFilter !== 'all' && cat !== activityCatFilter) return;
		if (activitySevFilter === 'critical' && n.severity !== 'critical' && n.severity !== 'error') return;
		if (activitySevFilter === 'warning' && n.severity === 'info') return;
		if (activitySevFilter === 'info' && n.severity !== 'info') return;
		if (!activityShowAcked && n.acked) return;

		const key = n.dedupKey || (n.kind + '|' + n.title + '|' + n.message);
		if (!groupMap[key]) {
			const g = {
				key: key,
				latest: n,
				count: 1,
				ids: [n.id],
				unackedIds: n.acked ? [] : [n.id],
				firstAt: n.createdAt,
				lastAt: n.createdAt
			};
			groupMap[key] = g;
			grouped.push(g);
		} else {
			const g = groupMap[key];
			g.count += 1;
			g.ids.push(n.id);
			if (!n.acked) g.unackedIds.push(n.id);
			if (n.createdAt > g.lastAt) {
				g.lastAt = n.createdAt;
				g.latest = n;
			}
			if (n.createdAt < g.firstAt) {
				g.firstAt = n.createdAt;
			}
		}
	});

	if (grouped.length === 0) {
		actHtml += '<div class="no-data">No matching events in the activity log.' + (!activityShowAcked && notifications.length > 0 ? ' Toggle "Show acknowledged" to inspect history.' : '') + '</div>';
	} else {
		grouped.slice(0, 30).forEach(function (g) {
			const n = g.latest;
			const cls = n.severity === 'critical' || n.severity === 'error' ? 'badge-err' : n.severity === 'warning' ? 'badge-warn' : 'badge-info';
			const isObs = n.kind === 'unprotected_file_edit';
			const timeTitle = 'Latest: ' + formatExactDate(g.lastAt, clockFmt) + (g.count > 1 ? ' | First: ' + formatExactDate(g.firstAt, clockFmt) : '');
			actHtml += '<div class="card"><div class="card-head">' +
				'<span class="card-title">' + esc(n.title) +
				'<span class="badge ' + cls + '">' + esc(isObs ? 'OBSERVATION' : n.severity.toUpperCase()) + '</span>' +
				(n.resolvedAt ? '<span class="badge badge-ok">RESOLVED</span>' : '') +
				((n.updateCount && n.updateCount > 1) ? '<span class="badge badge-muted">↻' + n.updateCount + '</span>' : (g.count > 1 ? '<span class="badge badge-muted">×' + g.count + '</span>' : '')) +
				'</span>' +
				(g.unackedIds.length > 0
					? '<button class="btn btn-secondary" data-ack-group="' + esc(g.unackedIds.join(',')) + '">Ack</button>'
					: '<span class="label">Acked</span>') +
				'</div>' +
				'<div class="card-sub">' + esc(n.message) + ' · <span class="reset-countdown" title="' + esc(timeTitle) + '">' + timeAgo(g.lastAt) + '</span></div>';
			if (n.kind === 'intervention_required' && n.payload && n.payload.agentId && !n.acked) {
				actHtml += '<div class="card-actions">' +
					'<button class="btn" data-agent-action="approve" data-agent-id="' + esc(n.payload.agentId) + '">Approve</button>' +
					'<button class="btn btn-danger" data-agent-action="reject" data-agent-id="' + esc(n.payload.agentId) + '">Reject</button>' +
					'</div>';
			}
			actHtml += '</div>';
		});
	}
	actHtml += '</div></div>';
	contents.push(actHtml);

	// =========================================================================
	// 5. SETTINGS TAB — Unified Providers, Model Selectors, Alerts & Security
	// =========================================================================
	const sel = function (val, opt) { return val === opt ? ' selected' : ''; };
	const availModels = sup.availableModels || [];
	const connectedCount = availModels.filter(function (m) { return (m.availability || (m.connected ? 'connected' : 'catalog')) === 'connected'; }).length;
	const usableCount = availModels.filter(function (m) {
		const av = m.availability || (m.connected ? 'connected' : 'catalog');
		return av === 'connected' || av === 'configured';
	}).length;

	const filteredModels = availModels.filter(function (m) {
		const av = m.availability || (m.connected ? 'connected' : 'catalog');
		if (modelProviderFilter === 'connected' && av !== 'connected') return false;
		if (modelProviderFilter === 'usable' && av === 'catalog') return false;
		const comp = Array.isArray(m.compatibility) ? m.compatibility : [];
		if (modelCompatFilter !== 'all' && comp.indexOf(modelCompatFilter) < 0) return false;
		if (modelSearchQuery) {
			const q = modelSearchQuery.toLowerCase();
			const hay = (m.id + ' ' + (m.name || '') + ' ' + (m.provider || '') + ' ' + (m.origin || '') + ' ' + comp.join(' ')).toLowerCase();
			if (hay.indexOf(q) < 0) return false;
		}
		return true;
	});
	const datalistModels = filteredModels.length > 0 ? filteredModels : availModels;

	function modelOptionLabel(m) {
		const av = m.availability || (m.connected ? 'connected' : 'catalog');
		const comp = Array.isArray(m.compatibility) ? m.compatibility.join('/') : '';
		return (m.provider || '') + ' · ' + av + (comp ? ' [' + comp + ']' : '');
	}

	const sourceDatalist = '<datalist id="ask-source-models">' +
		datalistModels.map(function (m) { return '<option value="' + esc(m.id) + '" label="' + esc(modelOptionLabel(m)) + '"></option>'; }).join('') +
		'</datalist>';
	const targetDatalist = '<datalist id="ask-target-models">' +
		datalistModels.map(function (m) { return '<option value="' + esc(m.id) + '" label="' + esc(modelOptionLabel(m)) + '"></option>'; }).join('') +
		'</datalist>';

	let sHtml = '<div class="tab-content" id="tab-settings" style="display:none">' + sourceDatalist + targetDatalist;

	// Card A: Providers
	sHtml += '<div class="card"><div class="section-title"><span>1. AI Providers &amp; Credentials</span></div>';
	providers.forEach(function (p) {
		const statusText = !p.detected ? 'Not detected' : p.enabled ? (p.error ? 'Error' : 'Connected') : 'Disabled';
		const dotColor = !p.detected ? '#6c757d' : !p.enabled ? '#6c757d' : p.error ? '#ff6b6b' : '#37b24d';
		sHtml += '<div class="setting-row">' +
			'<div><span class="setting-label"><span class="color-dot" style="background:' + dotColor + '"></span><strong>' + esc(p.label) + '</strong>' +
			'<span class="badge">' + esc(statusText) + '</span></span>' +
			(p.detectionReason && !p.detected ? '<div class="hint" style="margin-top:2px">' + esc(p.detectionReason) + '</div>' : '') +
			(p.error ? '<div class="hint" style="margin-top:2px;color:#ff6b6b">' + esc(p.error) + '</div>' : '') +
			'</div>' +
			'<label class="toggle"><input type="checkbox" data-provider="' + p.id + '"' + (p.enabled ? ' checked' : '') + (p.detected ? '' : ' disabled') + '> Enabled</label>' +
			'</div>';
	});
	sHtml += '<div class="setting-row"><span class="setting-label">Codex binary path (blank = auto)</span><input type="text" class="setting-input wide" data-key="ask.codexPath" value="' + esc(cfg.codexPath || '') + '" placeholder="auto-detected"></div>';
	sHtml += '<div class="setting-row"><span class="setting-label">Antigravity CLI (agy) binary path (blank = auto)</span><input type="text" class="setting-input wide" data-key="ask.antigravityPath" value="' + esc(cfg.antigravityPath || '') + '" placeholder="auto-detected (~/.local/bin/agy)"></div>';
	sHtml += '<div class="setting-row"><span class="setting-label">Routatic / OpenCode DB path</span><input type="text" class="setting-input wide" data-key="ask.routaticDbPath" value="' + esc(cfg.routaticDbPath || '') + '" placeholder="~/.local/share/routatic-proxy/data.db"></div>';
	sHtml += '<div class="setting-row"><span class="setting-label">Routatic 5h / Weekly / Monthly ($)</span><span style="display:flex;gap:4px">' +
		'<input type="number" class="setting-input" style="width:58px" data-key="ask.routaticLimits.fiveHour" min="1" value="' + (cfg.routaticLimits ? cfg.routaticLimits.fiveHour : 12) + '">' +
		'<input type="number" class="setting-input" style="width:58px" data-key="ask.routaticLimits.weekly" min="1" value="' + (cfg.routaticLimits ? cfg.routaticLimits.weekly : 30) + '">' +
		'<input type="number" class="setting-input" style="width:58px" data-key="ask.routaticLimits.monthly" min="1" value="' + (cfg.routaticLimits ? cfg.routaticLimits.monthly : 60) + '">' +
		'</span></div>';
	sHtml += '</div>';

	// Card B: Model Mapping & Searchable Selectors
	const mappings = d.modelMappings || [];
	sHtml += '<div class="card"><div class="section-title"><span>2. Model Routing &amp; Mapping</span>' +
		'<span class="filter-bar" style="margin-bottom:0">' +
		'<button class="filter-pill' + (modelProviderFilter === 'connected' ? ' active' : '') + '" data-model-filter="connected">Connected (' + connectedCount + ')</button>' +
		'<button class="filter-pill' + (modelProviderFilter === 'usable' ? ' active' : '') + '" data-model-filter="usable">Connected + Configured (' + usableCount + ')</button>' +
		'<button class="filter-pill' + (modelProviderFilter === 'all' ? ' active' : '') + '" data-model-filter="all">All Catalog (' + availModels.length + ')</button>' +
		'</span></div>';
	sHtml += '<div class="filter-bar">' +
		'<select class="setting-control" id="filter-model-compat" title="Filter by runtime compatibility">' +
		'<option value="all"' + sel(modelCompatFilter, 'all') + '>All Runtimes</option>' +
		'<option value="claude"' + sel(modelCompatFilter, 'claude') + '>Claude Code</option>' +
		'<option value="codex"' + sel(modelCompatFilter, 'codex') + '>Codex CLI</option>' +
		'<option value="opencode"' + sel(modelCompatFilter, 'opencode') + '>OpenCode / API</option>' +
		'<option value="copilot"' + sel(modelCompatFilter, 'copilot') + '>GitHub Copilot</option>' +
		'</select>' +
		'<input class="mapping-input" style="flex:1;min-width:160px" id="filter-model-search" placeholder="Search discovered &amp; catalog models..." value="' + esc(modelSearchQuery) + '">' +
		'</div>';
	sHtml += '<table class="mapping-table"><thead><tr><th>Primary Model</th><th></th><th>Fallback / Target Model</th><th></th></tr></thead><tbody>';
	mappings.forEach(function (m, k) {
		sHtml += '<tr><td>' + esc(m.claudeModel) + '</td><td class="arrow">→</td>' +
			'<td><input class="mapping-input" list="ask-target-models" data-idx="' + k + '" value="' + esc(m.openCodeModel) + '" placeholder="Search or enter model ID"></td>' +
			'<td><button class="icon-btn" data-del="' + k + '" title="Delete mapping">✕</button></td></tr>';
	});
	sHtml += '</tbody></table>';
	sHtml += '<div class="add-mapping-form">' +
		'<input class="mapping-input" id="new-claude" list="ask-source-models" value="' + esc(draftMappingSource) + '" placeholder="Primary model or custom ID...">' +
		'<span class="arrow">→</span>' +
		'<input class="mapping-input" id="new-opencode" list="ask-target-models" value="' + esc(draftMappingTarget) + '" placeholder="Fallback model or custom ID...">' +
		'<button class="btn" id="btn-add-mapping">+ Add</button>' +
		'</div>';

	const modelGroups = [
		{ key: 'connected', title: 'Connected &amp; Verified Provider Models', items: filteredModels.filter(function (m) { return (m.availability || (m.connected ? 'connected' : 'catalog')) === 'connected'; }) },
		{ key: 'configured', title: 'Configured in Settings / Mappings', items: filteredModels.filter(function (m) { return m.availability === 'configured'; }) },
		{ key: 'catalog', title: 'Known Catalog Models (Unverified)', items: filteredModels.filter(function (m) { return (m.availability || (m.connected ? 'connected' : 'catalog')) === 'catalog'; }) }
	].filter(function (g) { return g.items.length > 0; });

	if (modelGroups.length > 0) {
		sHtml += '<div class="model-list">' + modelGroups.map(function (g) {
			return '<div class="model-group-hdr">' + g.title + ' (' + g.items.length + ')</div>' +
				g.items.slice(0, 40).map(function (m) {
					const av = m.availability || (m.connected ? 'connected' : 'catalog');
					const avCls = av === 'connected' ? 'badge-ok' : av === 'configured' ? 'badge-warn' : 'badge-muted';
					const avLabel = av === 'connected' ? 'Connected' : av === 'configured' ? 'Configured' : 'Catalog';
					const compTags = (Array.isArray(m.compatibility) ? m.compatibility : []).map(function (c) {
						return '<span class="badge badge-info">' + esc(c) + '</span>';
					}).join('');
					return '<div class="model-row">' +
						'<span><code>' + esc(m.id) + '</code> ' +
						(m.isDefault ? '<span class="badge badge-ok">Default</span>' : '') +
						'<span class="label"> ' + esc(m.provider) + (m.origin ? ' · ' + esc(m.origin) : '') + '</span></span>' +
						'<span style="display:flex;gap:4px;align-items:center;flex-wrap:wrap">' +
						compTags +
						'<span class="badge ' + avCls + '">' + avLabel + '</span>' +
						'<button class="btn btn-secondary" style="padding:1px 6px;font-size:10px" data-fill-source="' + esc(m.id) + '" title="Use as primary model">→ Primary</button>' +
						'<button class="btn btn-secondary" style="padding:1px 6px;font-size:10px" data-fill-target="' + esc(m.id) + '" title="Use as fallback target">→ Target</button>' +
						'</span></div>';
				}).join('');
		}).join('') + '</div>';
	} else {
		sHtml += '<div class="no-data">No discovered or catalog models match the current filter. You can still type a custom model ID directly above.</div>';
	}

	sHtml += '<details class="ask-details"><summary>Advanced: Model Family / Tier Override</summary>' +
		'<div class="setting-row"><span class="setting-label">Override family for new mapping (optional; auto-detected by default)</span>' +
		'<input class="setting-input wide" style="width:160px" id="new-family" placeholder="Auto (opus / sonnet / haiku)"></div>' +
		'<div class="hint">Current families: ' + mappings.map(function (m) { return esc(m.claudeModel + '=' + m.family); }).join(', ') + '</div>' +
		'</details>' +
		'<div class="hint">Connected models are discovered from local provider caches &amp; active configs (~/.codex/models_cache.json, ~/.claude/cache/model-catalog). Typing any manual model ID works as a custom fallback.</div>' +
		'</div>';

	// Card C: Notifications, Profiles, Cooldowns & Quiet Hours
	sHtml += '<div class="card"><div class="section-title"><span>3. Hierarchical Notifications, Profiles &amp; Quiet Hours</span></div>';
	sHtml += '<div class="setting-row"><span class="setting-label">Notification profile (autonomous = only human decisions, blockers, critical &amp; mission end)</span><select class="setting-control" data-key="ask.notifications.profile">' +
		'<option value="autonomous"' + sel(cfg.notificationProfile || 'balanced', 'autonomous') + '>Autonomous (minimal)</option>' +
		'<option value="balanced"' + sel(cfg.notificationProfile || 'balanced', 'balanced') + '>Balanced (standard)</option>' +
		'<option value="debug"' + sel(cfg.notificationProfile || 'balanced', 'debug') + '>Debug (full log)</option>' +
		'</select></div>';
	sHtml += '<div class="setting-row"><span class="setting-label">Enable intrusive desktop/IDE popups (human-addressed alerts only)</span>' +
		'<input type="checkbox" class="setting-toggle" data-key="ask.notifications.desktop"' + (cfg.desktopNotifications !== false ? ' checked' : '') + '></div>';
	sHtml += '<div class="setting-row"><span class="setting-label">Minimum severity for popups</span><select class="setting-control" data-key="ask.notifications.minimumSeverity">' +
		'<option value="info"' + sel(cfg.minimumNotificationSeverity || 'warning', 'info') + '>Info</option>' +
		'<option value="warning"' + sel(cfg.minimumNotificationSeverity || 'warning', 'warning') + '>Warning</option>' +
		'<option value="error"' + sel(cfg.minimumNotificationSeverity || 'warning', 'error') + '>Error</option>' +
		'<option value="critical"' + sel(cfg.minimumNotificationSeverity || 'warning', 'critical') + '>Critical only</option>' +
		'</select></div>';
	sHtml += '<div class="setting-row"><span class="setting-label">Default alert cooldown (minutes)</span><input type="number" class="setting-input" data-key="ask.notifications.cooldownMinutes" min="1" max="240" value="' + (cfg.notificationCooldownMinutes || 15) + '"></div>';
	sHtml += '<div class="setting-row"><span class="setting-label">Quiet hours (-1 = disabled, 0-23h)</span><span style="display:flex;gap:6px;align-items:center">' +
		'<span class="label">From</span><input type="number" class="setting-input" style="width:56px" data-key="ask.notifications.quietHoursStart" min="-1" max="23" value="' + (cfg.quietHoursStart != null ? cfg.quietHoursStart : -1) + '">' +
		'<span class="label">To</span><input type="number" class="setting-input" style="width:56px" data-key="ask.notifications.quietHoursEnd" min="-1" max="23" value="' + (cfg.quietHoursEnd != null ? cfg.quietHoursEnd : -1) + '">' +
		'</span></div>';
	sHtml += '</div>';

	// Card D: Status Bar, Daemon, Kanban, MCP & Security
	sHtml += '<div class="card"><div class="section-title"><span>4. Status Bar, Daemon, Integrations &amp; Security</span></div>';
	sHtml += '<div class="setting-row"><span class="setting-label">Status bar countdown window</span><select class="setting-control" data-key="ask.statusBar"><option value="5h"' + sel(cfg.statusBar, '5h') + '>Short (5h)</option><option value="7d"' + sel(cfg.statusBar, '7d') + '>Long (7d)</option><option value="both"' + sel(cfg.statusBar, 'both') + '>Both</option></select></div>';
	sHtml += '<div class="setting-row"><span class="setting-label">Status bar percentage source</span><select class="setting-control" data-key="ask.statusBarColorFrom"><option value="5h"' + sel(cfg.colorFrom, '5h') + '>Short window</option><option value="7d"' + sel(cfg.colorFrom, '7d') + '>Long window</option><option value="max"' + sel(cfg.colorFrom, 'max') + '>Highest</option></select></div>';
	sHtml += '<div class="setting-row"><span class="setting-label">Status bar summary mode</span><select class="setting-control" data-key="ask.statusBarAggregate"><option value="average"' + sel(cfg.aggregate, 'average') + '>Average</option><option value="max"' + sel(cfg.aggregate, 'max') + '>Highest</option><option value="perProvider"' + sel(cfg.aggregate, 'perProvider') + '>Show each</option></select></div>';
	sHtml += '<div class="setting-row"><span class="setting-label">Clock format</span><select class="setting-control" data-key="ask.clockFormat"><option value="auto"' + sel(cfg.clockFmt, 'auto') + '>Auto</option><option value="12h"' + sel(cfg.clockFmt, '12h') + '>12h</option><option value="24h"' + sel(cfg.clockFmt, '24h') + '>24h</option></select></div>';
	sHtml += '<div class="setting-row"><span class="setting-label">Thresholds (Warning % / Error %)</span><span style="display:flex;gap:6px">' +
		'<input type="number" class="setting-input" style="width:60px" data-key="ask.warningThreshold" min="1" max="99" value="' + warnT + '">' +
		'<input type="number" class="setting-input" style="width:60px" data-key="ask.errorThreshold" min="1" max="100" value="' + errT + '">' +
		'</span></div>';
	sHtml += '<div class="setting-row"><span class="setting-label">GitHub Kanban repository (owner/repo)</span><input type="text" class="setting-input wide" data-key="ask.kanban.githubRepo" value="' + esc(cfg.githubRepo || '') + '" placeholder="auto-detect from .git/config"></div>';
	sHtml += '<div class="setting-row"><span class="setting-label">Local kanban.md path (blank = auto)</span><input type="text" class="setting-input wide" data-key="ask.kanban.filePath" value="' + esc(cfg.kanbanFilePath || '') + '" placeholder="workspace/kanban.md"></div>';
	sHtml += '<div class="setting-row"><span class="setting-label">Linear Kanban integration</span><span class="badge ' + (cfg.linearApiKeySet ? 'badge-ok' : 'badge-muted') + '">' + (cfg.linearApiKeySet ? 'API Key Configured' : 'Not Configured — set in VS Code Settings') + '</span></div>';
	sHtml += '<div class="setting-row"><span class="setting-label">Core HTTP/SSE Daemon URL(s)</span><code>' + esc((sup.listeningUrls && sup.listeningUrls.length > 0 ? sup.listeningUrls.join(', ') : sup.daemonUrl) || 'Disabled') + '</code></div>';
	sHtml += '<div class="card-actions" style="margin-top:10px">' +
		'<button class="btn" id="btn-generate-pair-qr">Generate Scoped Mobile QR Pairing URI</button>' +
		'<button class="btn btn-secondary" id="btn-run-doctor">Run Diagnostics (Doctor)</button>' +
		'<button class="btn btn-secondary" data-integration="rollback-latest">Rollback Workspace Hooks</button>' +
		'<button class="btn btn-secondary" id="btn-open-settings">Open All VS Code Settings</button>' +
		'</div></div>';

	// Card E: Orchestration Engines, Project Profiles & Unified Install
	const policy = sup.policy || null;
	const profilesCatalog = sup.profiles || null;
	const engines = sup.engines || [];
	const profileNames = profilesCatalog && profilesCatalog.profiles ? Object.keys(profilesCatalog.profiles) : ['minimal', 'standard', 'orchestration', 'review'];
	const activeProfile = (policy && policy.activeProfile) || 'standard';
	sHtml += '<div class="card"><div class="section-title"><span>5. Orchestration Engines, Profiles &amp; Unified Install</span></div>';
	if (engines.length > 0) {
		engines.forEach(function (eng) {
			sHtml += '<div class="setting-row">' +
				'<div><span class="setting-label"><span class="color-dot" style="background:' + (eng.available ? '#37b24d' : '#6c757d') + '"></span><strong>' + esc(eng.label) + '</strong>' +
				'<span class="badge ' + (eng.available ? 'badge-ok' : 'badge-muted') + '">' + (eng.available ? 'Available' : 'Not Found') + '</span>' +
				'<span class="badge badge-confidence">' + esc(eng.executionMode) + '</span></span>' +
				'<div class="hint" style="margin-top:2px">' + esc(eng.reason) + (eng.version ? ' · ' + esc(eng.version) : '') + '</div></div>' +
				'<code>' + esc(eng.engine) + '</code></div>';
		});
	}
	sHtml += '<div class="setting-row"><span class="setting-label">Project Skill Profile (' + esc(profilesCatalog ? profilesCatalog.source : 'builtin') + ')</span>' +
		'<span style="display:flex;gap:6px;align-items:center">' +
		'<select class="setting-control" id="select-kit-profile">' +
		profileNames.map(function (pn) {
			return '<option value="' + esc(pn) + '"' + (activeProfile === pn ? ' selected' : '') + '>' + esc(pn) + '</option>';
		}).join('') +
		'</select>' +
		'<button class="btn" id="btn-sync-profile">Sync Profile</button>' +
		'</span></div>';
	if (policy) {
		sHtml += '<div class="setting-row"><span class="setting-label">Parallel Tasks / Retries / Isolation Strategy</span>' +
			'<span class="value">' + (policy.concurrency ? policy.concurrency.maxParallelTasks : 3) + ' parallel · ' +
			(policy.budgets ? policy.budgets.maxTaskRetries : 2) + ' retries · ' +
			esc(policy.git ? policy.git.strategy : 'worktree') + '</span></div>';
		sHtml += '<div class="setting-row"><span class="setting-label">Approval-Gated Sensitive Actions</span>' +
			'<span class="label">' + esc((policy.security && policy.security.humanApprovalActions ? policy.security.humanApprovalActions : []).join(', ')) + '</span></div>';
	}
	sHtml += '<div class="card-actions" style="margin-top:10px">' +
		'<button class="btn btn-secondary" id="btn-install-update-ask">Install / Update Stable CLI &amp; MCP Launchers</button>' +
		'</div></div></div>';
	contents.push(sHtml);

	const tabsEl = document.getElementById('tabs');
	const contentEl = document.getElementById('content');
	const activeInputId = document.activeElement && document.activeElement.id;
	const activeSelStart = (document.activeElement && typeof document.activeElement.selectionStart === 'number') ? document.activeElement.selectionStart : null;
	if (tabsEl) tabsEl.innerHTML = tabs.join('');
	if (contentEl) contentEl.innerHTML = contents.join('');
	if (activeInputId === 'filter-task-search' || activeInputId === 'filter-model-search' || activeInputId === 'new-claude' || activeInputId === 'new-opencode' || activeInputId === 'new-mission-title' || activeInputId === 'new-mission-objective') {
		const restoredEl = document.getElementById(activeInputId);
		if (restoredEl && restoredEl.focus) {
			restoredEl.focus();
			if (activeSelStart !== null && restoredEl.setSelectionRange) {
				try { restoredEl.setSelectionRange(activeSelStart, activeSelStart); } catch (e) {}
			}
		}
	}

	// Bind tabs + accessible keyboard arrow navigation
	const tabEls = document.querySelectorAll('.tab');
	tabEls.forEach(function (tab, idx) {
		tab.addEventListener('click', function () { switchTab(tab.dataset.tab); });
		tab.addEventListener('keydown', function (ev) {
			if (ev.key === 'ArrowRight' || ev.key === 'ArrowLeft') {
				const dir = ev.key === 'ArrowRight' ? 1 : -1;
				const next = tabEls[(idx + dir + tabEls.length) % tabEls.length];
				if (next) {
					switchTab(next.dataset.tab);
					if (next.focus) next.focus();
				}
			} else if (ev.key === 'Enter' || ev.key === ' ') {
				ev.preventDefault();
				switchTab(tab.dataset.tab);
			}
		});
	});

	document.querySelectorAll('[data-jump-tab]').forEach(function (el) {
		el.addEventListener('click', function () { switchTab(el.dataset.jumpTab); });
	});

	// Settings bindings
	document.querySelectorAll('.setting-control[data-key], .setting-input[data-key], .setting-toggle[data-key]').forEach(function (el) {
		el.addEventListener('change', function () {
			const val = el.type === 'checkbox' ? Boolean(el.checked) : el.type === 'number' ? Number(el.value) : el.value;
			vscode.postMessage({ command: 'updateSetting', key: el.dataset.key, value: val });
		});
	});
	document.querySelectorAll('input[data-provider]').forEach(function (el) {
		el.addEventListener('change', function () {
			vscode.postMessage({ command: 'toggleProvider', provider: el.dataset.provider, value: el.checked });
		});
	});
	document.querySelectorAll('[data-model-filter]').forEach(function (el) {
		el.addEventListener('click', function () {
			modelProviderFilter = el.dataset.modelFilter;
			persistUiState();
			if (lastRenderData) render(lastRenderData);
		});
	});
	var fModCompat = document.getElementById('filter-model-compat');
	if (fModCompat) fModCompat.addEventListener('change', function () { modelCompatFilter = fModCompat.value; persistUiState(); if (lastRenderData) render(lastRenderData); });
	var fModSearch = document.getElementById('filter-model-search');
	if (fModSearch) fModSearch.addEventListener('input', function () { modelSearchQuery = fModSearch.value; persistUiState(); if (lastRenderData) render(lastRenderData); });
	var newClaudeEl = document.getElementById('new-claude');
	if (newClaudeEl) newClaudeEl.addEventListener('input', function () { draftMappingSource = newClaudeEl.value; });
	var newOpenCodeEl = document.getElementById('new-opencode');
	if (newOpenCodeEl) newOpenCodeEl.addEventListener('input', function () { draftMappingTarget = newOpenCodeEl.value; });
	document.querySelectorAll('[data-fill-source]').forEach(function (el) {
		el.addEventListener('click', function () {
			draftMappingSource = el.dataset.fillSource || '';
			var inp = document.getElementById('new-claude');
			if (inp) { inp.value = draftMappingSource; inp.focus(); }
		});
	});
	document.querySelectorAll('[data-fill-target]').forEach(function (el) {
		el.addEventListener('click', function () {
			draftMappingTarget = el.dataset.fillTarget || '';
			var inp = document.getElementById('new-opencode');
			if (inp) { inp.value = draftMappingTarget; inp.focus(); }
		});
	});
	document.querySelectorAll('.mapping-input[data-idx]').forEach(function (el) {
		el.addEventListener('change', function () {
			vscode.postMessage({ command: 'updateMapping', idx: Number(el.dataset.idx), value: el.value });
		});
	});
	document.querySelectorAll('[data-del]').forEach(function (el) {
		el.addEventListener('click', function () {
			vscode.postMessage({ command: 'deleteMapping', idx: Number(el.dataset.del) });
		});
	});
	var addBtn = document.getElementById('btn-add-mapping');
	if (addBtn) {
		addBtn.addEventListener('click', function () {
			var claudeInput = document.getElementById('new-claude');
			var openCodeInput = document.getElementById('new-opencode');
			var familyInput = document.getElementById('new-family');
			var claudeVal = claudeInput ? claudeInput.value.trim() : '';
			var openCodeVal = openCodeInput ? openCodeInput.value.trim() : '';
			var familyVal = familyInput ? familyInput.value.trim() : '';
			if (claudeVal && openCodeVal) {
				vscode.postMessage({
					command: 'addMapping',
					claudeModel: claudeVal,
					openCodeModel: openCodeVal,
					family: familyVal || inferFamilyJs(claudeVal)
				});
			}
		});
	}

	// Agents & Locks bindings (with inline two-step confirmations)
	document.querySelectorAll('[data-agent-filter]').forEach(function (el) {
		el.addEventListener('click', function () {
			agentStateFilter = el.dataset.agentFilter;
			persistUiState();
			if (lastRenderData) render(lastRenderData);
		});
	});
	document.querySelectorAll('[data-confirm-stop]').forEach(function (el) {
		el.addEventListener('click', function () {
			pendingConfirmStopId = el.dataset.confirmStop;
			if (lastRenderData) render(lastRenderData);
		});
	});
	document.querySelectorAll('[data-cancel-stop]').forEach(function (el) {
		el.addEventListener('click', function () {
			pendingConfirmStopId = null;
			if (lastRenderData) render(lastRenderData);
		});
	});
	document.querySelectorAll('[data-agent-action]').forEach(function (el) {
		el.addEventListener('click', function () {
			pendingConfirmStopId = null;
			vscode.postMessage({ command: 'agentAction', agentId: el.dataset.agentId, action: el.dataset.agentAction });
		});
	});
	var scanBtn = document.getElementById('btn-scan-agents');
	if (scanBtn) {
		scanBtn.addEventListener('click', function () { vscode.postMessage({ command: 'scanAgents' }); });
	}
	var markAllAgentsBtn = document.getElementById('btn-mark-all-read');
	if (markAllAgentsBtn) {
		markAllAgentsBtn.addEventListener('click', function () { vscode.postMessage({ command: 'markAllAgentsRead' }); });
	}
	var confirmReleaseAllBtn = document.getElementById('btn-confirm-release-all');
	if (confirmReleaseAllBtn) {
		confirmReleaseAllBtn.addEventListener('click', function () {
			pendingConfirmReleaseAll = true;
			if (lastRenderData) render(lastRenderData);
		});
	}
	var cancelReleaseAllBtn = document.getElementById('btn-cancel-release-all');
	if (cancelReleaseAllBtn) {
		cancelReleaseAllBtn.addEventListener('click', function () {
			pendingConfirmReleaseAll = false;
			if (lastRenderData) render(lastRenderData);
		});
	}
	var releaseAllBtn = document.getElementById('btn-release-all-locks');
	if (releaseAllBtn) {
		releaseAllBtn.addEventListener('click', function () {
			pendingConfirmReleaseAll = false;
			vscode.postMessage({ command: 'releaseAllLocks' });
		});
	}
	document.querySelectorAll('[data-release-lock]').forEach(function (el) {
		el.addEventListener('click', function () {
			vscode.postMessage({ command: 'releaseLock', path: el.dataset.releaseLock });
		});
	});
	var confirmApplyBtn = document.getElementById('btn-confirm-apply-hooks');
	if (confirmApplyBtn) {
		confirmApplyBtn.addEventListener('click', function () {
			pendingConfirmApplyHooks = true;
			if (lastRenderData) render(lastRenderData);
		});
	}
	var cancelApplyBtn = document.getElementById('btn-cancel-apply-hooks');
	if (cancelApplyBtn) {
		cancelApplyBtn.addEventListener('click', function () {
			pendingConfirmApplyHooks = false;
			if (lastRenderData) render(lastRenderData);
		});
	}
	var execApplyBtn = document.getElementById('btn-exec-apply-hooks');
	if (execApplyBtn) {
		execApplyBtn.addEventListener('click', function () {
			pendingConfirmApplyHooks = false;
			vscode.postMessage({ command: 'integrationAction', action: 'apply-workspace' });
		});
	}
	document.querySelectorAll('[data-integration]').forEach(function (el) {
		el.addEventListener('click', function () {
			vscode.postMessage({ command: 'integrationAction', action: el.dataset.integration });
		});
	});

	// Tasks bindings
	var fProj = document.getElementById('filter-task-project');
	if (fProj) fProj.addEventListener('change', function () { taskProjectFilter = fProj.value; persistUiState(); if (lastRenderData) render(lastRenderData); });
	var fSrc = document.getElementById('filter-task-source');
	if (fSrc) fSrc.addEventListener('change', function () { taskSourceFilter = fSrc.value; persistUiState(); if (lastRenderData) render(lastRenderData); });
	var fStat = document.getElementById('filter-task-status');
	if (fStat) fStat.addEventListener('change', function () { taskStatusFilter = fStat.value; persistUiState(); if (lastRenderData) render(lastRenderData); });
	var fSearch = document.getElementById('filter-task-search');
	if (fSearch) fSearch.addEventListener('input', function () { taskSearchQuery = fSearch.value; persistUiState(); if (lastRenderData) render(lastRenderData); });

	var syncKbBtn = document.getElementById('btn-sync-kanban');
	if (syncKbBtn) syncKbBtn.addEventListener('click', function () { vscode.postMessage({ command: 'syncKanban' }); });
	var toggleConnBtn = document.getElementById('btn-toggle-connectors');
	if (toggleConnBtn) toggleConnBtn.addEventListener('click', function () {
		taskConnectorsExpanded = !connectorsOpen;
		persistUiState();
		if (lastRenderData) render(lastRenderData);
	});
	document.querySelectorAll('[data-connect-kanban]').forEach(function (el) {
		el.addEventListener('click', function () {
			vscode.postMessage({ command: 'connectKanbanProvider', provider: el.dataset.connectKanban });
		});
	});
	document.querySelectorAll('[data-test-kanban]').forEach(function (el) {
		el.addEventListener('click', function () {
			vscode.postMessage({ command: 'testKanbanProvider', provider: el.dataset.testKanban });
		});
	});
	document.querySelectorAll('[data-disconnect-kanban]').forEach(function (el) {
		el.addEventListener('click', function () {
			vscode.postMessage({ command: 'disconnectKanbanProvider', provider: el.dataset.disconnectKanban });
		});
	});
	var addKbBtn = document.getElementById('btn-add-kanban');
	if (addKbBtn) {
		addKbBtn.addEventListener('click', function () {
			var titleEl = document.getElementById('new-kanban-title');
			var title = titleEl ? titleEl.value.trim() : '';
			if (title) vscode.postMessage({ command: 'createTask', title: title });
		});
	}
	document.querySelectorAll('.kanban-status-select').forEach(function (el) {
		el.addEventListener('change', function () {
			vscode.postMessage({ command: 'moveTask', taskId: el.dataset.taskId, status: el.value });
		});
	});

	// Activity bindings
	var fSev = document.getElementById('filter-act-sev');
	if (fSev) fSev.addEventListener('change', function () { activitySevFilter = fSev.value; persistUiState(); if (lastRenderData) render(lastRenderData); });
	var fCat = document.getElementById('filter-act-cat');
	if (fCat) fCat.addEventListener('change', function () { activityCatFilter = fCat.value; persistUiState(); if (lastRenderData) render(lastRenderData); });
	var tAcked = document.getElementById('toggle-act-acked');
	if (tAcked) tAcked.addEventListener('change', function () { activityShowAcked = tAcked.checked; persistUiState(); if (lastRenderData) render(lastRenderData); });

	var ackAllBtn = document.getElementById('btn-ack-all');
	if (ackAllBtn) ackAllBtn.addEventListener('click', function () { vscode.postMessage({ command: 'ackAllNotifications' }); });
	document.querySelectorAll('[data-ack-group]').forEach(function (el) {
		el.addEventListener('click', function () {
			const ids = String(el.dataset.ackGroup || '').split(',').filter(Boolean);
			ids.forEach(function (id) { vscode.postMessage({ command: 'ackNotification', id: id }); });
		});
	});

	// Missions & Arbitrations bindings
	var mTitleEl = document.getElementById('new-mission-title');
	if (mTitleEl) mTitleEl.addEventListener('input', function () { draftMissionTitle = mTitleEl.value; });
	var mObjEl = document.getElementById('new-mission-objective');
	if (mObjEl) mObjEl.addEventListener('input', function () { draftMissionObjective = mObjEl.value; });
	var createStartBtn = document.getElementById('btn-create-start-mission');
	if (createStartBtn) createStartBtn.addEventListener('click', function () {
		var obj = (mObjEl ? mObjEl.value : draftMissionObjective).trim();
		var ttl = (mTitleEl ? mTitleEl.value : draftMissionTitle).trim();
		if (obj) {
			draftMissionTitle = '';
			draftMissionObjective = '';
			vscode.postMessage({ command: 'createMission', title: ttl, objective: obj, startImmediately: true });
		}
	});
	var createDraftBtn = document.getElementById('btn-create-draft-mission');
	if (createDraftBtn) createDraftBtn.addEventListener('click', function () {
		var obj = (mObjEl ? mObjEl.value : draftMissionObjective).trim();
		var ttl = (mTitleEl ? mTitleEl.value : draftMissionTitle).trim();
		if (obj) {
			draftMissionTitle = '';
			draftMissionObjective = '';
			vscode.postMessage({ command: 'createMission', title: ttl, objective: obj, startImmediately: false });
		}
	});
	document.querySelectorAll('[data-mission-filter]').forEach(function (el) {
		el.addEventListener('click', function () {
			missionStatusFilter = el.dataset.missionFilter;
			persistUiState();
			if (lastRenderData) render(lastRenderData);
		});
	});
	var fMisSearch = document.getElementById('filter-mission-search');
	if (fMisSearch) fMisSearch.addEventListener('input', function () { missionSearchQuery = fMisSearch.value; persistUiState(); if (lastRenderData) render(lastRenderData); });
	document.querySelectorAll('details[data-collapsible]').forEach(function (el) {
		el.addEventListener('toggle', function () {
			collapsedSections[el.dataset.collapsible] = !el.open;
			persistUiState();
		});
	});
	document.querySelectorAll('[data-mission-action]').forEach(function (el) {
		el.addEventListener('click', function () {
			vscode.postMessage({ command: 'missionAction', missionId: el.dataset.missionId, action: el.dataset.missionAction });
		});
	});
	document.querySelectorAll('[data-close-mission]').forEach(function (el) {
		el.addEventListener('click', function () {
			vscode.postMessage({ command: 'closeMission', missionId: el.dataset.missionId, reason: el.dataset.closeMission });
		});
	});
	document.querySelectorAll('[data-decide-approval]').forEach(function (el) {
		el.addEventListener('click', function () {
			vscode.postMessage({
				command: 'decideApproval',
				approvalId: el.dataset.approvalId,
				decision: el.dataset.decideApproval,
				persistAsMandate: el.dataset.persistMandate === '1'
			});
		});
	});
	var grantDevBtn = document.getElementById('btn-grant-dev-mandates');
	if (grantDevBtn) grantDevBtn.addEventListener('click', function () { vscode.postMessage({ command: 'grantDevMandates' }); });
	document.querySelectorAll('[data-revoke-mandate]').forEach(function (el) {
		el.addEventListener('click', function () {
			vscode.postMessage({ command: 'revokeMandate', mandateId: el.dataset.revokeMandate });
		});
	});
	var pairQrBtn = document.getElementById('btn-generate-pair-qr');
	if (pairQrBtn) pairQrBtn.addEventListener('click', function () { vscode.postMessage({ command: 'generatePairingQr' }); });
	var histPrevBtn = document.getElementById('btn-hist-prev');
	if (histPrevBtn) histPrevBtn.addEventListener('click', function () { historyAgentPage = Math.max(0, historyAgentPage - 1); if (lastRenderData) render(lastRenderData); });
	var histNextBtn = document.getElementById('btn-hist-next');
	if (histNextBtn) histNextBtn.addEventListener('click', function () { historyAgentPage = historyAgentPage + 1; if (lastRenderData) render(lastRenderData); });
	document.querySelectorAll('[data-reassign-btn]').forEach(function (el) {
		el.addEventListener('click', function () {
			var pair = String(el.dataset.reassignBtn || '');
			var parts = pair.split('::');
			if (parts.length !== 2) return;
			var engSel = document.querySelector('[data-reassign-engine="' + pair + '"]');
			var modInp = document.querySelector('[data-reassign-model="' + pair + '"]');
			var eng = engSel ? engSel.value : '';
			var mod = modInp ? modInp.value.trim() : '';
			var provMap = { 'claude-code': 'anthropic', 'codex-cli': 'openai', 'gemini-cli': 'google', 'opencode-cli': 'opencode', 'deterministic-local': 'local' };
			vscode.postMessage({
				command: 'reassignTask',
				missionId: parts[0],
				taskId: parts[1],
				engine: eng,
				provider: provMap[eng] || undefined,
				model: mod || 'auto'
			});
		});
	});
	var syncProfileBtn = document.getElementById('btn-sync-profile');
	if (syncProfileBtn) syncProfileBtn.addEventListener('click', function () {
		var profSel = document.getElementById('select-kit-profile');
		var prof = profSel ? profSel.value : 'standard';
		vscode.postMessage({ command: 'syncProfile', profile: prof });
	});
	var installAskBtn = document.getElementById('btn-install-update-ask');
	if (installAskBtn) installAskBtn.addEventListener('click', function () {
		vscode.postMessage({ command: 'installUpdateAsk' });
	});

	// Tools & Footer bindings
	var copyMcpBtn = document.getElementById('btn-copy-mcp');
	if (copyMcpBtn) copyMcpBtn.addEventListener('click', function () { vscode.postMessage({ command: 'copyMcpConfig' }); });
	var doctorBtn = document.getElementById('btn-run-doctor');
	if (doctorBtn) doctorBtn.addEventListener('click', function () { vscode.postMessage({ command: 'runDoctor' }); });
	var openSettingsBtn = document.getElementById('btn-open-settings');
	if (openSettingsBtn) openSettingsBtn.addEventListener('click', function () { vscode.postMessage({ command: 'openSettings' }); });

	const ids = tabs.map(function (t) { return t.match(/data-tab="([^"]+)"/)[1]; });
	switchTab(ids.indexOf(activeTab) >= 0 ? activeTab : ids[0]);
}

var refreshBtn = document.getElementById('btn-refresh');
if (refreshBtn) {
	refreshBtn.addEventListener('click', function () { vscode.postMessage({ command: 'refresh' }); });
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
	private lastSupervision: PanelSupervisionData | null = null;
	private lastPostedMessage: unknown = null;
	private readyReceivedCount = 0;
	private configSub: vscode.Disposable;

	constructor(
		private readonly extensionUri: vscode.Uri,
		private readonly handlers: PanelActionHandlers,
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
		const payload = {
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
				supervision: this.lastSupervision,
				config: {
					statusBar: cfg.mode,
					colorFrom: cfg.colorSource,
					aggregate: cfg.aggregate,
					clockFmt: cfg.clockFormat,
					codexPath: cfg.codexPath,
					antigravityPath: cfg.antigravityPath,
					routaticDbPath: cfg.routaticDbPath,
					routaticLimits: cfg.routaticLimits,
					notificationProfile: cfg.notificationProfile,
					desktopNotifications: cfg.desktopNotifications,
					minimumNotificationSeverity: cfg.minimumNotificationSeverity,
					notificationCooldownMinutes: cfg.notificationCooldownMinutes,
					quietHoursStart: cfg.quietHoursStart ?? -1,
					quietHoursEnd: cfg.quietHoursEnd ?? -1,
					githubRepo: cfg.githubRepo,
					kanbanFilePath: cfg.kanbanFilePath,
					notionDatabaseId: cfg.notionDatabaseId,
					linearApiKeySet: Boolean(
						cfg.linearApiKey ||
							this.lastSupervision?.kanbanConnectors?.find((c) => c.id === 'linear')?.configured,
					),
					notionApiKeySet: Boolean(
						cfg.notionApiKey ||
							this.lastSupervision?.kanbanConnectors?.find((c) => c.id === 'notion')?.configured,
					),
				},
			},
		};
		this.lastPostedMessage = payload;
		this.panel.webview.postMessage(payload);
	}

	show(combined: CombinedState, supervision?: PanelSupervisionData): void {
		this.lastCombined = combined;
		if (supervision) {
			this.lastSupervision = supervision;
		}
		if (this.panel) {
			this.sendData();
			this.panel.reveal(vscode.ViewColumn.One, true);
			return;
		}
		this.panel = vscode.window.createWebviewPanel(
			'claudeUsage',
			'ASK — Agent Supervision Kernel',
			{ viewColumn: vscode.ViewColumn.One, preserveFocus: true },
			{ enableScripts: true, retainContextWhenHidden: true },
		);
		this.panel.iconPath = vscode.Uri.joinPath(this.extensionUri, 'resources', 'icon.png');
		this.panel.webview.onDidReceiveMessage((msg) => {
			if ((msg as Record<string, unknown>)?.command === 'ready') {
				this.readyReceivedCount++;
			}
			return this.handleMessage(msg as Record<string, unknown>);
		});
		this.panel.webview.html = buildShellHtml();
		this.sendData();
		this.panel.onDidDispose(() => {
			this.panel = undefined;
		});
	}

	private async handleMessage(msg: Record<string, unknown>): Promise<void> {
		if (msg.command === 'ready') {
			this.sendData();
		} else if (msg.command === 'refresh') {
			vscode.commands.executeCommand('ask.refresh');
		} else if (msg.command === 'updateSetting') {
			const key = String(msg.key || '');
			if (key.startsWith(`${CONFIG_SECTION}.`)) {
				await vscode.workspace
					.getConfiguration()
					.update(key, msg.value, vscode.ConfigurationTarget.Global);
			}
		} else if (msg.command === 'toggleProvider') {
			await setProviderEnabled(msg.provider as ProviderId, Boolean(msg.value));
			vscode.commands.executeCommand('ask.refresh');
		} else if (msg.command === 'updateMapping') {
			const mappings = [...(this.lastCombined?.modelMappings ?? [])];
			const idx = Number(msg.idx);
			if (mappings[idx]) {
				mappings[idx] = { ...mappings[idx], openCodeModel: String(msg.value) };
				await this.handlers.onMappingsChanged(mappings);
			}
		} else if (msg.command === 'addMapping') {
			const mappings = [...(this.lastCombined?.modelMappings ?? [])];
			mappings.push({
				claudeModel: String(msg.claudeModel),
				openCodeModel: String(msg.openCodeModel),
				family: String(msg.family || 'custom'),
			});
			await this.handlers.onMappingsChanged(mappings);
		} else if (msg.command === 'deleteMapping') {
			const mappings = [...(this.lastCombined?.modelMappings ?? [])];
			const idx = Number(msg.idx);
			if (!Number.isNaN(idx) && idx >= 0 && idx < mappings.length) {
				mappings.splice(idx, 1);
				await this.handlers.onMappingsChanged(mappings);
			}
		} else if (msg.command === 'agentAction') {
			await this.handlers.onAgentAction?.(
				String(msg.agentId),
				msg.action as 'approve' | 'reject' | 'pause' | 'stop' | 'mark_read',
			);
		} else if (msg.command === 'markAllAgentsRead') {
			await this.handlers.onMarkAllAgentsRead?.();
		} else if (msg.command === 'scanAgents') {
			await this.handlers.onScanAgents?.();
		} else if (msg.command === 'releaseLock') {
			await this.handlers.onReleaseLock?.(String(msg.path));
		} else if (msg.command === 'releaseAllLocks') {
			await this.handlers.onReleaseAllLocks?.();
		} else if (msg.command === 'createTask') {
			await this.handlers.onCreateTask?.(String(msg.title));
		} else if (msg.command === 'moveTask') {
			await this.handlers.onMoveTask?.(String(msg.taskId), msg.status as KanbanStatus);
		} else if (msg.command === 'syncKanban') {
			await this.handlers.onSyncKanban?.();
		} else if (msg.command === 'connectKanbanProvider') {
			await this.handlers.onConnectKanbanProvider?.(String(msg.provider) as KanbanSource);
		} else if (msg.command === 'testKanbanProvider') {
			await this.handlers.onTestKanbanProvider?.(String(msg.provider) as KanbanSource);
		} else if (msg.command === 'disconnectKanbanProvider') {
			await this.handlers.onDisconnectKanbanProvider?.(String(msg.provider) as KanbanSource);
		} else if (msg.command === 'ackNotification') {
			await this.handlers.onAckNotification?.(String(msg.id));
		} else if (msg.command === 'ackAllNotifications') {
			await this.handlers.onAckAllNotifications?.();
		} else if (msg.command === 'copyMcpConfig') {
			await this.handlers.onCopyMcpConfig?.();
		} else if (msg.command === 'integrationAction') {
			await this.handlers.onIntegrationAction?.(String(msg.action));
		} else if (msg.command === 'runDoctor') {
			await this.handlers.onRunDoctor?.();
		} else if (msg.command === 'createMission') {
			await this.handlers.onCreateMission?.({
				title: String(msg.title || ''),
				objective: String(msg.objective || ''),
				startImmediately: Boolean(msg.startImmediately),
			});
		} else if (msg.command === 'missionAction') {
			await this.handlers.onMissionAction?.(
				String(msg.missionId || ''),
				msg.action as 'start' | 'pause' | 'resume' | 'cancel' | 'consolidate',
			);
		} else if (msg.command === 'closeMission') {
			const r = String(msg.reason || 'abandoned');
			const reason = r === 'superseded' || r === 'partial_complete' ? r : 'abandoned';
			await this.handlers.onCloseMission?.(String(msg.missionId || ''), reason);
		} else if (msg.command === 'reassignTask') {
			await this.handlers.onReassignTask?.(String(msg.missionId || ''), String(msg.taskId || ''), {
				provider: msg.provider ? String(msg.provider) : undefined,
				engine: msg.engine ? String(msg.engine) : undefined,
				model: msg.model ? String(msg.model) : undefined,
				effort: msg.effort ? String(msg.effort) : undefined,
			});
		} else if (msg.command === 'decideApproval') {
			await this.handlers.onDecideApproval?.(
				String(msg.approvalId || ''),
				msg.decision === 'approved' ? 'approved' : 'rejected',
				{ persistAsMandate: Boolean(msg.persistAsMandate) },
			);
		} else if (msg.command === 'grantDevMandates') {
			await this.handlers.onGrantDevMandates?.();
		} else if (msg.command === 'revokeMandate') {
			await this.handlers.onRevokeMandate?.(String(msg.mandateId || ''));
		} else if (msg.command === 'generatePairingQr') {
			await this.handlers.onGeneratePairingQr?.();
		} else if (msg.command === 'syncProfile') {
			await this.handlers.onSyncProfile?.(String(msg.profile || 'standard'));
		} else if (msg.command === 'installUpdateAsk') {
			await this.handlers.onInstallUpdateAsk?.();
		} else if (msg.command === 'openSettings') {
			vscode.commands.executeCommand('workbench.action.openSettings', CONFIG_SECTION);
		}
	}

	async simulateMessage(msg: Record<string, unknown>): Promise<void> {
		await this.handleMessage(msg);
	}

	isVisible(): boolean {
		return Boolean(this.panel);
	}

	getHtml(): string {
		return this.panel?.webview.html ?? '';
	}

	getLastMessage(): unknown {
		return this.lastPostedMessage;
	}

	getReadyCount(): number {
		return this.readyReceivedCount;
	}

	update(combined: CombinedState, supervision?: PanelSupervisionData): void {
		this.lastCombined = combined;
		if (supervision) {
			this.lastSupervision = supervision;
		}
		if (this.panel) {
			this.sendData();
		}
	}

	dispose(): void {
		this.panel?.dispose();
		this.configSub.dispose();
	}
}
