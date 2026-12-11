#!/usr/bin/env node
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as readline from 'readline';
import {
	coreConfigPath,
	isLoopbackHostAddress,
	loadCoreConfig,
	migrateLegacyHomeDir,
	saveCoreConfig,
} from './core/config';
import { CocrutvCore, CocrutvDaemonServer } from './core/daemon';
import {
	applyIntegration,
	extractTargetPathsFromHookInput,
	getDaemonProcessStatus,
	getDefaultBackupRoot,
	listIntegrationBackups,
	planIntegration,
	rollbackIntegration,
	runDoctor,
	startBackgroundDaemon,
	stopBackgroundDaemon,
	type IntegrationScope,
	type IntegrationTarget,
} from './core/integrationManager';
import {
	buildExampleDevAutonomyMandates,
	type MandateActionKind,
	type MandateEnvironment,
} from './core/mandateManager';
import type { ApiTokenScope } from './core/stateStore';
import {
	checkInstallationCompatibility,
	checkLatestGitHubRelease,
	installOrUpdateAsk,
	loadKitCatalog,
	syncKitProfile,
	uninstallAsk,
} from './core/kitManager';
import {
	globalPolicyConfigPath,
	loadEffectivePolicy,
	projectPolicyConfigPath,
	savePolicyConfig,
	validatePolicyConfig,
	type ModelAssignment,
	type NotificationProfile,
	type RequestRecipient,
} from './core/policyConfig';
import type { KanbanStatus } from './kanban/types';
import { selectWindow } from './providers/types';

const BOOLEAN_FLAGS = new Set([
	'json',
	'help',
	'version',
	'refresh',
	'no-scan',
	'force',
	'immediate',
	'release',
	'apply',
	'dry-run',
	'yes',
	'backups',
	'background',
	'adopt',
	'clean',
	'purge-data',
	'auto-resume',
	'start',
	'wait',
	'check',
	'persist',
	'clear',
	'no-print',
]);

function parseFlags(args: string[]): { positional: string[]; flags: Record<string, string | boolean> } {
	const positional: string[] = [];
	const flags: Record<string, string | boolean> = {};
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === '-v' || a === '-V') {
			flags.version = true;
			continue;
		}
		if (a === '-h') {
			flags.help = true;
			continue;
		}
		if (a.startsWith('--')) {
			const eq = a.indexOf('=');
			if (eq >= 0) {
				flags[a.slice(2, eq)] = a.slice(eq + 1);
			} else {
				const key = a.slice(2);
				const next = args[i + 1];
				if (!BOOLEAN_FLAGS.has(key) && next && !next.startsWith('--')) {
					flags[key] = next;
					i++;
				} else {
					flags[key] = true;
				}
			}
		} else {
			positional.push(a);
		}
	}
	return { positional, flags };
}

function readStdinIfPiped(timeoutMs = 80): Promise<string> {
	if (process.stdin.isTTY) {
		return Promise.resolve('');
	}
	return new Promise((resolve) => {
		let data = '';
		let settled = false;
		const finish = () => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(initialTimer);
			process.stdin.off('data', onData);
			process.stdin.off('end', onEnd);
			process.stdin.off('error', onEnd);
			try {
				process.stdin.pause();
			} catch {
				/* ignore */
			}
			resolve(data.trim());
		};
		const onData = (chunk: Buffer | string) => {
			clearTimeout(initialTimer);
			data += chunk.toString();
		};
		const onEnd = () => finish();
		const initialTimer = setTimeout(finish, timeoutMs);
		process.stdin.on('data', onData);
		process.stdin.once('end', onEnd);
		process.stdin.once('error', onEnd);
		process.stdin.resume();
	});
}

const WRITE_TOOL_NAMES = new Set([
	'write',
	'edit',
	'multiedit',
	'notebookedit',
	'apply_patch',
	'patch',
	'replace',
	'write_file',
	'edit_file',
	'create_file',
]);

async function promptConfirm(question: string): Promise<boolean> {
	if (!process.stdin.isTTY) {
		return false;
	}
	const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
	try {
		const answer = await new Promise<string>((resolve) => {
			rl.question(question, (ans) => resolve(ans.trim().toLowerCase()));
		});
		return answer === 'y' || answer === 'yes';
	} finally {
		rl.close();
	}
}

function printHelp(): void {
	console.log(`ASK — Agent Supervision Kernel (Unified Multi-Agent Orchestration & Supervision CLI)

Usage:
  ask status [--json] [--no-scan]             Show quotas, missions, agents, locks, peers & Kanban
  ask mission list                            List orchestrated missions & lifecycle stages
  ask mission plan --objective <...> [--mode llm_assisted|deterministic_workflow] [--start]
                                              Plan a multi-agent DAG using the configured orchestrator model
  ask mission create <objective...> [--title <t>] [--start] [--spec <file.json>]
                                              Create a persistent multi-agent mission (and optionally run)
  ask mission status <missionId>              Inspect mission DAG, stages, attempts, logs & artifacts
  ask mission start|resume <missionId>        Execute or resume a mission without restarting completed tasks
  ask mission pause|cancel|consolidate <id>   Pause, cancel, or consolidate mission branches
  ask mission reassign <missionId> <taskId> --provider <p> --engine <e> [--model <m>] [--effort <lvl>]
                                              Reassign a task to another provider/engine/model
  ask approval list [--status pending]        List hierarchical authorization & human arbitration gates
  ask approval approve|reject <id> [--note <n>] [--auto-resume]
                                              Decide a pending human approval gate
  ask decisions [list] [--mission <id>] [--recipient human|orchestrator|agent]
                                              Inspect persistent internal & human authorization decision audit log
  ask notifications [profile <autonomous|balanced|debug>] [--scope global|project]
                                              Show or set the hierarchical notification profile
  ask migrate [--dry-run] [--json]            Safely migrate legacy installation data into ~/.ask (idempotent)
  ask peers list [--topic <q>]                List registered agent peers with Git worktree metadata
  ask peers register --identity <id> --alias <name> [--provider <p>] [--engine <e>] [--role <r>]
  ask peers send --from <id> --to <peer> --subject <s> --body <b>
  ask peers inbox <peerId>                    Read untrusted peer inbox messages
  ask policy show|init|validate [--scope global|project]
                                              Inspect, initialize, or validate layered routing/security policy
  ask kit profiles|sync|diff|clean [--profile <name>] [--scope project|global] [--pack <dir>] [--adopt]
                                              Conflict-aware SHA-256 skill/profile sync (AgentKit compatible)
  ask install|update [--pack <dir>]           Install or update stable launchers, migrate config & check compat
  ask uninstall [--purge-data]                Cleanly remove ASK launchers while preserving user data
  ask locks list|check|acquire|release|clear  Manage atomic anti-collision resource locks
  ask hooks config|pre-tool|post-tool|stop|notification
  ask agents list|scan|approve|reject|stop    Inspect & control agent sessions
  ask kanban list|sync|add|move|assign        Sync & manage Kanban boards
  ask compress <file> [--kind error_log|git_diff]
  ask integrate [--scope workspace|global] [--dry-run | --apply --yes | --rollback [id]]
  ask doctor [--json]                         Run full workstation, provider & installation diagnostics
  ask daemon [start [--background] | stop | status | rotate-token [--clear]] [--port 4848] [--bind-hosts 127.0.0.1,10.8.0.1]
  ask mcp                                     Start ASK MCP Server over stdio
  ask watch                                   Live terminal status monitor

Options:
  --workspace <path>                          Override workspace root
  --db <path>                                 Override StateStore SQLite database path
  --json                                      Output machine-readable JSON
`);
}

