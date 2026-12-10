import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFile } from 'child_process';
import { randomUUID } from 'crypto';
import type { ProviderId } from '../providers/types';
import { redactSecrets } from './config';
import type { SessionLockEngine } from './lockEngine';
import type { StateStore } from './stateStore';

export type AgentStatus =
	| 'thinking'
	| 'executing_tool'
	| 'waiting_approval'
	| 'blocked'
	| 'completed'
	| 'idle'
	| 'error'
	| 'stopped'
	| 'disconnected';

export type AgentStateConfidence = 'confirmed' | 'inferred' | 'unknown';

export type AgentSessionIndicator =
	| 'working'
	| 'waiting_input'
	| 'completed_unread'
	| 'idle'
	| 'blocked'
	| 'failed'
	| 'disconnected';

export interface PendingApproval {
	id: string;
	prompt: string;
	requestedAt: number;
	decidingAuthority?: 'human' | 'orchestrator' | 'policy_engine';
	requestRecipient?: 'human' | 'orchestrator' | 'agent';
	delegatedBy?: string;
	escalationDepth?: number;
	parentApprovalId?: string;
	decision?: 'approved' | 'rejected';
	decidedAt?: number;
}

export interface AgentSession {
	id: string;
	name: string;
	provider: ProviderId | 'unknown';
	source: 'process' | 'hook' | 'mcp' | 'daemon' | 'vscode';
	pid?: number;
	workspace: string;
	cwd: string;
	status: AgentStatus;
	stateConfidence?: AgentStateConfidence;
	indicator?: AgentSessionIndicator;
	unreadCompletion?: boolean;
	completedAt?: number;
	currentTask: string;
	taskId?: string;
	stepProgress?: string;
	lastError?: string;
	tokensUsed: number;
	pendingApproval?: PendingApproval;
	startedAt: number;
	updatedAt: number;
}

/**
 * Derives a compact visual indicator and confidence tier from an AgentSession.
 * Never infers waiting-for-input or unread completion solely from OS process existence.
 */
export function deriveSessionIndicator(
	agent: Pick<AgentSession, 'status' | 'source' | 'stateConfidence' | 'unreadCompletion'>,
): { indicator: AgentSessionIndicator; label: string; confidence: AgentStateConfidence } {
	const confidence: AgentStateConfidence =
		agent.stateConfidence ??
		(agent.source === 'hook' || agent.source === 'mcp' || agent.source === 'vscode'
			? 'confirmed'
			: agent.source === 'process'
				? 'inferred'
				: 'unknown');

	if (agent.status === 'blocked') {
		return { indicator: 'blocked', label: 'Blocked', confidence };
	}
	if (agent.status === 'error') {
		return { indicator: 'failed', label: 'Failed', confidence };
	}
	if (agent.status === 'disconnected') {
		return { indicator: 'disconnected', label: 'Disconnected', confidence };
	}
	if (agent.status === 'waiting_approval') {
		if (confidence === 'confirmed') {
			return { indicator: 'waiting_input', label: 'Waiting for Input', confidence };
		}
		return { indicator: 'idle', label: 'Idle (Unconfirmed)', confidence };
	}
	if (agent.status === 'completed') {
		if (agent.unreadCompletion && confidence === 'confirmed') {
			return { indicator: 'completed_unread', label: 'Completed (Unread)', confidence };
		}
		return { indicator: 'idle', label: 'Completed', confidence };
	}
	if (agent.status === 'executing_tool' || agent.status === 'thinking') {
		return { indicator: 'working', label: 'Working', confidence };
	}
	return {
		indicator: 'idle',
		label: agent.status === 'stopped' ? 'Stopped' : 'Idle',
		confidence,
	};
}

export interface DiscoveredProcess {
	pid: number;
	ppid?: number;
	name: string;
	commandLine: string;
	activeChildCommand?: string;
	provider: ProviderId | 'unknown';
}

export interface ClaudeSessionFileMeta {
	pid: number;
	sessionId: string;
	cwd: string;
	name: string;
	status: string;
	entrypoint: string;
	startedAt: number;
	updatedAt: number;
}

export interface CodexSessionMeta {
	id: string;
	threadName: string;
	cwd?: string;
	updatedAt: number;
}

export interface WorkspaceModificationEvent {
	workspace: string;
	filePath: string;
	detectedAt: number;
	activeAgents: number;
	holdingLockAgent?: string;
}

export type AgentCoordinatorEvent =
	| { type: 'agent_updated'; agent: AgentSession }
	| { type: 'approval_requested'; agent: AgentSession }
	| { type: 'approval_decided'; agent: AgentSession; decision: 'approved' | 'rejected' }
	| { type: 'agent_completed'; agent: AgentSession }
	| { type: 'agent_error'; agent: AgentSession }
	| { type: 'concurrent_file_activity'; activity: WorkspaceModificationEvent };

