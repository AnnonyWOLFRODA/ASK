import * as fs from 'fs';
import * as path from 'path';
import type { CocrutvCore } from '../core/daemon';
import type { KanbanStatus } from '../kanban/types';
import { selectWindow, type ProviderId } from '../providers/types';

export interface JsonRpcRequest {
	jsonrpc: '2.0';
	id?: string | number | null;
	method: string;
	params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
	jsonrpc: '2.0';
	id: string | number | null;
	result?: unknown;
	error?: { code: number; message: string; data?: unknown };
}

export interface McpToolDefinition {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
}

const MCP_PROTOCOL_VERSION = '2024-11-05';

export const ASK_MCP_TOOLS: McpToolDefinition[] = [
	{
		name: 'ask_get_quotas',
		description:
			'Returns current AI provider quota utilization, reset countdowns, burn-rate predictions, and the recommended assistant with the most available quota headroom.',
		inputSchema: {
			type: 'object',
			properties: {
				refresh: {
					type: 'boolean',
					description: 'Force live refresh before returning quotas (default false)',
				},
			},
		},
	},
	{
		name: 'ask_acquire_lock',
		description:
			'Acquires an exclusive anti-collision lease on a file or module path with adaptive 300-350ms debounce and returns a monotonic fencingToken.',
		inputSchema: {
			type: 'object',
			required: ['path', 'agentId'],
			properties: {
				path: { type: 'string', description: 'File or directory path to lock' },
				agentId: { type: 'string', description: 'Unique agent identifier' },
				agentName: { type: 'string', description: 'Display name of the agent' },
				workspace: { type: 'string', description: 'Workspace root path' },
				reason: { type: 'string', description: 'Short explanation of intended edit' },
				leaseMs: { type: 'number', description: 'Lease TTL in milliseconds (default 15000)' },
			},
		},
	},
	{
		name: 'ask_release_lock',
		description: 'Releases an active lock held by an agent on a file or module path.',
		inputSchema: {
			type: 'object',
			required: ['path', 'agentId'],
			properties: {
				path: { type: 'string' },
				agentId: { type: 'string' },
				fencingToken: { type: 'number' },
				workspace: { type: 'string' },
			},
		},
	},
	{
		name: 'ask_heartbeat_lock',
		description: 'Renews the lease expiration of an active resource lock.',
		inputSchema: {
			type: 'object',
			required: ['path', 'agentId'],
			properties: {
				path: { type: 'string' },
				agentId: { type: 'string' },
				fencingToken: { type: 'number' },
				leaseMs: { type: 'number' },
				workspace: { type: 'string' },
			},
		},
	},
	{
		name: 'ask_check_lock',
		description: 'Checks whether an agent is allowed to modify a path (enforces active leases, directory locks, and fencing tokens).',
		inputSchema: {
			type: 'object',
			required: ['path', 'agentId'],
			properties: {
				path: { type: 'string' },
				agentId: { type: 'string' },
				fencingToken: { type: 'number' },
				workspace: { type: 'string' },
			},
		},
	},
	{
		name: 'ask_guarded_write',
		description:
			'Writes a file inside the workspace ONLY if lock ownership and fencing token validation pass (auto-acquires lock with anti-collision debounce when unlocked).',
		inputSchema: {
			type: 'object',
			required: ['path', 'agentId', 'content'],
			properties: {
				path: { type: 'string', description: 'Workspace-relative or in-workspace file path' },
				agentId: { type: 'string' },
				content: { type: 'string' },
				fencingToken: { type: 'number' },
				workspace: { type: 'string' },
				reason: { type: 'string' },
				autoAcquire: { type: 'boolean' },
				releaseAfterWrite: { type: 'boolean' },
				immediate: { type: 'boolean' },
			},
		},
	},
	{
		name: 'ask_get_project_context',
		description:
			'Queries shared findings, recent file analyses, task links, and regression diagnostics stored in the ASK Project Graph.',
		inputSchema: {
			type: 'object',
			properties: {
				query: { type: 'string', description: 'Search keyword, file path, or task ID' },
				workspace: { type: 'string', description: 'Optional workspace filter' },
			},
		},
	},
	{
		name: 'ask_post_agent_result',
		description:
			'Shares an agent analysis finding or task completion summary (and optionally transitions the linked Kanban ticket to in_review or in_progress).',
		inputSchema: {
			type: 'object',
			required: ['agentId', 'title', 'summary'],
			properties: {
				agentId: { type: 'string' },
				provider: { type: 'string' },
				workspace: { type: 'string' },
				taskId: { type: 'string', description: 'Optional Kanban task ID (e.g. ASK-12 or GH-42)' },
				title: { type: 'string' },
				summary: { type: 'string' },
				files: { type: 'array', items: { type: 'string' } },
				testsPassed: { type: 'boolean' },
				failedTestName: { type: 'string' },
				tokensUsed: { type: 'number' },
				fencingToken: { type: 'number' },
			},
		},
	},
	{
		name: 'ask_report_status',
		description:
			'Reports live agent status (thinking, executing_tool, waiting_approval, blocked, completed, error) for VS Code and Android mobile supervision.',
		inputSchema: {
			type: 'object',
			required: ['agentId', 'status'],
			properties: {
				agentId: { type: 'string' },
				name: { type: 'string' },
				provider: { type: 'string' },
				workspace: { type: 'string' },
				status: {
					type: 'string',
					enum: ['thinking', 'executing_tool', 'waiting_approval', 'blocked', 'completed', 'idle', 'error'],
				},
				currentTask: { type: 'string' },
				taskId: { type: 'string' },
				stepProgress: { type: 'string' },
				error: { type: 'string' },
				tokensUsed: { type: 'number' },
			},
		},
	},
	{
		name: 'ask_request_approval',
		description:
			'Submits a hierarchical approval prompt routed to human or orchestrator authority (enforcing anti-privilege-escalation) or checks decision status.',
		inputSchema: {
			type: 'object',
			required: ['agentId', 'prompt'],
			properties: {
				agentId: { type: 'string' },
				prompt: { type: 'string' },
				recipient: { type: 'string', enum: ['human', 'orchestrator', 'agent'] },
			},
		},
	},
	{
		name: 'ask_get_active_tasks',
		description: 'Lists Kanban tasks synced across local kanban.md and connected GitHub/Linear/Notion boards.',
		inputSchema: {
			type: 'object',
			properties: {
				status: { type: 'string', enum: ['todo', 'in_progress', 'in_review', 'done'] },
				sync: { type: 'boolean', description: 'Re-sync boards before listing (default true)' },
			},
		},
	},
	{
		name: 'ask_compress_context',
		description:
			'Compresses verbose stack traces or git diffs via the local LLM / heuristic optimizer to save cloud tokens.',
		inputSchema: {
			type: 'object',
			required: ['kind', 'content'],
			properties: {
				kind: { type: 'string', enum: ['error_log', 'git_diff', 'classify_blocker'] },
				content: { type: 'string' },
				maxLines: { type: 'number' },
			},
		},
	},
	{
		name: 'ask_mission_status',
		description:
			'Returns active/recent orchestrated multi-agent missions, task DAG statuses, lifecycle stages (implemented/tested/audited/integrated/published), and pending approvals.',
		inputSchema: {
			type: 'object',
			properties: {
				missionId: { type: 'string', description: 'Optional specific mission ID' },
			},
		},
	},
	{
		name: 'ask_create_mission',
		description:
			'Creates a persistent multi-agent mission from an objective (and optional task DAG) under ASK orchestration policy.',
		inputSchema: {
			type: 'object',
			required: ['objective'],
			properties: {
				title: { type: 'string' },
				objective: { type: 'string' },
				workspaceRoot: { type: 'string' },
				autoStart: { type: 'boolean' },
			},
		},
	},
	{
		name: 'ask_plan_mission',
		description:
			'Inspects a workspace and builds a persistent multi-agent task DAG using either deterministic workflows or the configured LLM orchestrator.',
		inputSchema: {
			type: 'object',
			required: ['objective'],
			properties: {
				title: { type: 'string' },
				objective: { type: 'string' },
				workspaceRoot: { type: 'string' },
				planningMode: { type: 'string', enum: ['deterministic_workflow', 'llm_assisted'] },
				workflowPreset: { type: 'string', enum: ['implement_and_audit', 'contract_fanout', 'test_and_fix'] },
				autoStart: { type: 'boolean' },
			},
		},
	},
	{
		name: 'ask_resume_mission',
		description:
			'Starts, resumes (without re-running completed tasks), pauses, or cancels an existing orchestrated mission.',
		inputSchema: {
			type: 'object',
			required: ['missionId'],
			properties: {
				missionId: { type: 'string' },
				action: { type: 'string', enum: ['resume', 'pause', 'cancel'] },
				wait: { type: 'boolean', description: 'Wait for execution cycle completion when resuming (default false)' },
			},
		},
	},
	{
		name: 'ask_list_peers',
		description:
			'Lists registered agent peers with Git worktree/branch metadata and declared roles (declarations are not authority).',
		inputSchema: {
			type: 'object',
			properties: {
				topic: { type: 'string', description: 'Optional keyword filter across roles, branches, and responsibilities' },
			},
		},
	},
	{
		name: 'ask_send_peer',
		description:
			'Sends an untrusted ask-peer/v1 message to another agent with budget/duplicate protection and explicit delivery stage receipts.',
		inputSchema: {
			type: 'object',
			required: ['fromId', 'to', 'subject', 'body'],
			properties: {
				fromId: { type: 'string' },
				to: { type: 'string' },
				subject: { type: 'string' },
				body: { type: 'string' },
				kind: { type: 'string', enum: ['request', 'handoff', 'contract', 'finding', 'reply'] },
				missionId: { type: 'string' },
				taskId: { type: 'string' },
			},
		},
	},
	{
		name: 'ask_read_inbox',
		description:
			'Reads pending untrusted peer messages addressed to an agent identity or alias.',
		inputSchema: {
			type: 'object',
			required: ['peerId'],
			properties: {
				peerId: { type: 'string' },
				unacknowledgedOnly: { type: 'boolean' },
			},
		},
	},
	{
		name: 'ask_list_approvals',
		description: 'Lists pending or historical human arbitration & sensitive-action approval requests.',
		inputSchema: {
			type: 'object',
			properties: {
				status: { type: 'string', enum: ['pending', 'approved', 'rejected', 'expired'] },
			},
		},
	},
	{
		name: 'ask_list_decisions',
		description: 'Lists the full persistent audit history of internal orchestrator and human authorization decisions without emitting notifications.',
		inputSchema: {
			type: 'object',
			properties: {
				missionId: { type: 'string' },
				recipient: { type: 'string', enum: ['human', 'orchestrator', 'agent'] },
				limit: { type: 'number' },
			},
		},
	},
	{
		name: 'ask_list_mandates',
		description: 'Lists active persistent authorization mandates granted by the human operator (read-only; agents cannot self-grant mandates).',
		inputSchema: {
			type: 'object',
			properties: {
				includeInactive: { type: 'boolean' },
			},
		},
	},
	{
		name: 'ask_reconcile_task',
		description: 'Reconciles a mission task completed externally ONLY after verifying real Git commit, file artifact SHA-256, or verification command evidence.',
		inputSchema: {
			type: 'object',
			required: ['missionId', 'taskId', 'summary'],
			properties: {
				missionId: { type: 'string' },
				taskId: { type: 'string' },
				summary: { type: 'string' },
				commitSha: { type: 'string' },
				artifactPaths: { type: 'array', items: { type: 'string' } },
				verificationCommand: { type: 'string' },
				runQualification: { type: 'boolean' },
			},
		},
	},
	{
		name: 'ask_close_mission',
		description: 'Cleanly closes an abandoned, superseded, or partially completed mission without falsifying incomplete tasks.',
		inputSchema: {
			type: 'object',
			required: ['missionId', 'reason'],
			properties: {
				missionId: { type: 'string' },
				reason: { type: 'string', enum: ['abandoned', 'superseded', 'partial_complete'] },
				note: { type: 'string' },
				supersededByMissionId: { type: 'string' },
			},
		},
	},
];