function renderStatusText(core: CocrutvCore): void {
	const full = core.getFullStatus();
	console.log(`=== ASK Control Center (v${full.version}) ===`);
	console.log(`Workspace: ${full.workspaceRoot}`);
	if (full.aggregate.percent !== null) {
		console.log(
			`Combined (${full.aggregate.mode}): ${full.aggregate.percent.toFixed(1)}% across ${full.aggregate.contributors.length} provider(s)`,
		);
	} else {
		console.log('Combined: No active provider data');
	}
	console.log('');
	console.log('Providers:');
	for (const p of full.providers) {
		const tag = !p.detected ? 'not detected' : !p.enabled ? 'disabled' : p.error ? `error: ${p.error}` : 'active';
		console.log(`  - ${p.label} [${tag}]`);
		if (p.snapshot) {
			for (const w of p.snapshot.windows) {
				if (w.secondary) {
					continue;
				}
				const rate = w.burnRatePerHour ? ` · ${w.burnRatePerHour}%/h` : '';
				const warn = w.willExhaustBeforeReset ? ' [WILL EXHAUST BEFORE RESET]' : '';
				console.log(`      ${w.label}: ${w.percent.toFixed(1)}%${w.detail ? ` (${w.detail})` : ''}${rate}${warn}`);
			}
		}
	}
	console.log('');
	console.log(`Active Agents (${full.agents.length}):`);
	if (full.agents.length === 0) {
		console.log('  (none)');
	} else {
		for (const a of full.agents.slice(0, 10)) {
			console.log(`  - ${a.name} [${a.id}] status=${a.status} task="${a.currentTask}"`);
		}
	}
	console.log('');
	console.log(`Active Locks (${full.locks.length}):`);
	if (full.locks.length === 0) {
		console.log('  (none)');
	} else {
		for (const l of full.locks) {
			console.log(`  - ${l.path} held by ${l.agentName} (fence #${l.fencingToken})`);
		}
	}
	console.log('');
	console.log(`Kanban Tasks (${full.kanban.tasks.length}):`);
	for (const t of full.kanban.tasks.slice(0, 10)) {
		console.log(`  - [${t.status}] ${t.id}: ${t.title}${t.assignedAgentId ? ` (@${t.assignedAgentId})` : ''}`);
	}
	const rec = full.graph.recommendation;
	if (rec.recommendedProvider) {
		console.log(`\nRecommended Assistant: ${rec.label} — ${rec.reason}`);
	}
	const best = full.providers.find((p) => p.active && p.snapshot && selectWindow(p.snapshot.windows, 'max'));
	if (best) {
		console.log(`Notifications: ${full.notifications.filter((n) => !n.acked).length} unread`);
	}
}