interface AgentCoordinatorOptions {
	store?: StateStore;
	lockEngine?: SessionLockEngine;
	onEvent?: (event: AgentCoordinatorEvent) => void;
	staleProcessTtlMs?: number;
	claudeDir?: string;
	codexDir?: string;
	runProcessScan?: () => Promise<string>;
}

const KNOWN_AGENT_EXECUTABLES: Array<{ pattern: RegExp; provider: ProviderId; label: string }> = [
	{ pattern: /^(?:claude)(?:\.exe)?$/i, provider: 'claude', label: 'Claude Code' },
	{ pattern: /^(?:codex)(?:\.exe)?$/i, provider: 'codex', label: 'Codex CLI' },
	{ pattern: /^(?:agy|antigravity)(?:\.exe)?$/i, provider: 'antigravity', label: 'Antigravity CLI' },
	{ pattern: /^(?:routatic-proxy|oc-go-cc|opencode)(?:\.exe)?$/i, provider: 'routatic', label: 'OpenCode / routatic' },
	{ pattern: /^(?:github-copilot|copilot-language-server)(?:\.exe)?$/i, provider: 'copilot', label: 'GitHub Copilot' },
];

const EXCLUDED_SHELL_OR_HELPER_EXECUTABLES =
	/^(?:bash|sh|zsh|fish|dash|cmd|powershell|pwsh|conhost|git|rg|grep|findstr|codex-computer-use-swift|codex-windows-sandbox-service|chatgpt)(?:\.exe)?$/i;

function isProcessPidAlive(pid: number | undefined): boolean {
	if (!pid || pid <= 0) {
		return false;
	}
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException)?.code;
		return code === 'EPERM';
	}
}