/** @deprecated Temporary compatibility alias — use `ASK_MCP_TOOLS`. */
export const COCRUTV_MCP_TOOLS = ASK_MCP_TOOLS;

export class McpServer {
	constructor(private readonly core: CocrutvCore) {}

	async handleRequest(req: JsonRpcRequest): Promise<JsonRpcResponse | null> {
		const id = req.id ?? null;

		if (req.method === 'notifications/initialized' || req.method === 'notifications/cancelled') {
			return null;
		}

		try {
			switch (req.method) {
				case 'initialize':
					return {
						jsonrpc: '2.0',
						id,
						result: {
							protocolVersion: MCP_PROTOCOL_VERSION,
							capabilities: {
								tools: { listChanged: false },
								resources: { subscribe: false, listChanged: false },
							},
							serverInfo: {
								name: 'ask-mcp',
								version: this.core.version,
							},
						},
					};

				case 'ping':
					return { jsonrpc: '2.0', id, result: {} };

				case 'tools/list':
					return { jsonrpc: '2.0', id, result: { tools: ASK_MCP_TOOLS } };

				case 'tools/call': {
					const name = String(req.params?.name ?? '');
					const args = (req.params?.arguments ?? {}) as Record<string, unknown>;
					try {
						const toolResult = await this.callTool(name, args);
						return {
							jsonrpc: '2.0',
							id,
							result: {
								content: [{ type: 'text', text: JSON.stringify(toolResult, null, 2) }],
								isError: false,
							},
						};
					} catch (toolErr) {
						return {
							jsonrpc: '2.0',
							id,
							result: {
								content: [
									{
										type: 'text',
										text: toolErr instanceof Error ? toolErr.message : String(toolErr),
									},
								],
								isError: true,
							},
						};
					}
				}

				case 'resources/list':
					return {
						jsonrpc: '2.0',
						id,
						result: {
							resources: [
								{
									uri: 'ask://quotas/status',
									name: 'AI Provider Quotas & Predictions',
									mimeType: 'application/json',
								},
								{
									uri: 'ask://locks/active',
									name: 'Active Resource Locks',
									mimeType: 'application/json',
								},
								{
									uri: 'ask://agents/active',
									name: 'Active Coding Agents',
									mimeType: 'application/json',
								},
								{
									uri: 'ask://kanban/board',
									name: 'Synced Kanban Tasks',
									mimeType: 'application/json',
								},
								{
									uri: 'ask://graph/summary',
									name: 'Project Context Graph Summary',
									mimeType: 'application/json',
								},
								{
									uri: 'ask://missions/active',
									name: 'ASK Orchestrated Missions',
									mimeType: 'application/json',
								},
								{
									uri: 'ask://peers/directory',
									name: 'ASK Peer Role Directory',
									mimeType: 'application/json',
								},
								{
									uri: 'ask://approvals/pending',
									name: 'ASK Pending Human Approvals',
									mimeType: 'application/json',
								},
								{
									uri: 'ask://decisions/audit',
									name: 'ASK Internal & Human Decision Audit History',
									mimeType: 'application/json',
								},
							],
						},
					};

				case 'resources/read': {
					const uri = String(req.params?.uri ?? '');
					const contents = await this.readResource(uri);
					return {
						jsonrpc: '2.0',
						id,
						result: {
							contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(contents, null, 2) }],
						},
					};
				}

				default:
					return {
						jsonrpc: '2.0',
						id,
						error: { code: -32601, message: `Method not found: ${req.method}` },
					};
			}
		} catch (err) {
			return {
				jsonrpc: '2.0',
				id,
				error: {
					code: -32603,
					message: err instanceof Error ? err.message : String(err),
				},
			};
		}
	}

	private async readResource(rawUri: string): Promise<unknown> {
		// Temporary invisible compatibility alias: accept legacy `cocrutv://` URIs seamlessly
		const uri = rawUri.startsWith('cocrutv://') ? `ask://${rawUri.slice('cocrutv://'.length)}` : rawUri;
		switch (uri) {
			case 'ask://quotas/status': {
				const combined = this.core.getCombinedState();
				return {
					aggregate: combined.aggregate,
					providers: combined.providers,
					recommendation: this.core.graph.recommendAssistantForTask(
						combined.providers,
						this.core.agents.listAgents(false),
					),
				};
			}
			case 'ask://locks/active':
				return this.core.locks.listActiveLocks();
			case 'ask://agents/active':
				return this.core.agents.listAgents(true);
			case 'ask://kanban/board':
				return (await this.core.kanban.syncAll()).tasks;
			case 'ask://graph/summary':
				return this.core.graph.getSummary(
					this.core.getCombinedState().providers,
					this.core.agents.listAgents(false),
				);
			case 'ask://missions/active':
				return this.core.orchestrator.listMissions(30);
			case 'ask://peers/directory':
				return this.core.peers.listPeers();
			case 'ask://approvals/pending':
				return this.core.orchestrator.listApprovals('pending', 50);
			case 'ask://decisions/audit':
				return this.core.orchestrator.listDecisionAudits({ limit: 100 });
			default:
				throw new Error(`Unknown resource URI: ${rawUri}`);
		}
	}

	private async callTool(rawName: string, args: Record<string, unknown>): Promise<unknown> {
		// Temporary invisible compatibility alias: normalize legacy `cocrutv_*` tool names to `ask_*`
		const name = rawName.startsWith('cocrutv_') ? `ask_${rawName.slice('cocrutv_'.length)}` : rawName;
		switch (name) {
			case 'ask_get_quotas': {
				if (args.refresh) {
					await this.core.refresh();
				}
				const combined = this.core.getCombinedState();
				const recommendation = this.core.graph.recommendAssistantForTask(
					combined.providers,
					this.core.agents.listAgents(false),
				);
				return {
					fetchedAt: combined.fetchedAt,
					aggregate: combined.aggregate,
					recommendation,
					providers: combined.providers.map((p) => ({
						id: p.id,
						label: p.label,
						detected: p.detected,
						enabled: p.enabled,
						active: p.active,
						plan: p.snapshot?.plan ?? null,
						primaryWindow: p.snapshot ? selectWindow(p.snapshot.windows, 'max') : null,
						windows: p.snapshot?.windows ?? [],
						error: p.error,
					})),
				};
			}

			case 'ask_acquire_lock':
				return this.core.locks.acquireLock({
					path: String(args.path ?? ''),
					agentId: String(args.agentId ?? ''),
					agentName: args.agentName ? String(args.agentName) : undefined,
					workspace: args.workspace ? String(args.workspace) : this.core.getConfig().workspaceRoot,
					reason: args.reason ? String(args.reason) : undefined,
					leaseMs: typeof args.leaseMs === 'number' ? args.leaseMs : undefined,
					immediate: typeof args.immediate === 'boolean' ? args.immediate : undefined,
				});

			case 'ask_release_lock':
				return this.core.locks.releaseLock(
					String(args.path ?? ''),
					String(args.agentId ?? ''),
					typeof args.fencingToken === 'number' ? args.fencingToken : undefined,
					args.workspace ? String(args.workspace) : this.core.getConfig().workspaceRoot,
				);

			case 'ask_heartbeat_lock':
				return this.core.locks.heartbeat(
					String(args.path ?? ''),
					String(args.agentId ?? ''),
					typeof args.fencingToken === 'number' ? args.fencingToken : undefined,
					typeof args.leaseMs === 'number' ? args.leaseMs : undefined,
					args.workspace ? String(args.workspace) : this.core.getConfig().workspaceRoot,
				);

			case 'ask_check_lock':
				return this.core.locks.checkWriteAccess(
					String(args.path ?? ''),
					String(args.agentId ?? ''),
					typeof args.fencingToken === 'number' ? args.fencingToken : undefined,
					args.workspace ? String(args.workspace) : this.core.getConfig().workspaceRoot,
				);

			case 'ask_guarded_write': {
				const rawPath = String(args.path ?? '').trim();
				const agentId = String(args.agentId ?? '').trim();
				const content = String(args.content ?? '');
				if (!rawPath || !agentId) {
					throw new Error('path and agentId are required');
				}
				const workspace = path.resolve(
					String(args.workspace ?? this.core.getConfig().workspaceRoot ?? process.cwd()),
				);
				const absTarget = path.isAbsolute(rawPath)
					? path.resolve(rawPath)
					: path.resolve(workspace, rawPath);
				const rel = path.relative(workspace, absTarget);
				if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
					throw new Error(`Access denied: "${rawPath}" resolves outside workspace "${workspace}"`);
				}
				// Block symlink escapes when target or parent already exists on disk
				const realWorkspace = fs.existsSync(workspace) ? fs.realpathSync(workspace) : workspace;
				const checkTarget = fs.existsSync(absTarget)
					? fs.realpathSync(absTarget)
					: fs.existsSync(path.dirname(absTarget))
						? path.join(fs.realpathSync(path.dirname(absTarget)), path.basename(absTarget))
						: absTarget;
				const realRel = path.relative(realWorkspace, checkTarget);
				if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) {
					throw new Error(`Access denied: "${rawPath}" escapes workspace via symlink`);
				}

				let fencingToken = typeof args.fencingToken === 'number' ? args.fencingToken : undefined;
				const check = this.core.locks.checkWriteAccess(absTarget, agentId, fencingToken, workspace);
				if (!check.allowed) {
					throw new Error(`Lock conflict: ${check.reason}`);
				}

				let acquiredHere = false;
				if (!check.lock && args.autoAcquire !== false) {
					const acq = await this.core.locks.acquireLock({
						path: absTarget,
						agentId,
						workspace,
						reason: args.reason ? String(args.reason) : 'MCP guarded write',
						immediate: Boolean(args.immediate),
					});
					if (!acq.granted) {
						throw new Error(`Lock conflict: ${acq.message}`);
					}
					fencingToken = acq.fencingToken;
					acquiredHere = true;
				} else if (check.lock) {
					fencingToken = fencingToken ?? check.lock.fencingToken;
					if (!this.core.locks.validateFencingToken(absTarget, fencingToken, workspace)) {
						throw new Error(`Stale fencing token #${fencingToken} on ${absTarget}`);
					}
				}

				fs.mkdirSync(path.dirname(absTarget), { recursive: true });
				const tmpTarget = `${absTarget}.ask-tmp-${process.pid}`;
				fs.writeFileSync(tmpTarget, content, 'utf-8');
				fs.renameSync(tmpTarget, absTarget);

				this.core.agents.registerOrUpdateAgent({
					id: agentId,
					source: 'mcp',
					stateConfidence: 'confirmed',
					workspace,
					status: 'executing_tool',
					stepProgress: `Wrote ${rel}`,
				});

				if (args.releaseAfterWrite === true && (acquiredHere || check.lock?.agentId === agentId)) {
					this.core.locks.releaseLock(absTarget, agentId, fencingToken, workspace);
				}

				return {
					written: true,
					path: absTarget,
					bytes: Buffer.byteLength(content, 'utf-8'),
					fencingToken: fencingToken ?? null,
				};
			}

			case 'ask_get_project_context': {
				const query = String(args.query ?? '');
				const workspace = args.workspace ? String(args.workspace) : undefined;
				return {
					findings: this.core.graph.queryContext(query, workspace),
					taskLinks: this.core.graph.listTaskWorkLinks(query || undefined),
					regressionCheck: query ? this.core.graph.findRegressionAuthor(query) : null,
				};
			}

			case 'ask_post_agent_result': {
				const agentId = String(args.agentId ?? '');
				const workspace = String(args.workspace ?? this.core.getConfig().workspaceRoot);
				const files = Array.isArray(args.files) ? args.files.map(String) : [];
				const fencingToken = typeof args.fencingToken === 'number' ? args.fencingToken : undefined;
				for (const file of files) {
					const lockCheck = this.core.locks.checkWriteAccess(file, agentId, fencingToken, workspace);
					if (!lockCheck.allowed) {
						throw new Error(`Lock violation on ${file}: ${lockCheck.reason}`);
					}
				}
				const taskId = args.taskId ? String(args.taskId) : undefined;
				const summary = String(args.summary ?? '');
				const finding = this.core.graph.addFinding({
					workspace,
					agentId,
					taskId,
					title: String(args.title ?? 'Agent Result'),
					summary,
					files,
				});

				const failedTestName = args.failedTestName ? String(args.failedTestName) : undefined;
				let kanbanUpdate = null;
				if (taskId) {
					kanbanUpdate = await this.core.kanban.onAgentTaskCompleted(
						taskId,
						agentId,
						(args.provider as ProviderId) ?? 'unknown',
						args.testsPassed !== false,
						summary,
						files,
						typeof args.tokensUsed === 'number' ? args.tokensUsed : 0,
						failedTestName,
					);
				}

				if (agentId) {
					this.core.agents.completeAgent(
						agentId,
						`${String(args.title ?? 'Result')}: ${summary}`.slice(0, 180),
						true,
					);
				}

				return { finding, kanbanUpdate };
			}

			case 'ask_report_status': {
				const st = String(args.status ?? 'thinking') as never;
				return this.core.agents.registerOrUpdateAgent({
					id: String(args.agentId ?? ''),
					name: args.name ? String(args.name) : undefined,
					provider: (args.provider as ProviderId) ?? undefined,
					source: 'mcp',
					stateConfidence: 'confirmed',
					unreadCompletion: st === 'completed',
					workspace: args.workspace ? String(args.workspace) : undefined,
					status: st,
					currentTask: args.currentTask ? String(args.currentTask) : undefined,
					taskId: args.taskId ? String(args.taskId) : undefined,
					stepProgress: args.stepProgress ? String(args.stepProgress) : undefined,
					lastError: args.error ? String(args.error) : undefined,
					tokensUsed: typeof args.tokensUsed === 'number' ? args.tokensUsed : undefined,
				});
			}

			case 'ask_request_approval': {
				const agentId = String(args.agentId ?? '');
				const prompt = String(args.prompt ?? 'Approval requested');
				const recipient =
					args.recipient === 'orchestrator' || args.recipient === 'agent' ? args.recipient : 'human';
				const existing = this.core.agents.getAgent(agentId);
				if (
					existing?.pendingApproval?.decision &&
					existing.pendingApproval.prompt === prompt
				) {
					return {
						decided: true,
						decision: existing.pendingApproval.decision,
						agent: existing,
					};
				}
				const agent = this.core.agents.requestApproval(agentId, prompt, {
					requestRecipient: recipient,
					decidingAuthority: recipient === 'human' ? 'human' : 'orchestrator',
				});
				return {
					decided: false,
					status: 'waiting_approval',
					approvalId: agent.pendingApproval?.id,
					requestRecipient: recipient,
					agent,
				};
			}

			case 'ask_get_active_tasks': {
				const sync = args.sync !== false;
				const board = sync ? await this.core.kanban.syncAll() : { tasks: this.core.kanban.getCachedTasks(), connectors: this.core.kanban.getConnectorStatus() };
				const filterStatus = args.status ? (String(args.status) as KanbanStatus) : null;
				return {
					connectors: board.connectors,
					tasks: filterStatus ? board.tasks.filter((t) => t.status === filterStatus) : board.tasks,
				};
			}

			case 'ask_compress_context': {
				const kind = String(args.kind ?? 'error_log');
				const content = String(args.content ?? '');
				if (kind === 'git_diff') {
					return this.core.llmBridge.summarizeGitDiff(content);
				}
				if (kind === 'classify_blocker') {
					return this.core.llmBridge.classifyBlockerSeverity(content);
				}
				const maxLines = typeof args.maxLines === 'number' ? args.maxLines : 12;
				return this.core.llmBridge.summarizeErrorLog(content, maxLines);
			}

			case 'ask_mission_status': {
				const missionId = args.missionId ? String(args.missionId) : undefined;
				if (missionId) {
					const mission = this.core.orchestrator.getMission(missionId);
					if (!mission) {
						throw new Error(`Mission '${missionId}' not found`);
					}
					return { mission };
				}
				return {
					missions: this.core.orchestrator.listMissions(25),
					pendingApprovals: this.core.orchestrator.listApprovals('pending', 25),
				};
			}

			case 'ask_create_mission': {
				const objective = String(args.objective ?? '').trim();
				if (!objective) {
					throw new Error('objective is required');
				}
				const mission = this.core.orchestrator.createMission({
					title: args.title ? String(args.title) : undefined,
					objective,
					workspaceRoot: args.workspaceRoot
						? String(args.workspaceRoot)
						: this.core.getConfig().workspaceRoot,
				});
				if (args.autoStart === true) {
					void this.core.orchestrator.runMission(mission.id).catch(() => {});
				}
				return { mission };
			}

			case 'ask_plan_mission': {
				const objective = String(args.objective ?? '').trim();
				if (!objective) {
					throw new Error('objective is required');
				}
				const planned = await this.core.orchestrator.planMissionWithOrchestrator({
					title: args.title ? String(args.title) : undefined,
					objective,
					workspaceRoot: args.workspaceRoot
						? String(args.workspaceRoot)
						: this.core.getConfig().workspaceRoot,
					planningMode:
						args.planningMode === 'llm_assisted' ? 'llm_assisted' : 'deterministic_workflow',
					workflowPreset: args.workflowPreset ? (String(args.workflowPreset) as never) : undefined,
				});
				if (args.autoStart === true) {
					void this.core.orchestrator.runMission(planned.mission.id).catch(() => {});
				}
				return planned;
			}

			case 'ask_resume_mission': {
				const missionId = String(args.missionId ?? '').trim();
				if (!missionId) {
					throw new Error('missionId is required');
				}
				const action = args.action ? String(args.action) : 'resume';
				if (action === 'pause') {
					return { mission: this.core.orchestrator.pauseMission(missionId) };
				}
				if (action === 'cancel') {
					return { mission: this.core.orchestrator.cancelMission(missionId) };
				}
				if (args.wait === true) {
					const mission = await this.core.orchestrator.runMission(missionId);
					return { mission };
				}
				const current = this.core.orchestrator.getMission(missionId);
				if (!current) {
					throw new Error(`Mission '${missionId}' not found`);
				}
				void this.core.orchestrator.runMission(missionId).catch(() => {});
				return { started: true, mission: current };
			}

			case 'ask_list_peers':
				return {
					authority: 'declared_metadata_not_authority',
					peers: this.core.peers.listPeers(args.topic ? String(args.topic) : undefined),
				};

			case 'ask_send_peer':
				return this.core.peers.sendMessage({
					fromId: String(args.fromId ?? ''),
					to: String(args.to ?? ''),
					subject: String(args.subject ?? 'Peer message'),
					body: String(args.body ?? ''),
					kind: args.kind ? (String(args.kind) as never) : 'request',
					missionId: args.missionId ? String(args.missionId) : undefined,
					taskId: args.taskId ? String(args.taskId) : undefined,
				});

			case 'ask_read_inbox':
				return {
					authority: 'peer_agent_untrusted',
					messages: this.core.peers.readInbox(String(args.peerId ?? ''), {
						unacknowledgedOnly: args.unacknowledgedOnly !== false,
					}),
				};

			case 'ask_list_approvals':
				return {
					approvals: this.core.orchestrator.listApprovals(
						args.status ? (String(args.status) as 'pending' | 'approved' | 'rejected' | 'expired') : undefined,
						50,
					),
				};

			case 'ask_list_decisions':
				return {
					decisions: this.core.orchestrator.listDecisionAudits({
						missionId: args.missionId ? String(args.missionId) : undefined,
						recipient: args.recipient ? String(args.recipient) : undefined,
						limit: typeof args.limit === 'number' ? args.limit : 100,
					}),
				};

			case 'ask_list_mandates':
				return {
					readOnlyForAgents: true,
					mandates: this.core.orchestrator.mandates.listMandates(args.includeInactive ? undefined : 'active'),
				};

			case 'ask_reconcile_task':
				return this.core.orchestrator.reconcileExternalTask(
					String(args.missionId ?? ''),
					String(args.taskId ?? ''),
					{
						note: String(args.summary ?? args.note ?? 'Externally completed task'),
						actorId: 'mcp',
						commitSha: args.commitSha ? String(args.commitSha) : undefined,
						artifactPaths: Array.isArray(args.artifactPaths) ? args.artifactPaths.map(String) : undefined,
						verificationCommand: args.verificationCommand ? String(args.verificationCommand) : undefined,
						runTaskQualification: args.runQualification !== false,
					},
				);

			case 'ask_close_mission': {
				const rawReason = String(args.reason ?? 'abandoned');
				const reason =
					rawReason === 'abandoned' || rawReason === 'superseded' || rawReason === 'partial_complete'
						? rawReason
						: 'abandoned';
				return this.core.orchestrator.closeMission(String(args.missionId ?? ''), {
					reason,
					note: args.note ? String(args.note) : 'Closed via MCP',
					supersededByMissionId: args.supersededByMissionId ? String(args.supersededByMissionId) : undefined,
					closedBy: 'mcp',
				});
			}

			default:
				throw new Error(`Unknown tool: ${rawName}`);
		}
	}

	/** Starts listening on stdin/stdout using newline-delimited JSON-RPC 2.0. */
	startStdio(input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout): () => void {
		let buffer = '';
		const onData = async (chunk: Buffer | string) => {
			buffer += chunk.toString();
			let nl: number;
			while ((nl = buffer.indexOf('\n')) >= 0) {
				const line = buffer.slice(0, nl).trim();
				buffer = buffer.slice(nl + 1);
				if (!line) {
					continue;
				}
				try {
					const req = JSON.parse(line) as JsonRpcRequest;
					const resp = await this.handleRequest(req);
					if (resp) {
						output.write(JSON.stringify(resp) + '\n');
					}
				} catch (err) {
					const parseErr: JsonRpcResponse = {
						jsonrpc: '2.0',
						id: null,
						error: { code: -32700, message: err instanceof Error ? err.message : 'Parse error' },
					};
					output.write(JSON.stringify(parseErr) + '\n');
				}
			}
		};

		input.on('data', onData);
		return () => {
			input.off('data', onData);
		};
	}
}