export async function runCli(argv: string[], opts: { stdinText?: string } = {}): Promise<number> {
	const { positional, flags } = parseFlags(argv);
	const asJson = Boolean(flags.json);
	const cmd = positional[0] || (flags.version ? 'version' : 'status');
	if (cmd === 'help' || cmd === '--help' || flags.help) {
		printHelp();
		return 0;
	}
	if (cmd === 'version' || flags.version) {
		const coreVer = new CocrutvCore({ dbPath: ':memory:', getConfig: () => loadCoreConfig() });
		const v = coreVer.version;
		coreVer.dispose();
		if (asJson) {
			console.log(JSON.stringify({ name: 'ask', product: 'ASK — Agent Supervision Kernel', version: v }));
		} else {
			console.log(`ASK v${v}`);
		}
		return 0;
	}

	const workspaceOverride = typeof flags.workspace === 'string' ? flags.workspace : undefined;
	const dbOverride = typeof flags.db === 'string' ? flags.db : undefined;

	const core = new CocrutvCore({
		dbPath: dbOverride,
		getConfig: () => loadCoreConfig(workspaceOverride),
	});

	try {
		if (cmd === 'status') {
			await core.refresh({
				scanAgents: !flags['no-scan'],
				syncKanban: true,
			});
			if (asJson) {
				console.log(JSON.stringify(core.getFullStatus(), null, 2));
			} else {
				renderStatusText(core);
			}
			return 0;
		}

		if (cmd === 'locks') {
			const sub = positional[1] || 'list';
			if (sub === 'list') {
				const locks = core.locks.listActiveLocks();
				if (asJson) {
					console.log(JSON.stringify(locks, null, 2));
				} else if (locks.length === 0) {
					console.log('No active locks.');
				} else {
					for (const l of locks) {
						console.log(`${l.path} | agent=${l.agentId} | fence=#${l.fencingToken} | expires=${new Date(l.expiresAt).toISOString()}`);
					}
				}
				return 0;
			}
			if (sub === 'check') {
				const targetPath = positional[2];
				const agentId = String(flags.agent || 'cli-agent');
				const fence = typeof flags.fence === 'string' ? Number(flags.fence) : undefined;
				if (!targetPath) {
					console.error('Missing <path>');
					return 1;
				}
				const check = core.locks.checkWriteAccess(
					targetPath,
					agentId,
					Number.isFinite(fence) ? fence : undefined,
					core.getConfig().workspaceRoot,
				);
				console.log(asJson ? JSON.stringify(check, null, 2) : check.reason);
				return check.allowed ? 0 : 2;
			}
			if (sub === 'acquire') {
				const targetPath = positional[2];
				const agentId = String(flags.agent || 'cli-agent');
				if (!targetPath) {
					console.error('Missing <path>');
					return 1;
				}
				const res = await core.locks.acquireLock({
					path: targetPath,
					agentId,
					reason: typeof flags.reason === 'string' ? flags.reason : 'CLI lock',
					workspace: core.getConfig().workspaceRoot,
				});
				console.log(asJson ? JSON.stringify(res, null, 2) : res.message);
				return res.granted ? 0 : 2;
			}
			if (sub === 'release') {
				const targetPath = positional[2];
				const agentId = String(flags.agent || 'cli-agent');
				if (!targetPath) {
					console.error('Missing <path>');
					return 1;
				}
				const res = flags.force
					? core.locks.forceReleaseLock(targetPath, core.getConfig().workspaceRoot)
					: core.locks.releaseLock(targetPath, agentId, undefined, core.getConfig().workspaceRoot);
				console.log(asJson ? JSON.stringify(res, null, 2) : res.reason);
				return res.released ? 0 : 1;
			}
			if (sub === 'clear') {
				const count = core.locks.releaseAllLocks();
				console.log(asJson ? JSON.stringify({ released: count }) : `Released ${count} lock(s).`);
				return 0;
			}
		}

		if (cmd === 'hooks') {
			const sub = positional[1] || 'config';
			if (sub === 'config') {
				const snippet = {
					hooks: {
						PreToolUse: [
							{
								matcher: 'Write|Edit|MultiEdit|NotebookEdit',
								hooks: [{ type: 'command', command: 'ask hooks pre-tool' }],
							},
						],
						PostToolUse: [
							{
								matcher: 'Write|Edit|MultiEdit|NotebookEdit',
								hooks: [{ type: 'command', command: 'ask hooks post-tool' }],
							},
						],
						Stop: [
							{
								hooks: [{ type: 'command', command: 'ask hooks stop' }],
							},
						],
						Notification: [
							{
								hooks: [{ type: 'command', command: 'ask hooks notification' }],
							},
						],
					},
				};
				console.log(JSON.stringify(snippet, null, 2));
				return 0;
			}

			const rawStdin = opts.stdinText !== undefined ? opts.stdinText : await readStdinIfPiped();
			let hookJson: Record<string, unknown> = {};
			if (rawStdin) {
				try {
					hookJson = JSON.parse(rawStdin) as Record<string, unknown>;
				} catch {
					/* ignore non-JSON stdin */
				}
			}
			const toolInput = (
				hookJson.tool_input && typeof hookJson.tool_input === 'object'
					? hookJson.tool_input
					: hookJson.input && typeof hookJson.input === 'object'
						? hookJson.input
						: {}
			) as Record<string, unknown>;
			const toolName = String(flags.tool || hookJson.tool_name || '');
			const agentId = String(flags.agent || hookJson.session_id || hookJson.agent_id || 'hook-agent');
			const workspace = String(flags.workspace || hookJson.cwd || core.getConfig().workspaceRoot);
			const explicitFile = typeof flags.file === 'string' && flags.file.trim() ? [flags.file.trim()] : [];
			const targetPaths =
				explicitFile.length > 0
					? explicitFile
					: extractTargetPathsFromHookInput(toolName, toolInput, hookJson);

			if (sub === 'pre-tool') {
				if (targetPaths.length > 0 && (!toolName || WRITE_TOOL_NAMES.has(toolName.toLowerCase()))) {
					for (const targetPath of targetPaths) {
						const check = core.locks.checkWriteAccess(targetPath, agentId, undefined, workspace);
						if (!check.allowed) {
							console.error(`BLOCKED by ASK Lock Engine: ${check.reason}`);
							return 2;
						}
					}
					const acquiredResults = [];
					for (const targetPath of targetPaths) {
						const acq = await core.locks.acquireLock({
							path: targetPath,
							agentId,
							agentName: `Hook (${agentId})`,
							workspace,
							reason: `Hook pre-tool: ${toolName || 'write'}`,
							immediate: Boolean(flags.immediate),
						});
						if (!acq.granted) {
							for (const prev of acquiredResults) {
								if (prev.lock) {
									core.locks.releaseLock(prev.lock.path, agentId, prev.lock.fencingToken, workspace);
								}
							}
							console.error(`BLOCKED by ASK Lock Engine: ${acq.message}`);
							return 2;
						}
						acquiredResults.push(acq);
					}
					core.agents.registerOrUpdateAgent({
						id: agentId,
						name: `Agent (${agentId})`,
						source: 'hook',
						stateConfidence: 'confirmed',
						workspace,
						status: 'executing_tool',
						currentTask: `${toolName || 'write'} ${targetPaths.join(', ')}`,
					});
					if (asJson) {
						console.log(
							JSON.stringify(
								acquiredResults.length === 1 ? acquiredResults[0] : { granted: true, acquisitions: acquiredResults },
								null,
								2,
							),
						);
					}
				}
				return 0;
			}

			if (sub === 'post-tool') {
				if (targetPaths.length > 0 && (!toolName || WRITE_TOOL_NAMES.has(toolName.toLowerCase()))) {
					for (const targetPath of targetPaths) {
						if (flags.release) {
							core.locks.releaseLock(targetPath, agentId, undefined, workspace);
						} else {
							core.locks.heartbeat(targetPath, agentId, undefined, undefined, workspace);
						}
					}
				}
				core.agents.registerOrUpdateAgent({
					id: agentId,
					source: 'hook',
					stateConfidence: 'confirmed',
					workspace,
					status: 'thinking',
					stepProgress: `Completed ${toolName || 'tool'}`,
				});
				return 0;
			}

			if (sub === 'stop') {
				const summary = String(
					flags.summary ||
						hookJson.stop_reason ||
						hookJson.reason ||
						'Turn completed (confirmed Stop hook)',
				);
				core.agents.registerOrUpdateAgent({
					id: agentId,
					name: `Agent (${agentId})`,
					source: 'hook',
					stateConfidence: 'confirmed',
					workspace,
					status: 'completed',
					unreadCompletion: true,
					completedAt: Date.now(),
					stepProgress: summary,
				});
				core.locks.releaseAgentLocks(agentId);
				return 0;
			}

			if (sub === 'notification') {
				const rawMsg = String(hookJson.message || hookJson.title || flags.message || 'Input requested');
				const notifType = String(hookJson.notification_type || hookJson.type || '').toLowerCase();
				const needsInput =
					notifType.includes('permission') ||
					notifType.includes('elicitation') ||
					notifType.includes('idle_prompt') ||
					/permission|approval|confirm|waiting for|input/i.test(rawMsg);
				if (needsInput) {
					core.agents.registerOrUpdateAgent({
						id: agentId,
						name: `Agent (${agentId})`,
						source: 'hook',
						stateConfidence: 'confirmed',
						workspace,
						status: 'waiting_approval',
						pendingApproval: {
							id: `${agentId}-${Date.now()}`,
							prompt: rawMsg,
							requestedAt: Date.now(),
						},
						stepProgress: rawMsg,
					});
				} else {
					core.agents.registerOrUpdateAgent({
						id: agentId,
						source: 'hook',
						stateConfidence: 'confirmed',
						workspace,
						status: 'idle',
						stepProgress: rawMsg,
					});
				}
				return 0;
			}
		}

		if (cmd === 'agents') {
			const sub = positional[1] || 'list';
			if (sub === 'scan') {
				const agents = await core.agents.discoverLocalAgents(core.getConfig().workspaceRoot);
				console.log(
					asJson
						? JSON.stringify(agents, null, 2)
						: agents.map((a) => `${a.id} | ${a.name} | ${a.status} | ${a.currentTask}`).join('\n') || 'No agents found.',
				);
				return 0;
			}
			if (sub === 'list') {
				const agents = core.agents.listAgents(true);
				console.log(
					asJson
						? JSON.stringify(agents, null, 2)
						: agents.map((a) => `${a.id} | ${a.name} | ${a.status} | ${a.currentTask}`).join('\n') || 'No agents registered.',
				);
				return 0;
			}
			if (sub === 'approve' || sub === 'reject') {
				const id = positional[2];
				if (!id) {
					console.error('Missing <agentId>');
					return 1;
				}
				const res = core.agents.respondToApproval(id, sub === 'approve' ? 'approved' : 'rejected');
				console.log(asJson ? JSON.stringify(res, null, 2) : res.message);
				return res.updated ? 0 : 1;
			}
			if (sub === 'stop') {
				const id = positional[2];
				if (!id) {
					console.error('Missing <agentId>');
					return 1;
				}
				const res = core.agents.stopAgent(id);
				console.log(asJson ? JSON.stringify(res, null, 2) : res.message);
				return res.stopped ? 0 : 1;
			}
		}

		if (cmd === 'kanban') {
			const sub = positional[1] || 'list';
			if (sub === 'list' || sub === 'sync') {
				const board = await core.kanban.syncAll();
				if (asJson) {
					console.log(JSON.stringify(board, null, 2));
				} else if (board.tasks.length === 0) {
					console.log(`No Kanban tasks found (local file: ${core.kanban.local.filePath()}).`);
				} else {
					for (const t of board.tasks) {
						console.log(`[${t.status}] ${t.id} (${t.source}) — ${t.title}${t.assignedAgentId ? ` [@${t.assignedAgentId}]` : ''}`);
					}
				}
				return 0;
			}
			if (sub === 'add') {
				const title = positional.slice(2).join(' ').trim();
				if (!title) {
					console.error('Missing task title');
					return 1;
				}
				const task = await core.kanban.createTask(title, 'todo');
				console.log(asJson ? JSON.stringify(task, null, 2) : `Created ${task.id}: ${task.title}`);
				return 0;
			}
			if (sub === 'move') {
				const taskId = positional[2];
				const status = positional[3] as KanbanStatus;
				if (!taskId || !status) {
					console.error('Usage: ask kanban move <taskId> <todo|in_progress|in_review|done>');
					return 1;
				}
				const task = await core.kanban.updateTaskStatus(taskId, status);
				console.log(asJson ? JSON.stringify(task, null, 2) : task ? `Moved ${task.id} -> ${task.status}` : 'Task not found');
				return task ? 0 : 1;
			}
			if (sub === 'assign') {
				const taskId = positional[2];
				const agentId = positional[3];
				if (!taskId || !agentId) {
					console.error('Usage: ask kanban assign <taskId> <agentId>');
					return 1;
				}
				const task = await core.kanban.assignTask(taskId, agentId);
				console.log(asJson ? JSON.stringify(task, null, 2) : task ? `Assigned ${task.id} -> ${agentId}` : 'Task not found');
				return task ? 0 : 1;
			}
		}

		if (cmd === 'compress') {
			const file = positional[1];
			if (!file || !fs.existsSync(file)) {
				console.error('Provide an existing file path to compress');
				return 1;
			}
			const content = fs.readFileSync(file, 'utf-8');
			const kind = String(flags.kind || 'error_log');
			const res =
				kind === 'git_diff'
					? await core.llmBridge.summarizeGitDiff(content)
					: await core.llmBridge.summarizeErrorLog(content);
			console.log(asJson ? JSON.stringify(res, null, 2) : `${res.summary}\n\n[Saved ~${res.estimatedTokensSaved} tokens via ${res.modelUsed}]`);
			return 0;
		}

		if (cmd === 'integrate') {
			const backupRoot =
				typeof flags['backup-dir'] === 'string' ? flags['backup-dir'] : getDefaultBackupRoot();

			if (flags.backups) {
				const manifests = listIntegrationBackups(backupRoot);
				if (asJson) {
					console.log(JSON.stringify(manifests, null, 2));
				} else if (manifests.length === 0) {
					console.log('No integration backups found.');
				} else {
					for (const m of manifests) {
						console.log(
							`${m.backupId}  scope=${m.scope}  created=${new Date(m.createdAt).toISOString()}${m.rolledBackAt ? '  [ROLLED BACK]' : ''}`,
						);
					}
				}
				return 0;
			}

			if (flags.rollback) {
				const targetBackupId = typeof flags.rollback === 'string' ? flags.rollback : undefined;
				const res = rollbackIntegration(backupRoot, targetBackupId);
				if (asJson) {
					console.log(JSON.stringify(res, null, 2));
				} else {
					console.log(`Rolled back integration backup ${res.backupId}`);
					for (const p of res.restoredFiles) {
						console.log(`  Restored: ${p}`);
					}
					for (const p of res.removedFiles) {
						console.log(`  Removed newly created file: ${p}`);
					}
				}
				return 0;
			}

			const scopeRaw = String(flags.scope || 'workspace').toLowerCase();
			if (scopeRaw !== 'workspace' && scopeRaw !== 'global') {
				console.error(`Invalid --scope '${scopeRaw}'. Use 'workspace' or 'global'.`);
				return 1;
			}
			const scope = scopeRaw as IntegrationScope;
			const rawTargets = typeof flags.targets === 'string' ? flags.targets : '';
			const targets = rawTargets
				? (rawTargets
						.split(',')
						.map((t) => t.trim())
						.filter(Boolean) as IntegrationTarget[])
				: undefined;
			const plan = planIntegration({
				scope,
				workspaceRoot: core.getConfig().workspaceRoot,
				targets,
			});

			const wantsApply = Boolean(flags.apply) && !Boolean(flags['dry-run']);
			if (!wantsApply) {
				if (asJson) {
					console.log(JSON.stringify(plan, null, 2));
				} else {
					console.log(`ASK Integration Dry-Run Preview (scope: ${scope})`);
					console.log(`Workspace: ${plan.workspaceRoot}`);
					console.log(`CLI hook:  ${plan.cliScriptPath}`);
					console.log(`MCP entry: ${plan.mcpScriptPath}`);
					console.log('');
					for (const f of plan.files) {
						console.log(`[${f.changed ? (f.existed ? 'MERGE' : 'CREATE') : 'UNCHANGED'}] ${f.label}: ${f.targetPath}`);
						console.log(f.diffPreview);
						console.log('');
					}
					console.log(`Dry-run only: no files were modified.`);
					console.log(
						scope === 'global'
							? `To apply to global configs (with automatic backup): ask integrate --scope global --apply --yes`
							: `To apply to this workspace (with automatic backup): ask integrate --scope workspace --apply`,
					);
				}
				return 0;
			}

			if (scope === 'global' && !flags.yes) {
				const confirmed = await promptConfirm(
					'Apply non-destructive ASK hooks & MCP integration to global ~/.claude and ~/.codex files (backups will be created)? [y/N] ',
				);
				if (!confirmed) {
					console.error(
						'Refusing to modify global agent settings without confirmation. Pass --yes to confirm, or run --dry-run to preview.',
					);
					return 1;
				}
			}

			const result = applyIntegration(plan, backupRoot);
			if (asJson) {
				console.log(JSON.stringify(result, null, 2));
			} else if (!result.backupId) {
				console.log('ASK integration is already up-to-date; no files changed.');
			} else {
				console.log(`Applied ASK integration (scope: ${scope}).`);
				console.log(`Backup ID:  ${result.backupId}`);
				console.log(`Backup dir: ${result.backupDir}`);
				for (const p of result.appliedFiles) {
					console.log(`  Updated: ${p}`);
				}
				console.log(`Rollback command: ask integrate --rollback ${result.backupId}`);
			}
			return 0;
		}

		if (cmd === 'doctor') {
			const report = await runDoctor(core, {
				workspaceRoot: core.getConfig().workspaceRoot,
			});
			if (asJson) {
				console.log(JSON.stringify(report, null, 2));
			} else {
				console.log(`=== ASK Workstation Diagnostics (v${report.askVersion}) ===`);
				console.log(`Node: ${report.nodeVersion} | Home: ${report.askHome}`);
				console.log(`Workspace: ${report.workspaceRoot}`);
				console.log('');
				for (const c of report.checks) {
					const badge = c.status.toUpperCase().padEnd(4);
					console.log(`[${badge}] ${c.label}: ${c.detail}`);
				}
				if (report.availableBackups.length > 0) {
					console.log('');
					console.log(`Integration backups (${report.availableBackups.length}): latest=${report.availableBackups[0].backupId}`);
				}
			}
			return report.checks.some((c) => c.status === 'fail') ? 1 : 0;
		}

		if (cmd === 'daemon') {
			const sub = positional[1];
			const cfg = core.getConfig();
			const port = flags.port ? Number(flags.port) : cfg.daemonPort;
			const host = typeof flags.host === 'string' ? flags.host : cfg.daemonHost;
			const bindHosts =
				typeof flags['bind-hosts'] === 'string'
					? flags['bind-hosts']
							.split(',')
							.map((h) => h.trim())
							.filter(Boolean)
					: cfg.daemonBindHosts.length > 0
						? cfg.daemonBindHosts
						: undefined;

			if (sub === 'status') {
				const st = await getDaemonProcessStatus(host, port);
				console.log(
					asJson
						? JSON.stringify(st, null, 2)
						: st.healthy
							? `ASK Daemon RUNNING at ${(st.listeningUrls && st.listeningUrls.length > 0 ? st.listeningUrls.join(', ') : st.url)}${st.pid ? ` (PID ${st.pid})` : ''}${typeof st.activeMissions === 'number' ? ` | activeMissions=${st.activeMissions}` : ''}`
							: `ASK Daemon STOPPED (${host}:${port} not reachable)`,
				);
				return st.healthy ? 0 : 1;
			}

			if (sub === 'stop') {
				if (!flags.force) {
					const st = await getDaemonProcessStatus(host, port);
					if (st.healthy && (st.activeMissions ?? 0) > 0) {
						console.error(
							`Refusing to stop ASK daemon while ${st.activeMissions} active mission(s) are executing. Pause missions first or pass --force.`,
						);
						return 2;
					}
				}
				const res = await stopBackgroundDaemon();
				console.log(asJson ? JSON.stringify(res, null, 2) : res.message);
				return res.stopped ? 0 : 1;
			}

			if (sub === 'rotate-token') {
				const clearToken = Boolean(flags.clear);
				const newToken = clearToken ? '' : randomBytes(32).toString('hex');
				const configPath = coreConfigPath();
				saveCoreConfig({ daemonToken: newToken }, configPath);
				const st = await getDaemonProcessStatus(host, port);
				const activeMissions = st.activeMissions ?? 0;
				const scopedActiveCount = core.tokens.listTokens(false).length;
				const nextStep = st.healthy
					? activeMissions > 0
						? `Daemon is currently running with ${activeMissions} active mission(s). Wait for missions to finish or pause them, then restart cleanly (SQLite state & missions are preserved).`
						: 'Restart the daemon cleanly so the updated primary token takes effect: ask daemon stop && ask daemon start --background'
					: 'Start the daemon to apply the updated primary token: ask daemon start --background';
				if (asJson) {
					console.log(
						JSON.stringify(
							{
								rotated: true,
								cleared: clearToken,
								configPath,
								...(clearToken || flags['no-print'] ? {} : { primaryToken: newToken }),
								sqlitePreserved: true,
								scopedTokensPreserved: scopedActiveCount,
								daemonRunning: st.healthy,
								activeMissions,
								nextStep,
							},
							null,
							2,
						),
					);
				} else {
					console.log(
						clearToken
							? `Cleared static primary daemonToken in ${configPath} (0600).`
							: `Rotated static primary daemonToken in ${configPath} (0600).`,
					);
					if (!clearToken && !flags['no-print']) {
						console.log(`New primary token (shown ONCE — never written to daemon.log): ${newToken}`);
					}
					console.log(
						`Preserved SQLite state, missions, and ${scopedActiveCount} active scoped API token(s) (revoke individually with 'ask token revoke <id>').`,
					);
					console.log(`Next step: ${nextStep}`);
				}
				return 0;
			}

			if (sub === 'start' && flags.background) {
				const st = await startBackgroundDaemon({ host, bindHosts, port });
				console.log(
					asJson
						? JSON.stringify(st, null, 2)
						: st.healthy
							? `ASK Daemon started in background at ${(st.listeningUrls && st.listeningUrls.length > 0 ? st.listeningUrls.join(', ') : st.url)} (PID ${st.pid}, log: ${st.logPath})`
							: `Spawned daemon PID ${st.pid}, still starting (check log: ${st.logPath})`,
				);
				return st.running ? 0 : 1;
			}

			const daemon = new CocrutvDaemonServer(core, { host, bindHosts, port, token: cfg.daemonToken });
			await daemon.start();
			console.log(`ASK Control Plane Daemon listening on ${daemon.getListeningUrls().join(', ')}`);
			const hasNonLoopbackListener = daemon.getListeningUrls().some((u) => {
				try {
					return !isLoopbackHostAddress(new URL(u).hostname);
				} catch {
					return false;
				}
			});
			if (hasNonLoopbackListener && !cfg.daemonToken) {
				console.log(
					'Non-loopback listener active: remote clients require a scoped API token (`ask pair qr` / `ask token create`) or configured `daemonToken` (never logged in plaintext).',
				);
			}
			// Run initial provider/agent refresh asynchronously AFTER the HTTP health listener is bound
			// so background startup becomes healthy immediately (< 200ms).
			void core.refresh().catch(() => {});
			const pollTimer = setInterval(() => {
				void core.refresh();
			}, 120000);
			await new Promise<void>((resolve) => {
				const stop = async () => {
					clearInterval(pollTimer);
					await daemon.stop();
					resolve();
				};
				process.once('SIGINT', stop);
				process.once('SIGTERM', stop);
			});
			return 0;
		}

		if (cmd === 'mcp') {
			const stopStdio = core.mcp.startStdio();
			await new Promise<void>((resolve) => {
				const stop = () => {
					stopStdio();
					resolve();
				};
				process.once('SIGINT', stop);
				process.once('SIGTERM', stop);
				process.stdin.once('end', stop);
			});
			return 0;
		}

		if (cmd === 'mission' || cmd === 'missions') {
			const sub = positional[1] || 'list';
			if (sub === 'list') {
				const missions = core.orchestrator.listMissions(40);
				if (asJson) {
					console.log(JSON.stringify(missions, null, 2));
				} else if (missions.length === 0) {
					console.log('No missions recorded.');
				} else {
					for (const m of missions) {
						const done = m.tasks.filter((t) => t.status === 'completed').length;
						console.log(`${m.id} | status=${m.status} | stage=${m.stage} | ${done}/${m.tasks.length} tasks | ${m.title}`);
					}
				}
				return 0;
			}
			if (sub === 'plan') {
				const objective = typeof flags.objective === 'string' ? flags.objective : positional.slice(2).join(' ').trim();
				if (!objective) {
					console.error('Usage: ask mission plan --objective "..." [--mode llm_assisted|deterministic_workflow] [--preset implement_and_audit|contract_fanout|test_and_fix] [--engine <e>] [--model <m>] [--effort <lvl>] [--start]');
					return 1;
				}
				const planned = await core.orchestrator.planMissionWithOrchestrator({
					title: typeof flags.title === 'string' ? flags.title : undefined,
					objective,
					workspaceRoot: core.getConfig().workspaceRoot,
					planningMode: typeof flags.mode === 'string' ? (flags.mode as never) : 'llm_assisted',
					workflowPreset: typeof flags.preset === 'string' ? (flags.preset as never) : undefined,
					orchestratorModel:
						flags.engine || flags.provider || flags.model || flags.effort
							? {
									provider: typeof flags.provider === 'string' ? (flags.provider as never) : undefined,
									engine: typeof flags.engine === 'string' ? (flags.engine as never) : undefined,
									model: typeof flags.model === 'string' ? flags.model : undefined,
									effort: typeof flags.effort === 'string' ? (flags.effort as never) : undefined,
								}
							: undefined,
				});
				const finalMission = flags.start
					? await core.orchestrator.runMission(planned.mission.id)
					: planned.mission;
				console.log(
					asJson
						? JSON.stringify({ ...planned, mission: finalMission }, null, 2)
						: `Planned ${finalMission.id} [${finalMission.planningMode}] (${finalMission.tasks.length} tasks) — ${planned.plannerNote}`,
				);
				return finalMission.status === 'failed' ? 1 : 0;
			}
			if (sub === 'create') {
				let specObj: Record<string, unknown> = {};
				if (typeof flags.spec === 'string' && fs.existsSync(flags.spec)) {
					specObj = JSON.parse(fs.readFileSync(flags.spec, 'utf-8')) as Record<string, unknown>;
				}
				const objective = String(specObj.objective || positional.slice(2).join(' ').trim());
				if (!objective) {
					console.error('Provide a mission objective or --spec <file.json>');
					return 1;
				}
				const mission = core.orchestrator.createMission({
					title: typeof flags.title === 'string' ? flags.title : (specObj.title ? String(specObj.title) : undefined),
					objective,
					workspaceRoot: core.getConfig().workspaceRoot,
					tasks: Array.isArray(specObj.tasks) ? (specObj.tasks as never) : undefined,
					policyOverride:
						specObj.policyOverride && typeof specObj.policyOverride === 'object'
							? (specObj.policyOverride as never)
							: undefined,
				});
				const finalMission = flags.start ? await core.orchestrator.runMission(mission.id) : mission;
				console.log(
					asJson
						? JSON.stringify(finalMission, null, 2)
						: `Mission ${finalMission.id} [${finalMission.status}/${finalMission.stage}] (${finalMission.tasks.length} task(s))`,
				);
				return finalMission.status === 'failed' ? 1 : 0;
			}
			const id = positional[2];
			if (!id) {
				console.error(`Missing <missionId> for mission ${sub}`);
				return 1;
			}
			if (sub === 'status') {
				const m = core.orchestrator.getMission(id);
				if (!m) {
					console.error(`Mission '${id}' not found`);
					return 1;
				}
				if (asJson) {
					console.log(JSON.stringify(m, null, 2));
				} else {
					console.log(`Mission ${m.id}: ${m.title} [${m.status} / stage=${m.stage}]`);
					for (const t of m.tasks) {
						console.log(
							`  - ${t.id} [${t.status}/${t.stage}] (${t.role}${t.assigned ? ` -> ${t.assigned.provider}/${t.assigned.engine}:${t.assigned.model}` : ''}) deps=[${t.dependsOn.join(',')}]`,
						);
					}
					if (m.consolidationSummary) {
						console.log('\n' + m.consolidationSummary);
					}
				}
				return 0;
			}
			if (sub === 'start' || sub === 'resume') {
				const m = await core.orchestrator.runMission(id);
				console.log(asJson ? JSON.stringify(m, null, 2) : `Mission ${m.id} finished run with status=${m.status} stage=${m.stage}`);
				return m.status === 'failed' ? 1 : 0;
			}
			if (sub === 'pause') {
				const m = core.orchestrator.pauseMission(id);
				console.log(asJson ? JSON.stringify(m, null, 2) : `Paused mission ${m.id}`);
				return 0;
			}
			if (sub === 'cancel') {
				const m = core.orchestrator.cancelMission(id);
				console.log(asJson ? JSON.stringify(m, null, 2) : `Cancelled mission ${m.id}`);
				return 0;
			}
			if (sub === 'consolidate') {
				const m = core.orchestrator.getMission(id);
				if (!m) {
					console.error(`Mission '${id}' not found`);
					return 1;
				}
				const integration = await core.orchestrator.consolidateMission(m);
				console.log(asJson ? JSON.stringify(integration, null, 2) : `Consolidated ${m.id}: ok=${integration.ok} branch=${integration.integrationBranch ?? 'shared'}`);
				return integration.ok ? 0 : 1;
			}
			if (sub === 'revise') {
				const specFile = typeof flags.spec === 'string' ? flags.spec : '';
				if (!specFile || !fs.existsSync(specFile)) {
					console.error('Usage: ask mission revise <missionId> --spec <revision.json> [--reason "..."]');
					return 1;
				}
				const revSpec = JSON.parse(fs.readFileSync(specFile, 'utf-8')) as Record<string, unknown>;
				const revRes = core.orchestrator.reviseMissionDag(id, {
					reason: typeof flags.reason === 'string' ? flags.reason : String(revSpec.reason || 'CLI DAG revision'),
					addTasks: Array.isArray(revSpec.addTasks) ? (revSpec.addTasks as never) : undefined,
					updateTasks: Array.isArray(revSpec.updateTasks) ? (revSpec.updateTasks as never) : undefined,
					removeTaskIds: Array.isArray(revSpec.removeTaskIds) ? revSpec.removeTaskIds.map(String) : undefined,
				});
				console.log(
					asJson
						? JSON.stringify(revRes, null, 2)
						: `Revised ${id} (${revRes.revision.id}): +${revRes.revision.addedTasks.length} ~${revRes.revision.updatedTasks.length} -${revRes.revision.removedTasks.length}`,
				);
				return 0;
			}
			if (sub === 'reassign') {
				const taskId = positional[3];
				if (!taskId) {
					console.error('Usage: ask mission reassign <missionId> <taskId> --provider <p> --engine <e> [--model <m>] [--effort <lvl>]');
					return 1;
				}
				const override: Partial<ModelAssignment> = {
					provider: typeof flags.provider === 'string' ? flags.provider : undefined,
					engine: typeof flags.engine === 'string' ? flags.engine : undefined,
					model: typeof flags.model === 'string' ? flags.model : undefined,
					effort: typeof flags.effort === 'string' ? (flags.effort as ModelAssignment['effort']) : undefined,
				};
				const task = core.orchestrator.reassignTask(id, taskId, override);
				console.log(asJson ? JSON.stringify(task, null, 2) : `Reassigned ${id}/${taskId} -> ${JSON.stringify(override)}`);
				return 0;
			}
			if (sub === 'reconcile') {
				const taskId = positional[3];
				if (!taskId) {
					console.error(
						'Usage: ask mission reconcile <missionId> <taskId> --summary "..." [--commit <sha>] [--artifact <path>] [--verify-cmd <cmd>]',
					);
					return 1;
				}
				const res = await core.orchestrator.reconcileExternalTask(id, taskId, {
					note: typeof flags.summary === 'string' ? flags.summary : 'Externally completed task',
					actorId: 'cli-human',
					commitSha: typeof flags.commit === 'string' ? flags.commit : undefined,
					artifactPaths: typeof flags.artifact === 'string' ? flags.artifact.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
					verificationCommand: typeof flags['verify-cmd'] === 'string' ? flags['verify-cmd'] : undefined,
				});
				console.log(
					asJson
						? JSON.stringify(res, null, 2)
						: `Reconciled ${id}/${taskId} (commit=${res.reconciliation.verifiedCommitSha ?? '-'}, artifacts=${res.reconciliation.verifiedArtifacts?.length ?? 0})`,
				);
				return 0;
			}
			if (sub === 'close') {
				const rawReason = typeof flags.reason === 'string' ? flags.reason : 'abandoned';
				const reason =
					rawReason === 'abandoned' || rawReason === 'superseded' || rawReason === 'partial_complete'
						? rawReason
						: 'abandoned';
				const closed = core.orchestrator.closeMission(id, {
					reason,
					note: typeof flags.note === 'string' ? flags.note : `Closed via CLI (${reason})`,
					supersededByMissionId: typeof flags['superseded-by'] === 'string' ? flags['superseded-by'] : undefined,
					closedBy: 'cli-human',
				});
				console.log(
					asJson
						? JSON.stringify(closed, null, 2)
						: `Closed mission ${id} as '${closed.status}' (${closed.closureReport?.completedTaskIds.length ?? 0} completed, ${closed.closureReport?.incompleteTaskIds.length ?? 0} incomplete)`,
				);
				return 0;
			}
		}

		if (cmd === 'approval' || cmd === 'approvals') {
			const sub = positional[1] || 'list';
			if (sub === 'list') {
				const status = typeof flags.status === 'string' ? (flags.status as 'pending' | 'approved' | 'rejected' | 'expired' | 'superseded' | 'obsolete') : undefined;
				const approvals = core.orchestrator.listApprovals(status, 50);
				if (asJson) {
					console.log(JSON.stringify(approvals, null, 2));
				} else if (approvals.length === 0) {
					console.log('No approval requests.');
				} else {
					for (const a of approvals) {
						console.log(`${a.id} [${a.status}] (${a.exactAction || a.kind} | auth=${a.decidingAuthority} -> ${a.requestRecipient}) mission=${a.missionId} task=${a.taskId ?? '-'} — ${a.prompt}`);
					}
				}
				return 0;
			}
			if (sub === 'approve' || sub === 'reject') {
				const id = positional[2];
				if (!id) {
					console.error(`Missing <approvalId>`);
					return 1;
				}
				const durHours = typeof flags['duration-hours'] === 'string' ? Number(flags['duration-hours']) : undefined;
				const res = await core.orchestrator.decideApproval(
					id,
					sub === 'approve' ? 'approved' : 'rejected',
					typeof flags.note === 'string' ? flags.note : undefined,
					Boolean(flags['auto-resume']),
					{ authority: 'human', actorId: 'cli-human' },
					{
						persistAsMandate: Boolean(flags.persist),
						mandateName: typeof flags['mandate-name'] === 'string' ? flags['mandate-name'] : undefined,
						mandateDurationMs: durHours && Number.isFinite(durHours) && durHours > 0 ? durHours * 3600 * 1000 : undefined,
						targetBranchPattern: typeof flags['target-branch'] === 'string' ? flags['target-branch'] : undefined,
						environment: typeof flags.env === 'string' ? (flags.env as MandateEnvironment) : undefined,
					},
				);
				console.log(
					asJson
						? JSON.stringify(res, null, 2)
						: `Approval ${id}: ${res.approval.status}${res.grantedMandate ? ` (persisted mandate ${res.grantedMandate.id})` : ''}`,
				);
				return 0;
			}
		}

		if (cmd === 'mandate' || cmd === 'mandates') {
			const sub = positional[1] || 'list';
			if (sub === 'list') {
				const mandates = core.orchestrator.mandates.listMandates(flags.all ? undefined : 'active');
				if (asJson) {
					console.log(JSON.stringify(mandates, null, 2));
				} else if (mandates.length === 0) {
					console.log('No persistent mandates configured.');
				} else {
					for (const m of mandates) {
						const state = m.revokedAt ? 'REVOKED' : m.expiresAt && Date.now() > m.expiresAt ? 'EXPIRED' : 'ACTIVE';
						console.log(
							`${m.id} [${state}] ${m.name} | actions=[${m.actions.join(',')}] | repo=${m.repo} | target=${m.targetBranchPattern} | env=${m.environment}`,
						);
					}
				}
				return 0;
			}
			if (sub === 'preset-dev') {
				const repo = typeof flags.repo === 'string' ? flags.repo : core.getConfig().workspaceRoot || '*';
				const presets = buildExampleDevAutonomyMandates(repo);
				const created = presets.map((p) =>
					core.orchestrator.mandates.grantMandate(p, { authority: 'human', actorId: 'cli-human' }),
				);
				console.log(
					asJson
						? JSON.stringify({ mandates: created }, null, 2)
						: `Installed ${created.length} configurable dev-autonomy mandate(s) for repo='${repo}' (merge to main, prod deploy, release publish, secrets & real data remain human-only).`,
				);
				return 0;
			}
			if (sub === 'grant') {
				const actions = (typeof flags.actions === 'string' ? flags.actions : '')
					.split(',')
					.map((s) => s.trim())
					.filter(Boolean) as MandateActionKind[];
				if (actions.length === 0) {
					console.error(
						'Usage: ask mandate grant --name "..." --actions git_push_working_branch,open_pr,merge_to_dev [--repo "*"] [--target-branch dev] [--env dev] [--duration-hours 168]',
					);
					return 1;
				}
				const durHours = typeof flags['duration-hours'] === 'string' ? Number(flags['duration-hours']) : undefined;
				const mandate = core.orchestrator.mandates.grantMandate(
					{
						name: typeof flags.name === 'string' ? flags.name : `Mandate: ${actions.join(',')}`,
						actions,
						repo: typeof flags.repo === 'string' ? flags.repo : '*',
						sourceBranchPattern: typeof flags['source-branch'] === 'string' ? flags['source-branch'] : '*',
						targetBranchPattern: typeof flags['target-branch'] === 'string' ? flags['target-branch'] : '*',
						environment: typeof flags.env === 'string' ? (flags.env as MandateEnvironment) : 'dev',
						durationMs: durHours && Number.isFinite(durHours) && durHours > 0 ? durHours * 3600 * 1000 : null,
						consentSummary:
							typeof flags.consent === 'string' ? flags.consent : `Granted via ASK CLI by human operator`,
					},
					{ authority: 'human', actorId: 'cli-human' },
				);
				console.log(asJson ? JSON.stringify({ mandate }, null, 2) : `Granted mandate ${mandate.id}: ${mandate.name}`);
				return 0;
			}
			if (sub === 'revoke') {
				const mandateId = positional[2];
				if (!mandateId) {
					console.error('Usage: ask mandate revoke <mandateId> [--reason "..."]');
					return 1;
				}
				const revoked = core.orchestrator.mandates.revokeMandate(
					mandateId,
					{ authority: 'human', actorId: 'cli-human' },
					typeof flags.reason === 'string' ? flags.reason : 'Revoked via CLI',
				);
				console.log(asJson ? JSON.stringify({ mandate: revoked }, null, 2) : `Revoked mandate ${revoked.id}`);
				return 0;
			}
		}

		if (cmd === 'token' || cmd === 'tokens') {
			const sub = positional[1] || 'list';
			if (sub === 'list') {
				const tokens = core.tokens.listTokens(Boolean(flags.all));
				if (asJson) {
					console.log(JSON.stringify(tokens, null, 2));
				} else if (tokens.length === 0) {
					console.log('No scoped API tokens.');
				} else {
					for (const t of tokens) {
						console.log(
							`${t.id} [${t.active ? 'ACTIVE' : 'INACTIVE'}] ${t.prefix}… | label=${t.label} | scopes=[${t.scopes.join(',')}]`,
						);
					}
				}
				return 0;
			}
			if (sub === 'create') {
				const scopes = (typeof flags.scopes === 'string' ? flags.scopes : 'read,supervise')
					.split(',')
					.map((s) => s.trim())
					.filter(Boolean) as ApiTokenScope[];
				const days = typeof flags.days === 'string' ? Number(flags.days) : 30;
				const created = core.tokens.createToken({
					label: typeof flags.label === 'string' ? flags.label : 'ASK Remote Client',
					scopes,
					allowedActions: typeof flags.actions === 'string' ? flags.actions.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
					expiresInMs: Number.isFinite(days) && days > 0 ? days * 24 * 3600 * 1000 : null,
					createdBy: 'cli-human',
				});
				if (asJson) {
					console.log(JSON.stringify(created, null, 2));
				} else {
					console.log(`Created scoped token ${created.token.id} [${created.token.scopes.join(',')}]`);
					console.log(`Plaintext token (shown ONCE): ${created.plaintextToken}`);
				}
				return 0;
			}
			if (sub === 'revoke') {
				const tokenId = positional[2];
				if (!tokenId) {
					console.error('Usage: ask token revoke <tokenId>');
					return 1;
				}
				const ok = core.tokens.revokeToken(tokenId);
				console.log(asJson ? JSON.stringify({ revoked: ok, tokenId }) : ok ? `Revoked token ${tokenId}` : `Token ${tokenId} not found`);
				return ok ? 0 : 1;
			}
		}

		if (cmd === 'pair') {
			const cfg = core.getConfig();
			const baseUrl =
				typeof flags.url === 'string'
					? flags.url
					: `http://${cfg.daemonBindHosts.find((h) => h !== '127.0.0.1' && h !== 'localhost') || cfg.daemonHost}:${cfg.daemonPort}`;
			const scopes = (typeof flags.scopes === 'string' ? flags.scopes : 'read,supervise')
				.split(',')
				.map((s) => s.trim())
				.filter(Boolean) as ApiTokenScope[];
			const days = typeof flags.days === 'string' ? Number(flags.days) : 30;
			const bundle = core.tokens.generatePairingBundle({
				baseUrl,
				label: typeof flags.label === 'string' ? flags.label : 'Android Mobile Pair',
				scopes,
				allowedActions: typeof flags.actions === 'string' ? flags.actions.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
				expiresInMs: Number.isFinite(days) && days > 0 ? days * 24 * 3600 * 1000 : undefined,
				createdBy: 'cli-human',
			});
			if (asJson) {
				console.log(JSON.stringify(bundle, null, 2));
			} else {
				console.log(`ASK Mobile Pairing Bundle (token=${bundle.token.id}, scopes=[${bundle.token.scopes.join(',')}])`);
				console.log(`Pairing URI (encode into QR or paste in ASK Android):`);
				console.log(`  ${bundle.pairingUri}`);
				console.log(`Fingerprint: ${bundle.payload.fingerprint}`);
				for (const note of bundle.securityNotes) {
					console.log(`  * ${note}`);
				}
			}
			return 0;
		}

		if (cmd === 'decisions') {
			const missionId = typeof flags.mission === 'string' ? flags.mission : undefined;
			const recipient = typeof flags.recipient === 'string' ? (flags.recipient as RequestRecipient) : undefined;
			const limit = flags.limit ? Number(flags.limit) : 100;
			const decisions = core.orchestrator.listDecisionAudits({ missionId, recipient, limit });
			if (asJson) {
				console.log(JSON.stringify(decisions, null, 2));
			} else if (decisions.length === 0) {
				console.log('No authorization decisions recorded.');
			} else {
				for (const d of decisions) {
					const userFlag = d.notifiedHuman ? 'USER-NOTIFIED' : 'INTERNAL-SILENT';
					console.log(
						`${d.id} [${d.outcome}] (${userFlag}) action=${d.action} auth=${d.decidingAuthority} recipient=${d.requestRecipient} mission=${d.missionId ?? '-'} — ${d.reason}`,
					);
				}
			}
			return 0;
		}

		if (cmd === 'notifications') {
			const wsRoot = core.getConfig().workspaceRoot;
			const sub = positional[1] || 'show';
			if (sub === 'profile' && positional[2]) {
				const profile = positional[2].toLowerCase() as NotificationProfile;
				if (profile !== 'autonomous' && profile !== 'balanced' && profile !== 'debug') {
					console.error(`Invalid notification profile '${positional[2]}'. Use autonomous, balanced, or debug.`);
					return 1;
				}
				const scope = flags.scope === 'project' ? 'project' : 'global';
				const target = scope === 'project' ? projectPolicyConfigPath(wsRoot) : globalPolicyConfigPath();
				const existing = loadEffectivePolicy({ workspaceRoot: wsRoot });
				const saved = savePolicyConfig(target, {
					notifications: {
						...existing.notifications,
						profile,
					},
				});
				console.log(
					asJson
						? JSON.stringify({ scope, path: target, profile, notifications: saved.notifications }, null, 2)
						: `Set ASK notification profile to '${profile}' (${scope}: ${target})`,
				);
				return 0;
			}
			const effective = loadEffectivePolicy({ workspaceRoot: wsRoot });
			console.log(
				asJson
					? JSON.stringify(effective.notifications, null, 2)
					: `Notification profile: ${effective.notifications.profile} (suppressInternalAgentRequests=${effective.notifications.suppressInternalAgentRequests})`,
			);
			return 0;
		}

		if (cmd === 'migrate') {
			const res = migrateLegacyHomeDir({ dryRun: Boolean(flags['dry-run']) });
			if (asJson) {
				console.log(JSON.stringify(res, null, 2));
			} else {
				console.log(`ASK Home Migration (${res.status})`);
				console.log(`  Source: ${res.sourceDir}`);
				console.log(`  Target: ${res.targetDir}`);
				if (res.stoppedLegacyDaemonPid) {
					console.log(`  Stopped legacy daemon PID: ${res.stoppedLegacyDaemonPid}`);
				}
				if (res.walCheckpointed !== undefined) {
					console.log(`  SQLite WAL checkpointed: ${res.walCheckpointed} | Integrity check: ${String(res.sqliteIntegrityOk ?? 'skipped')}`);
				}
				if (res.copiedFiles.length > 0) {
					console.log(`  Copied: ${res.copiedFiles.join(', ')}`);
				}
				if (res.skippedFiles.length > 0) {
					console.log(`  Skipped: ${res.skippedFiles.join(', ')}`);
				}
			}
			return 0;
		}

		if (cmd === 'peers') {
			const sub = positional[1] || 'list';
			if (sub === 'list') {
				const peers = core.peers.listPeers(typeof flags.topic === 'string' ? flags.topic : undefined);
				console.log(
					asJson
						? JSON.stringify(peers, null, 2)
						: peers.map((p) => `${p.alias} (${p.identity}) [${p.status}] ${p.provider}/${p.engine} branch=${p.branch ?? '-'}`).join('\n') || 'No registered peers.',
				);
				return 0;
			}
			if (sub === 'register') {
				const entry = core.peers.registerPeer({
					identity: String(flags.identity || positional[2] || ''),
					alias: String(flags.alias || flags.name || ''),
					provider: String(flags.provider || 'unknown'),
					engine: String(flags.engine || 'unknown'),
					model: typeof flags.model === 'string' ? flags.model : undefined,
					role: typeof flags.role === 'string' ? flags.role : undefined,
					responsibility: typeof flags.responsibility === 'string' ? flags.responsibility : undefined,
					cwd: core.getConfig().workspaceRoot,
				});
				console.log(asJson ? JSON.stringify(entry, null, 2) : `Registered peer '${entry.alias}' (${entry.identity})`);
				return 0;
			}
			if (sub === 'send') {
				const res = core.peers.sendMessage({
					fromId: String(flags.from || 'cli'),
					to: String(flags.to || ''),
					subject: String(flags.subject || 'Peer message'),
					body: String(flags.body || ''),
					kind: typeof flags.kind === 'string' ? (flags.kind as never) : 'request',
				});
				console.log(asJson ? JSON.stringify(res, null, 2) : `${res.accepted ? 'ACCEPTED' : 'REJECTED'} (${res.deliveryStage}): ${res.detail}`);
				return res.accepted ? 0 : 1;
			}
			if (sub === 'inbox') {
				const peerId = positional[2] || String(flags.peer || '');
				const msgs = core.peers.readInbox(peerId);
				console.log(asJson ? JSON.stringify(msgs, null, 2) : msgs.map((m) => `[${m.deliveryStage}] from=${m.fromAlias || m.fromId} ${m.subject}: ${m.body.slice(0, 120)}`).join('\n') || 'Inbox empty.');
				return 0;
			}
		}

		if (cmd === 'policy') {
			const sub = positional[1] || 'show';
			const wsRoot = core.getConfig().workspaceRoot;
			if (sub === 'show' || sub === 'validate') {
				const policy = loadEffectivePolicy({ workspaceRoot: wsRoot });
				const validation = validatePolicyConfig(policy);
				console.log(
					asJson
						? JSON.stringify({ policy, validation }, null, 2)
						: sub === 'validate'
							? validation.valid
								? 'Policy configuration is valid.'
								: `Invalid policy:\n- ${validation.errors.join('\n- ')}`
							: JSON.stringify(policy, null, 2),
				);
				return validation.valid ? 0 : 1;
			}
			if (sub === 'init') {
				const scope = flags.scope === 'project' ? 'project' : 'global';
				const target = scope === 'project' ? projectPolicyConfigPath(wsRoot) : globalPolicyConfigPath();
				const saved = savePolicyConfig(target, {});
				console.log(asJson ? JSON.stringify({ path: target, policy: saved }, null, 2) : `Initialized ASK policy at ${target}`);
				return 0;
			}
		}

		if (cmd === 'kit') {
			const sub = positional[1] || 'profiles';
			const wsRoot = core.getConfig().workspaceRoot;
			const policy = loadEffectivePolicy({ workspaceRoot: wsRoot });
			const packPath = typeof flags.pack === 'string' ? flags.pack : policy.externalKitPackPath || undefined;
			if (sub === 'profiles') {
				const catalog = loadKitCatalog(packPath, core.version);
				console.log(JSON.stringify(catalog, null, 2));
				return 0;
			}
			if (sub === 'sync' || sub === 'diff' || sub === 'clean') {
				const res = syncKitProfile({
					targetDir: wsRoot,
					profile: typeof flags.profile === 'string' ? flags.profile : policy.activeProfile,
					scope: flags.scope === 'global' ? 'global' : 'project',
					packPath,
					dryRun: sub === 'diff' || Boolean(flags['dry-run']),
					adopt: Boolean(flags.adopt),
					clean: sub === 'clean' || Boolean(flags.clean),
					currentVersion: core.version,
				});
				console.log(JSON.stringify(res, null, 2));
				return res.conflicts.length > 0 ? 2 : 0;
			}
		}

		if (cmd === 'install' || cmd === 'update') {
			if (cmd === 'update' && flags.check) {
				const rel = await checkLatestGitHubRelease(core.version);
				console.log(
					asJson
						? JSON.stringify(rel, null, 2)
						: rel.error
							? `Update check failed: ${rel.error}`
							: rel.updateAvailable
								? `Update available: v${rel.currentVersion} -> v${rel.latestVersion} (${rel.vsixDownloadUrl || rel.releaseUrl})`
								: `ASK v${rel.currentVersion} is up to date (latest: v${rel.latestVersion ?? rel.currentVersion})`,
				);
				return rel.error ? 1 : 0;
			}
			const compat = checkInstallationCompatibility({ currentVersion: core.version });
			if (!compat.compatible) {
				console.error(`Incompatible environment: ${compat.issues.join('; ')}`);
				return 1;
			}
			const activeMissions = core.orchestrator
				.listMissions(50)
				.filter((m) => m.status === 'running' || m.status === 'waiting_approval');
			const daemonSt = await getDaemonProcessStatus(core.getConfig().daemonHost, core.getConfig().daemonPort);
			const activeRunning = core.orchestrator.hasActiveMissions() || activeMissions.length > 0 || (daemonSt.activeMissions ?? 0) > 0;
			const res = installOrUpdateAsk({
				version: core.version,
				externalKitPackPath: typeof flags.pack === 'string' ? flags.pack : undefined,
			});
			const warnings = [...compat.warnings, ...res.warnings];
			if (activeRunning) {
				warnings.push(
					`Active mission(s) detected (${activeMissions.map((m) => m.id).join(', ') || daemonSt.activeMissions}): binaries updated safely WITHOUT restarting the live daemon. Restart the daemon after missions complete.`,
				);
			}
			if (asJson) {
				console.log(
					JSON.stringify(
						{
							...res,
							compatibility: compat,
							activeMissionsDeferredRestart: activeRunning,
							activeMissionIds: activeMissions.map((m) => m.id),
						},
						null,
						2,
					),
				);
			} else {
				console.log(`ASK ${res.action} (v${res.manifest.version}, platform=${res.manifest.runtimePlatform})`);
				console.log(`Stable bin directory: ${res.manifest.binDir}`);
				console.log(`Config migration: ${res.configMigration.reason}`);
				for (const w of warnings) {
					console.log(`Warning: ${w}`);
				}
			}
			return 0;
		}

		if (cmd === 'uninstall') {
			const res = uninstallAsk({ purgeUserData: Boolean(flags['purge-data']) });
			if (asJson) {
				console.log(JSON.stringify(res, null, 2));
			} else {
				console.log(`Removed ${res.removed.length} ASK file(s); preserved ${res.preserved.length} user data item(s).`);
			}
			return 0;
		}

		if (cmd === 'watch') {
			const intervalMs = flags.interval ? Math.max(2000, Number(flags.interval)) : 15000;
			const tick = async () => {
				await core.refresh();
				console.clear();
				renderStatusText(core);
				console.log(`\n[Watching every ${Math.round(intervalMs / 1000)}s — Ctrl+C to exit]`);
			};
			await tick();
			const timer = setInterval(() => {
				void tick();
			}, intervalMs);
			await new Promise<void>((resolve) => {
				process.once('SIGINT', () => {
					clearInterval(timer);
					resolve();
				});
			});
			return 0;
		}

		console.error(`Unknown ASK command '${cmd}'. Run 'ask --help' for usage.`);
		if (asJson) {
			console.log(JSON.stringify({ ok: false, error: `Unknown command: ${cmd}` }));
		}
		return 2;
	} finally {
		core.dispose();
	}
}

export function main(argv: string[] = process.argv.slice(2)): void {
	runCli(argv)
		.then((code) => process.exit(code))
		.catch((err) => {
			console.error(err instanceof Error ? err.message : String(err));
			process.exit(1);
		});
}

if (require.main === module) {
	main();
}