function extractExecutableBasename(rawToken: string): string {
	const cleaned = rawToken.trim().replace(/^["']|["']$/g, '');
	if (!cleaned) {
		return '';
	}
	return path.win32.basename(cleaned);
}

function splitFirstArgvToken(cmd: string): { exe: string; rest: string } {
	const trimmed = cmd.trim();
	if (!trimmed) {
		return { exe: '', rest: '' };
	}
	if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
		const quote = trimmed[0];
		const end = trimmed.indexOf(quote, 1);
		if (end > 0) {
			return {
				exe: extractExecutableBasename(trimmed.slice(1, end)),
				rest: trimmed.slice(end + 1).trim(),
			};
		}
	}
	const spaceIdx = trimmed.search(/\s/);
	if (spaceIdx < 0) {
		return { exe: extractExecutableBasename(trimmed), rest: '' };
	}
	return {
		exe: extractExecutableBasename(trimmed.slice(0, spaceIdx)),
		rest: trimmed.slice(spaceIdx + 1).trim(),
	};
}

function matchAgentProcess(procName: string, cmd: string): { provider: ProviderId; label: string } | null {
	if (
		/(?:cocrutv|ask-mcp|ask\.cjs)/i.test(cmd) ||
		/Win32_Process/i.test(cmd) ||
		/--type=(?:renderer|gpu-process|utility|crashpad-handler|zygote|broker)/i.test(cmd)
	) {
		return null;
	}

	const nameBase = extractExecutableBasename(procName);
	const { exe: cmdExe, rest: cmdRest } = splitFirstArgvToken(cmd);

	if (
		EXCLUDED_SHELL_OR_HELPER_EXECUTABLES.test(nameBase) ||
		EXCLUDED_SHELL_OR_HELPER_EXECUTABLES.test(cmdExe)
	) {
		return null;
	}

	for (const matcher of KNOWN_AGENT_EXECUTABLES) {
		if (matcher.pattern.test(nameBase) || matcher.pattern.test(cmdExe)) {
			return { provider: matcher.provider, label: matcher.label };
		}
	}

	if (/^node(?:\.exe)?$/i.test(nameBase) || /^node(?:\.exe)?$/i.test(cmdExe)) {
		const scriptMatch = splitFirstArgvToken(cmdRest);
		const scriptBase = scriptMatch.exe.replace(/\.(?:c|m)?js$/i, '');
		for (const matcher of KNOWN_AGENT_EXECUTABLES) {
			if (matcher.pattern.test(scriptBase)) {
				return { provider: matcher.provider, label: matcher.label };
			}
		}
	}

	return null;
}

export function readClaudeSessionFiles(claudeDir = path.join(os.homedir(), '.claude')): Map<number, ClaudeSessionFileMeta> {
	const map = new Map<number, ClaudeSessionFileMeta>();
	const sessionsDir = path.join(claudeDir, 'sessions');
	try {
		if (!fs.existsSync(sessionsDir)) {
			return map;
		}
		for (const entry of fs.readdirSync(sessionsDir)) {
			if (!entry.endsWith('.json')) {
				continue;
			}
			try {
				const raw = JSON.parse(fs.readFileSync(path.join(sessionsDir, entry), 'utf-8')) as Partial<ClaudeSessionFileMeta>;
				if (typeof raw.pid === 'number' && raw.pid > 0) {
					map.set(raw.pid, {
						pid: raw.pid,
						sessionId: String(raw.sessionId || ''),
						cwd: String(raw.cwd || ''),
						name: String(raw.name || ''),
						status: String(raw.status || 'idle'),
						entrypoint: String(raw.entrypoint || ''),
						startedAt: Number(raw.startedAt || Date.now()),
						updatedAt: Number(raw.updatedAt || Date.now()),
					});
				}
			} catch {
				/* skip malformed session file */
			}
		}
	} catch {
		/* ignore missing directory */
	}
	return map;
}

function findNewestCodexRolloutCwd(codexDir: string, sessionId: string): string | undefined {
	const sessionsRoot = path.join(codexDir, 'sessions');
	try {
		if (!fs.existsSync(sessionsRoot)) {
			return undefined;
		}
		const years = fs.readdirSync(sessionsRoot).sort().reverse();
		for (const y of years.slice(0, 2)) {
			const yPath = path.join(sessionsRoot, y);
			if (!fs.statSync(yPath).isDirectory()) {
				continue;
			}
			const months = fs.readdirSync(yPath).sort().reverse();
			for (const m of months.slice(0, 2)) {
				const mPath = path.join(yPath, m);
				if (!fs.statSync(mPath).isDirectory()) {
					continue;
				}
				const days = fs.readdirSync(mPath).sort().reverse();
				for (const d of days.slice(0, 3)) {
					const dPath = path.join(mPath, d);
					if (!fs.statSync(dPath).isDirectory()) {
						continue;
					}
					const files = fs.readdirSync(dPath).filter((f) => f.endsWith('.jsonl')).sort().reverse();
					const target = (sessionId ? files.find((f) => f.includes(sessionId)) : undefined) ?? files[0];
					if (target) {
						const fd = fs.openSync(path.join(dPath, target), 'r');
						try {
							const buf = Buffer.alloc(4096);
							const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
							const firstLine = buf.toString('utf-8', 0, bytes).split(/\r?\n/)[0];
							if (firstLine) {
								const parsed = JSON.parse(firstLine) as { type?: string; payload?: { cwd?: string } };
								if (parsed.type === 'session_meta' && parsed.payload?.cwd) {
									return parsed.payload.cwd;
								}
							}
						} finally {
							fs.closeSync(fd);
						}
					}
				}
			}
		}
	} catch {
		/* ignore */
	}
	return undefined;
}

export function readLatestCodexSessionMeta(codexDir = path.join(os.homedir(), '.codex')): CodexSessionMeta | null {
	try {
		const idxPath = path.join(codexDir, 'session_index.jsonl');
		if (!fs.existsSync(idxPath)) {
			return null;
		}
		const lines = fs.readFileSync(idxPath, 'utf-8').trim().split(/\r?\n/).filter(Boolean);
		if (lines.length === 0) {
			return null;
		}
		const last = JSON.parse(lines[lines.length - 1]) as {
			id?: string;
			thread_name?: string;
			updated_at?: string;
		};
		const id = String(last.id || '');
		const updatedAt = last.updated_at ? new Date(last.updated_at).getTime() : 0;
		const cwd = findNewestCodexRolloutCwd(codexDir, id);
		return {
			id,
			threadName: String(last.thread_name || 'Codex Session'),
			cwd,
			updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0,
		};
	} catch {
		return null;
	}
}

interface RawProcessRow {
	pid: number;
	ppid?: number;
	name: string;
	cmd: string;
}

/**
 * Pure parser for process scan lines from Windows CIM JSON or POSIX `ps` output.
 */
export function parseProcessScanOutput(raw: string, platform = process.platform): DiscoveredProcess[] {
	const trimmed = raw.trim();
	if (!trimmed) {
		return [];
	}

	const rawRows: RawProcessRow[] = [];

	if (platform === 'win32' || trimmed.startsWith('[') || trimmed.startsWith('{')) {
		try {
			const parsed = JSON.parse(trimmed);
			const items = Array.isArray(parsed) ? parsed : [parsed];
			for (const item of items) {
				const pid = Number(item.ProcessId ?? item.pid ?? 0);
				const ppid = item.ParentProcessId !== undefined ? Number(item.ParentProcessId) : undefined;
				const name = String(item.Name ?? item.name ?? '');
				const cmd = String(item.CommandLine ?? item.commandLine ?? name);
				if (pid && cmd) {
					rawRows.push({ pid, ppid: Number.isFinite(ppid) ? ppid : undefined, name, cmd });
				}
			}
		} catch {
			/* fall through to line-by-line POSIX parsing */
		}
	}

	if (rawRows.length === 0) {
		for (const line of trimmed.split(/\r?\n/)) {
			const withPpid = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/);
			if (withPpid) {
				rawRows.push({
					pid: Number(withPpid[1]),
					ppid: Number(withPpid[2]),
					name: withPpid[3],
					cmd: withPpid[4],
				});
				continue;
			}
			const simple = line.trim().match(/^(\d+)\s+(\S+)\s+(.*)$/);
			if (simple) {
				rawRows.push({
					pid: Number(simple[1]),
					name: simple[2],
					cmd: simple[3],
				});
			}
		}
	}

	const found: DiscoveredProcess[] = [];
	const foundByPid = new Map<number, DiscoveredProcess>();

	for (const row of rawRows) {
		const matched = matchAgentProcess(row.name, row.cmd);
		if (matched) {
			const entry: DiscoveredProcess = {
				pid: row.pid,
				ppid: row.ppid,
				name: matched.label,
				commandLine: redactSecrets(row.cmd).slice(0, 240),
				provider: matched.provider,
			};
			found.push(entry);
			foundByPid.set(row.pid, entry);
		}
	}

	// Second pass: attach active child tool/shell commands to their parent agent PID.
	for (const row of rawRows) {
		if (!row.ppid || foundByPid.has(row.pid)) {
			continue;
		}
		const parent = foundByPid.get(row.ppid);
		if (!parent) {
			continue;
		}
		const childExe = extractExecutableBasename(row.name);
		if (
			/^(?:conhost|crashpad-handler|openconsole)(?:\.exe)?$/i.test(childExe) ||
			/\b(?:mcp(?:-server)?|cocrutv-mcp|modelcontextprotocol)\b|--stdio\b|mcp-server\.js/i.test(row.cmd)
		) {
			continue;
		}
		if (!parent.activeChildCommand) {
			parent.activeChildCommand = redactSecrets(row.cmd).slice(0, 200);
		}
	}

	return found;
}

export class AgentCoordinator {
	private agents = new Map<string, AgentSession>();
	private watchers = new Map<string, fs.FSWatcher>();
	private debounceTimers = new Map<string, NodeJS.Timeout>();
	private readonly store?: StateStore;
	private readonly lockEngine?: SessionLockEngine;
	private readonly onEvent?: (event: AgentCoordinatorEvent) => void;
	private readonly staleProcessTtlMs: number;
	private readonly claudeDir: string;
	private readonly codexDir: string;
	private readonly customRunProcessScan?: () => Promise<string>;

	constructor(options: AgentCoordinatorOptions = {}) {
		this.store = options.store;
		this.lockEngine = options.lockEngine;
		this.onEvent = options.onEvent;
		this.staleProcessTtlMs = options.staleProcessTtlMs ?? 5 * 60 * 1000;
		this.claudeDir = options.claudeDir ?? path.join(os.homedir(), '.claude');
		this.codexDir = options.codexDir ?? path.join(os.homedir(), '.codex');
		this.customRunProcessScan = options.runProcessScan;
		this.syncFromStore();
	}

	syncFromStore(): void {
		if (!this.store) {
			return;
		}
		const now = Date.now();
		const nextMap = new Map<string, AgentSession>();
		for (const raw of this.store.getAllAgentJsons()) {
			try {
				const parsed = JSON.parse(raw) as AgentSession;
				if (!parsed?.id) {
					continue;
				}
				const isHelperNoise =
					parsed.source === 'process' &&
					(/--type=(?:renderer|gpu-process|utility|crashpad-handler|zygote|broker)/i.test(parsed.currentTask) ||
						/codex-windows-sandbox-service|codex-computer-use-swift/i.test(parsed.currentTask) ||
						/\b(?:bash|sh|zsh|cmd|powershell)(?:\.exe)?["']?\s+-c\b/i.test(parsed.currentTask) ||
						(parsed.status === 'completed' && now - parsed.updatedAt > 60000));
				if (isHelperNoise) {
					this.store.deleteAgent(parsed.id);
					continue;
				}
				if (
					parsed.source === 'process' &&
					parsed.pid &&
					parsed.status !== 'completed' &&
					parsed.status !== 'stopped' &&
					parsed.status !== 'disconnected' &&
					now - parsed.updatedAt > 5000 &&
					!isProcessPidAlive(parsed.pid)
				) {
					parsed.status = 'disconnected';
					parsed.stateConfidence = 'inferred';
					parsed.unreadCompletion = false;
					parsed.stepProgress = 'Process exited';
					parsed.updatedAt = now;
					parsed.indicator = deriveSessionIndicator(parsed).indicator;
					this.lockEngine?.releaseAgentLocks(parsed.id);
					this.store.saveAgentJson(parsed.id, JSON.stringify(parsed), parsed.updatedAt);
				} else if (
					(parsed.source === 'mcp' || parsed.source === 'daemon' || parsed.source === 'hook') &&
					(parsed.status === 'executing_tool' || parsed.status === 'thinking') &&
					now - parsed.updatedAt > 120000
				) {
					parsed.status = 'idle';
					parsed.stepProgress = 'Idle (no recent activity)';
					parsed.indicator = deriveSessionIndicator(parsed).indicator;
					this.store.saveAgentJson(parsed.id, JSON.stringify(parsed), parsed.updatedAt);
				} else {
					const derived = deriveSessionIndicator(parsed);
					parsed.stateConfidence = parsed.stateConfidence ?? derived.confidence;
					parsed.indicator = derived.indicator;
				}
				nextMap.set(parsed.id, parsed);
			} catch {
				/* ignore malformed entry */
			}
		}
		this.agents = nextMap;
	}

	private persistAgent(agent: AgentSession): void {
		this.agents.set(agent.id, agent);
		if (this.store) {
			this.store.saveAgentJson(agent.id, JSON.stringify(agent), agent.updatedAt);
		}
	}

	registerOrUpdateAgent(
		input: Partial<AgentSession> & { id: string },
	): AgentSession {
		this.syncFromStore();
		const now = Date.now();
		const existing = this.agents.get(input.id);
		const prevStatus = existing?.status;
		const nextStatus = input.status ?? existing?.status ?? 'thinking';
		const source = input.source ?? existing?.source ?? 'mcp';
		const stateConfidence: AgentStateConfidence =
			input.stateConfidence ??
			existing?.stateConfidence ??
			(source === 'hook' || source === 'mcp' || source === 'vscode'
				? 'confirmed'
				: source === 'process'
					? 'inferred'
					: 'unknown');
		const unreadCompletion =
			'unreadCompletion' in input
				? Boolean(input.unreadCompletion)
				: nextStatus === 'thinking' ||
					  nextStatus === 'executing_tool' ||
					  nextStatus === 'waiting_approval' ||
					  nextStatus === 'disconnected'
					? false
					: nextStatus === 'completed' && prevStatus !== 'completed' && stateConfidence === 'confirmed'
						? true
						: Boolean(existing?.unreadCompletion);
		const completedAt =
			'completedAt' in input
				? input.completedAt
				: nextStatus === 'completed'
					? existing?.completedAt ?? now
					: existing?.completedAt;

		const draft: AgentSession = {
			id: input.id,
			name: input.name ?? existing?.name ?? input.id,
			provider: input.provider ?? existing?.provider ?? 'unknown',
			source,
			pid: input.pid ?? existing?.pid,
			workspace: input.workspace ?? existing?.workspace ?? process.cwd(),
			cwd: input.cwd ?? existing?.cwd ?? input.workspace ?? process.cwd(),
			status: nextStatus,
			stateConfidence,
			unreadCompletion,
			completedAt,
			currentTask: input.currentTask ?? existing?.currentTask ?? 'Active session',
			taskId: input.taskId ?? existing?.taskId,
			stepProgress: 'stepProgress' in input ? input.stepProgress : existing?.stepProgress,
			lastError: input.lastError !== undefined ? input.lastError : existing?.lastError,
			tokensUsed: input.tokensUsed ?? existing?.tokensUsed ?? 0,
			pendingApproval:
				input.pendingApproval !== undefined
					? input.pendingApproval
					: nextStatus === 'waiting_approval' && (!existing?.pendingApproval || existing.pendingApproval.decision)
						? {
								id: randomUUID(),
								prompt: input.currentTask || existing?.currentTask || 'Approval requested',
								requestedAt: now,
							}
						: existing?.pendingApproval,
			startedAt: existing?.startedAt ?? input.startedAt ?? now,
			updatedAt: now,
		};
		const next: AgentSession = {
			...draft,
			indicator: deriveSessionIndicator(draft).indicator,
		};

		this.persistAgent(next);
		this.onEvent?.({ type: 'agent_updated', agent: next });

		if (next.status === 'completed' && prevStatus !== 'completed') {
			this.onEvent?.({ type: 'agent_completed', agent: next });
		}
		if ((next.status === 'error' || next.status === 'blocked') && prevStatus !== next.status) {
			this.onEvent?.({ type: 'agent_error', agent: next });
		}
		if (
			next.status === 'waiting_approval' &&
			next.pendingApproval &&
			!next.pendingApproval.decision &&
			prevStatus !== 'waiting_approval'
		) {
			this.onEvent?.({ type: 'approval_requested', agent: next });
		}

		return next;
	}

	/**
	 * Marks an agent session completed, recording unread completion status when confirmed
	 * by a native hook or MCP tool result.
	 */
	completeAgent(agentId: string, summary?: string, confirmed = true): AgentSession {
		this.lockEngine?.releaseAgentLocks(agentId);
		const now = Date.now();
		return this.registerOrUpdateAgent({
			id: agentId,
			status: 'completed',
			stateConfidence: confirmed ? 'confirmed' : 'inferred',
			unreadCompletion: confirmed,
			completedAt: now,
			stepProgress: summary || 'Completed',
		});
	}

	/** Marks a single completed agent session's result as read. */
	markCompletionRead(agentId: string): boolean {
		this.syncFromStore();
		const existing = this.agents.get(agentId);
		if (!existing || !existing.unreadCompletion) {
			return false;
		}
		const updatedDraft: AgentSession = {
			...existing,
			unreadCompletion: false,
			updatedAt: existing.updatedAt,
		};
		const updated: AgentSession = {
			...updatedDraft,
			indicator: deriveSessionIndicator(updatedDraft).indicator,
		};
		this.persistAgent(updated);
		this.onEvent?.({ type: 'agent_updated', agent: updated });
		return true;
	}

	/** Marks all completed sessions with unread results as read and returns count updated. */
	markAllCompletionsRead(): number {
		this.syncFromStore();
		let count = 0;
		for (const existing of this.agents.values()) {
			if (existing.unreadCompletion) {
				const updatedDraft: AgentSession = {
					...existing,
					unreadCompletion: false,
				};
				const updated: AgentSession = {
					...updatedDraft,
					indicator: deriveSessionIndicator(updatedDraft).indicator,
				};
				this.persistAgent(updated);
				count++;
			}
		}
		if (count > 0) {
			for (const a of this.agents.values()) {
				if (a.status === 'completed') {
					this.onEvent?.({ type: 'agent_updated', agent: a });
					break;
				}
			}
		}
		return count;
	}

	requestApproval(
		agentId: string,
		prompt: string,
		routing?: {
			decidingAuthority?: PendingApproval['decidingAuthority'];
			requestRecipient?: PendingApproval['requestRecipient'];
			delegatedBy?: string;
			escalationDepth?: number;
			parentApprovalId?: string;
		},
	): AgentSession {
		const approval: PendingApproval = {
			id: randomUUID(),
			prompt,
			requestedAt: Date.now(),
			decidingAuthority: routing?.decidingAuthority ?? 'human',
			requestRecipient: routing?.requestRecipient ?? 'human',
			delegatedBy: routing?.delegatedBy,
			escalationDepth: routing?.escalationDepth ?? 0,
			parentApprovalId: routing?.parentApprovalId,
		};
		return this.registerOrUpdateAgent({
			id: agentId,
			status: 'waiting_approval',
			stateConfidence: 'confirmed',
			pendingApproval: approval,
		});
	}

	respondToApproval(
		agentId: string,
		decision: 'approved' | 'rejected',
	): { updated: boolean; agent?: AgentSession; message: string } {
		this.syncFromStore();
		const existing = this.agents.get(agentId);
		if (!existing) {
			return { updated: false, message: `Agent ${agentId} not found` };
		}
		if (
			existing.status !== 'waiting_approval' ||
			!existing.pendingApproval ||
			existing.pendingApproval.decision
		) {
			return {
				updated: false,
				agent: existing,
				message: `Agent ${existing.name} has no pending approval request`,
			};
		}
		const updated: AgentSession = {
			...existing,
			status: decision === 'approved' ? 'executing_tool' : 'stopped',
			pendingApproval: { ...existing.pendingApproval, decision, decidedAt: Date.now() },
			updatedAt: Date.now(),
		};
		this.persistAgent(updated);
		this.onEvent?.({ type: 'approval_decided', agent: updated, decision });
		this.onEvent?.({ type: 'agent_updated', agent: updated });
		return {
			updated: true,
			agent: updated,
			message: `Agent ${updated.name} ${decision}`,
		};
	}

	stopAgent(agentId: string): { stopped: boolean; agent?: AgentSession; message: string } {
		this.syncFromStore();
		const existing = this.agents.get(agentId);
		if (!existing) {
			return { stopped: false, message: `Agent ${agentId} not found` };
		}
		if (existing.source === 'process' && existing.pid && existing.pid !== process.pid) {
			try {
				process.kill(existing.pid, 'SIGTERM');
			} catch {
				/* process may have already exited or require elevated permission */
			}
		}
		this.lockEngine?.releaseAgentLocks(agentId);
		const updated: AgentSession = {
			...existing,
			status: 'stopped',
			updatedAt: Date.now(),
		};
		this.persistAgent(updated);
		this.onEvent?.({ type: 'agent_updated', agent: updated });
		return { stopped: true, agent: updated, message: `Stopped ${updated.name}` };
	}

	pauseAgent(agentId: string): { paused: boolean; agent?: AgentSession; message: string } {
		this.syncFromStore();
		const existing = this.agents.get(agentId);
		if (!existing) {
			return { paused: false, message: `Agent ${agentId} not found` };
		}
		const updated: AgentSession = {
			...existing,
			status: 'blocked',
			stepProgress: 'Paused by user',
			updatedAt: Date.now(),
		};
		this.persistAgent(updated);
		this.onEvent?.({ type: 'agent_updated', agent: updated });
		return { paused: true, agent: updated, message: `Paused ${updated.name}` };
	}

	getAgent(agentId: string): AgentSession | null {
		this.syncFromStore();
		return this.agents.get(agentId) ?? null;
	}

	listAgents(includeInactive = true): AgentSession[] {
		this.syncFromStore();
		const now = Date.now();
		const list = Array.from(this.agents.values()).filter((a) => {
			if (includeInactive) {
				return true;
			}
			const isTerminal = a.status === 'completed' || a.status === 'stopped' || a.status === 'disconnected';
			const isFresh = now - a.updatedAt < this.staleProcessTtlMs;
			return !isTerminal && isFresh;
		});
		return list.sort((a, b) => b.updatedAt - a.updatedAt);
	}

	async discoverLocalAgents(defaultWorkspace = process.cwd()): Promise<AgentSession[]> {
		this.syncFromStore();
		const rawOutput = this.customRunProcessScan ? await this.customRunProcessScan() : await this.runProcessScan();
		const procs = parseProcessScanOutput(rawOutput);
		const claudeMetaMap = readClaudeSessionFiles(this.claudeDir);
		const codexMeta = readLatestCodexSessionMeta(this.codexDir);
		const now = Date.now();
		const seenProcIds = new Set<string>();
		let seenCodexServer = false;

		// Prefer Codex processes with active child commands when deduplicating background servers.
		procs.sort((a, b) => Number(Boolean(b.activeChildCommand)) - Number(Boolean(a.activeChildCommand)));

		for (const proc of procs) {
			const id = `proc-${proc.provider}-${proc.pid}`;
			if (proc.provider === 'codex' && /\b(?:app-server|exec-server)\b/i.test(proc.commandLine)) {
				if (seenCodexServer) {
					if (this.agents.has(id)) {
						this.agents.delete(id);
						this.store?.deleteAgent(id);
					}
					continue;
				}
				seenCodexServer = true;
			}

			seenProcIds.add(id);
			const existing = this.agents.get(id);
			const hasConfirmedApproval = existing?.status === 'waiting_approval' && existing.stateConfidence === 'confirmed';

			let name = `${proc.name} #${proc.pid}`;
			let workspace = existing?.workspace ?? defaultWorkspace;
			let cwd = existing?.cwd ?? defaultWorkspace;
			let status: AgentStatus = hasConfirmedApproval ? 'waiting_approval' : 'idle';
			let stateConfidence: AgentStateConfidence = hasConfirmedApproval ? 'confirmed' : 'inferred';
			let currentTask = existing?.currentTask ?? proc.commandLine;
			const stepProgress = proc.activeChildCommand;

			if (proc.provider === 'claude') {
				const meta = claudeMetaMap.get(proc.pid);
				if (meta) {
					stateConfidence = 'confirmed';
					if (meta.name) {
						name = `Claude Code (${meta.name})`;
					}
					if (meta.cwd) {
						workspace = meta.cwd;
						cwd = meta.cwd;
					}
					if (!hasConfirmedApproval) {
						if (proc.activeChildCommand) {
							status = 'executing_tool';
						} else if (meta.status === 'idle') {
							status = 'idle';
						} else if (
							meta.status === 'busy' ||
							meta.status === 'running' ||
							(!meta.status && meta.updatedAt > 0 && now - meta.updatedAt < 30000)
						) {
							status = 'thinking';
						} else {
							status = 'idle';
						}
					}
					if (!existing?.currentTask || existing.currentTask === proc.commandLine) {
						currentTask = `${meta.entrypoint || 'claude'} — ${meta.name || meta.cwd}`;
					}
				} else if (!hasConfirmedApproval) {
					status = proc.activeChildCommand ? 'executing_tool' : 'idle';
					stateConfidence = 'inferred';
				}
			} else if (proc.provider === 'codex') {
				const isServer = /\b(?:app-server|exec-server)\b/i.test(proc.commandLine);
				const isRecentlyUpdated = codexMeta !== null && codexMeta.updatedAt > 0 && now - codexMeta.updatedAt < 30000;
				if (isServer) {
					name = codexMeta?.threadName ? `Codex (${codexMeta.threadName.slice(0, 32)})` : `Codex Server #${proc.pid}`;
					if (codexMeta?.cwd) {
						workspace = codexMeta.cwd;
						cwd = codexMeta.cwd;
					}
					if (!hasConfirmedApproval) {
						status = proc.activeChildCommand ? 'executing_tool' : isRecentlyUpdated ? 'thinking' : 'idle';
					}
					currentTask = codexMeta?.threadName ? `Codex Server — ${codexMeta.threadName}` : proc.commandLine;
				} else if (!hasConfirmedApproval) {
					status = proc.activeChildCommand ? 'executing_tool' : isRecentlyUpdated ? 'thinking' : 'idle';
				}
				stateConfidence = 'inferred';
			} else if (!hasConfirmedApproval) {
				status = proc.activeChildCommand ? 'executing_tool' : 'idle';
				stateConfidence = 'inferred';
			}

			this.registerOrUpdateAgent({
				id,
				name,
				provider: proc.provider,
				source: 'process',
				pid: proc.pid,
				workspace,
				cwd,
				status,
				stateConfidence,
				unreadCompletion: false,
				currentTask,
				stepProgress,
			});
		}

		// Transition disappeared OS processes to disconnected (never fabricate confirmed completion),
		// and downgrade stale hook/MCP/daemon sessions to idle.
		for (const [id, agent] of this.agents) {
			if (
				agent.source === 'process' &&
				!seenProcIds.has(id) &&
				agent.status !== 'completed' &&
				agent.status !== 'stopped' &&
				agent.status !== 'disconnected' &&
				(!agent.pid || !isProcessPidAlive(agent.pid) || now - agent.updatedAt > 5000)
			) {
				this.lockEngine?.releaseAgentLocks(id);
				this.registerOrUpdateAgent({
					id,
					status: 'disconnected',
					stateConfidence: 'inferred',
					unreadCompletion: false,
					stepProgress: 'Process exited without completion event',
				});
			} else if (
				(agent.source === 'mcp' || agent.source === 'daemon' || agent.source === 'hook') &&
				(agent.status === 'executing_tool' || agent.status === 'thinking') &&
				now - agent.updatedAt > 120000
			) {
				const idleDraft: AgentSession = {
					...agent,
					status: 'idle',
					stepProgress: 'Idle (no recent activity)',
				};
				this.persistAgent({
					...idleDraft,
					indicator: deriveSessionIndicator(idleDraft).indicator,
				});
			}
		}

		return this.listAgents(true);
	}

	private runProcessScan(): Promise<string> {
		return new Promise((resolve) => {
			if (process.platform === 'win32') {
				execFile(
					'powershell.exe',
					[
						'-NoProfile',
						'-NonInteractive',
						'-Command',
						'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress',
					],
					{ timeout: 5000, maxBuffer: 8 * 1024 * 1024 },
					(err, stdout) => {
						resolve(err ? '' : stdout || '');
					},
				);
			} else {
				execFile('ps', ['-eo', 'pid,ppid,comm,args'], { timeout: 5000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
					resolve(err ? '' : stdout || '');
				});
			}
		});
	}

	watchWorkspace(workspacePath: string): void {
		const resolved = path.resolve(workspacePath);
		if (this.watchers.has(resolved) || !fs.existsSync(resolved)) {
			return;
		}
		const onFsEvent = (_eventType: string, filename: string | Buffer | null) => {
			if (!filename) {
				return;
			}
			const name = filename.toString();
			const normName = name.replace(/\\/g, '/');
			if (
				/(?:^|\/)(?:\.git|node_modules|\.gradle|out|dist|build|\.vscode-test)(?:\/|$)/.test(normName) ||
				/\.(?:vsix|db|db-wal|db-shm)$/i.test(normName)
			) {
				return;
			}
			const fullPath = path.join(resolved, name);
			const existingTimer = this.debounceTimers.get(fullPath);
			if (existingTimer) {
				clearTimeout(existingTimer);
			}
			const delay = 300 + Math.floor(Math.random() * 51);
			const timer = setTimeout(() => {
				this.debounceTimers.delete(fullPath);
				const activeAgents = this.listAgents(false).filter((a) => {
					if (a.status !== 'executing_tool' && a.status !== 'thinking') {
						return false;
					}
					const normAgentWs = a.workspace ? path.resolve(a.workspace) : '';
					if (!normAgentWs) {
						return true;
					}
					return process.platform === 'win32'
						? normAgentWs.toLowerCase() === resolved.toLowerCase()
						: normAgentWs === resolved;
				}).length;
				const lock = this.lockEngine?.getLock(fullPath, resolved);
				this.onEvent?.({
					type: 'concurrent_file_activity',
					activity: {
						workspace: resolved,
						filePath: fullPath,
						detectedAt: Date.now(),
						activeAgents,
						holdingLockAgent: lock?.agentName,
					},
				});
			}, delay);
			this.debounceTimers.set(fullPath, timer);
		};
		try {
			let watcher: fs.FSWatcher;
			try {
				watcher = fs.watch(resolved, { recursive: true }, onFsEvent);
			} catch {
				watcher = fs.watch(resolved, { recursive: false }, onFsEvent);
			}
			this.watchers.set(resolved, watcher);
		} catch {
			/* ignore watch permission failures */
		}
	}

	dispose(): void {
		for (const watcher of this.watchers.values()) {
			try {
				watcher.close();
			} catch {
				/* ignore */
			}
		}
		this.watchers.clear();
		for (const timer of this.debounceTimers.values()) {
			clearTimeout(timer);
		}
		this.debounceTimers.clear();
	}
}
