import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFile, spawn, type ChildProcess } from 'child_process';
import { randomUUID } from 'crypto';
import { resolveAntigravityBinary } from '../providers/antigravity';
import { resolveCodexBinary } from '../providers/codex';
import { redactSecrets } from './config';
import {
	ADAPTER_SECURITY_PROFILES,
	PolicyEnforcer,
	type AdapterSecurityProfile,
	type AskPolicyConfig,
	type EffortLevel,
	type EngineCatalogEntry,
	type ExecutionEngineId,
	type ModelAssignment,
	type OrchestrationProviderId,
	type SensitiveActionKind,
	type WorkflowRole,
} from './policyConfig';

export type ExecutionMode = 'real' | 'simulated' | 'deterministic';

export interface AgentTaskExecutionRequest {
	missionId: string;
	taskId: string;
	title: string;
	role: WorkflowRole;
	prompt: string;
	cwd: string;
	assignment: ModelAssignment;
	/** Optional deterministic shell command to execute (used by `deterministic-local`). */
	command?: string;
	/** Optional prior session/thread ID to resume across turns. */
	resumeSessionId?: string;
	/** Reserved write scopes passed for transparency and guardrails. */
	writeScopes?: string[];
	/** Explicitly approved sensitive actions for this single task execution. */
	approvedActions?: SensitiveActionKind[];
	/** Maximum execution time in milliseconds. */
	timeoutMs: number;
	/** Optional abort signal for cancellation or pause. */
	signal?: AbortSignal;
	/** Optional callback invoked with the spawned OS child PID for crash reconciliation. */
	onSpawn?: (pid: number) => void;
	/** Optional progress log callback. */
	onLog?: (chunk: string) => void;
}

export interface AgentTaskExecutionResult {
	ok: boolean;
	executionMode: ExecutionMode;
	provider: OrchestrationProviderId;
	engine: ExecutionEngineId;
	modelRequested: string;
	modelObserved?: string;
	effort: EffortLevel;
	sessionId?: string;
	exitCode: number | null;
	durationMs: number;
	summary: string;
	stdout: string;
	stderr: string;
	error?: string;
	quotaExhausted?: boolean;
	tokensUsed?: number;
	costUsd?: number;
}

export interface EngineHealthStatus {
	engine: ExecutionEngineId;
	provider: OrchestrationProviderId;
	label: string;
	available: boolean;
	executionMode: ExecutionMode;
	binaryPath?: string;
	version?: string;
	reason: string;
}

export interface AgentExecutionAdapter {
	readonly engineId: ExecutionEngineId;
	readonly provider: OrchestrationProviderId;
	readonly executionMode: ExecutionMode;
	detect(entry?: EngineCatalogEntry): Promise<EngineHealthStatus>;
	execute(
		req: AgentTaskExecutionRequest,
		policy: AskPolicyConfig,
		enforcer: PolicyEnforcer,
	): Promise<AgentTaskExecutionResult>;
}

function findExecutableOnPath(names: string[]): string | null {
	const raw = process.env.PATH || '';
	const dirs = raw.split(path.delimiter).filter(Boolean);
	dirs.push(
		path.join(os.homedir(), '.local', 'bin'),
		'/usr/local/bin',
		'/usr/bin',
	);
	for (const dir of dirs) {
		for (const name of names) {
			const candidate = path.join(dir, name);
			try {
				if (fs.statSync(candidate).isFile()) {
					return candidate;
				}
			} catch {
				/* next */
			}
		}
	}
	return null;
}

function probeBinaryVersion(binary: string, args = ['--version']): Promise<string | null> {
	return new Promise((resolve) => {
		const isCmd = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(binary);
		execFile(
			binary,
			args,
			{ timeout: 5000, windowsHide: true, shell: isCmd },
			(err, stdout, stderr) => {
				if (err) {
					resolve(null);
					return;
				}
				const text = (stdout || stderr || '').trim().split(/\r?\n/)[0] || 'ok';
				resolve(text);
			},
		);
	});
}

function detectQuotaError(text: string): boolean {
	return /(?:rate.?limit|quota.?exceeded|insufficient.?quota|usage.?limit|429|credit balance is too low|hit your limit)/i.test(
		text,
	);
}

function spawnWithTimeout(params: {
	command: string;
	args: string[];
	cwd: string;
	env: Record<string, string>;
	timeoutMs: number;
	stdinText?: string;
	shell?: boolean;
	signal?: AbortSignal;
	onSpawn?: (pid: number) => void;
	onLog?: (chunk: string) => void;
}): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; aborted: boolean }> {
	return new Promise((resolve) => {
		let stdout = '';
		let stderr = '';
		let settled = false;
		let timedOut = false;
		let aborted = false;

		let child: ChildProcess;
		try {
			child = spawn(params.command, params.args, {
				cwd: params.cwd,
				env: params.env,
				shell: Boolean(params.shell),
				windowsHide: true,
				stdio: ['pipe', 'pipe', 'pipe'],
			});
			if (child.pid) {
				params.onSpawn?.(child.pid);
			}
		} catch (err) {
			resolve({
				exitCode: 1,
				stdout: '',
				stderr: err instanceof Error ? err.message : String(err),
				timedOut: false,
				aborted: false,
			});
			return;
		}

		const finish = (exitCode: number | null) => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			if (params.signal) {
				params.signal.removeEventListener('abort', onAbort);
			}
			resolve({
				exitCode,
				stdout: redactSecrets(stdout),
				stderr: redactSecrets(stderr),
				timedOut,
				aborted,
			});
		};

		const killChild = () => {
			try {
				child.kill('SIGTERM');
			} catch {
				/* ignore */
			}
			setTimeout(() => {
				try {
					child.kill('SIGKILL');
				} catch {
					/* ignore */
				}
			}, 2500).unref();
		};

		const onAbort = () => {
			aborted = true;
			killChild();
		};
		if (params.signal) {
			if (params.signal.aborted) {
				onAbort();
			} else {
				params.signal.addEventListener('abort', onAbort, { once: true });
			}
		}

		const timer = setTimeout(() => {
			timedOut = true;
			killChild();
		}, Math.max(1000, params.timeoutMs));

		child.stdout?.on('data', (chunk: Buffer) => {
			const text = chunk.toString('utf-8');
			stdout += text;
			if (stdout.length > 512_000) {
				stdout = stdout.slice(-512_000);
			}
			params.onLog?.(redactSecrets(text));
		});
		child.stderr?.on('data', (chunk: Buffer) => {
			const text = chunk.toString('utf-8');
			stderr += text;
			if (stderr.length > 256_000) {
				stderr = stderr.slice(-256_000);
			}
			params.onLog?.(redactSecrets(text));
		});
		child.on('error', (err) => {
			stderr += `\n${err.message}`;
			finish(1);
		});
		child.on('close', (code) => {
			finish(code);
		});

		if (params.stdinText !== undefined && child.stdin) {
			child.stdin.on('error', () => {
				/* ignore EPIPE */
			});
			child.stdin.write(params.stdinText);
			child.stdin.end();
		} else if (child.stdin) {
			child.stdin.end();
		}
	});
}

/**
 * Official Claude Code CLI non-interactive adapter (`claude -p --output-format json`).
 * Respects existing user credentials without scraping/forging tokens or bypassing permissions.
 */
export class ClaudeCodeAdapter implements AgentExecutionAdapter {
	readonly engineId = 'claude-code' as const;
	readonly provider = 'anthropic' as const;
	readonly executionMode = 'real' as const;

	resolveBinary(override?: string): string | null {
		if (override && fs.existsSync(override)) {
			return override;
		}
		const names = process.platform === 'win32' ? ['claude.exe', 'claude.cmd'] : ['claude'];
		return findExecutableOnPath(names);
	}

	async detect(entry?: EngineCatalogEntry): Promise<EngineHealthStatus> {
		const bin = this.resolveBinary(entry?.binaryPath);
		if (!bin) {
			return {
				engine: this.engineId,
				provider: this.provider,
				label: entry?.label ?? 'Claude Code CLI',
				available: false,
				executionMode: this.executionMode,
				reason: 'claude binary not found on PATH',
			};
		}
		const ver = await probeBinaryVersion(bin);
		if (!ver) {
			return {
				engine: this.engineId,
				provider: this.provider,
				label: entry?.label ?? 'Claude Code CLI',
				available: false,
				executionMode: this.executionMode,
				binaryPath: bin,
				reason: 'claude binary failed --version probe',
			};
		}
		return {
			engine: this.engineId,
			provider: this.provider,
			label: entry?.label ?? 'Claude Code CLI',
			available: true,
			executionMode: this.executionMode,
			binaryPath: bin,
			version: ver,
			reason: `Ready (${ver})`,
		};
	}

	async execute(
		req: AgentTaskExecutionRequest,
		policy: AskPolicyConfig,
		enforcer: PolicyEnforcer,
	): Promise<AgentTaskExecutionResult> {
		const started = Date.now();
		const entry = policy.engines[this.engineId];
		const bin = this.resolveBinary(entry?.binaryPath);
		if (!bin) {
			return {
				ok: false,
				executionMode: this.executionMode,
				provider: this.provider,
				engine: this.engineId,
				modelRequested: req.assignment.model,
				effort: req.assignment.effort,
				exitCode: null,
				durationMs: Date.now() - started,
				summary: 'Claude Code CLI binary not found',
				stdout: '',
				stderr: 'claude binary not found on PATH',
				error: 'Claude Code CLI binary not found',
			};
		}

		const args: string[] = ['-p', '--output-format', 'json'];
		if (req.assignment.model && req.assignment.model !== 'auto') {
			args.push('--model', req.assignment.model);
		}
		if (req.assignment.effort) {
			args.push('--effort', req.assignment.effort);
		}
		if (req.resumeSessionId) {
			args.push('--resume', req.resumeSessionId);
		}
		const approvedSet = new Set<SensitiveActionKind>(req.approvedActions ?? []);
		const defaultDisallowed: string[] = [
			'Bash(git reset --hard:*)',
			'Bash(git clean -f:*)',
			'Bash(git checkout main:*)',
			'Bash(git checkout master:*)',
			'Bash(git branch -D:*)',
			'Bash(git branch -f:*)',
			'Bash(rm -rf /:*)',
		];
		if (!approvedSet.has('git_push')) {
			defaultDisallowed.push('Bash(git push:*)');
		}

		const allowed = Array.from(
			new Set([...(policy.security.allowedTools ?? []), ...(entry?.allowedTools ?? [])]),
		);
		const disallowed = Array.from(
			new Set([
				...defaultDisallowed,
				...(policy.security.disallowedTools ?? []),
				...(entry?.disallowedTools ?? []),
			]),
		);
		if (allowed.length > 0) {
			args.push('--allowedTools', allowed.join(','));
		}
		if (disallowed.length > 0) {
			args.push('--disallowedTools', disallowed.join(','));
		}
		const isReadOnly =
			entry?.sandboxMode === 'read-only' ||
			req.role === 'auditor' ||
			req.role === 'reviewer' ||
			req.role === 'orchestrator';
		if (isReadOnly) {
			// Real CLI-enforced restriction: confines file tools to cwd, removes Bash/WebFetch, refuses bypassPermissions
			args.push('--restricted', '--permission-prompts', 'none');
		} else {
			args.push('--permission-mode', 'acceptEdits', '--permission-prompts', 'none');
		}

		const env = {
			...enforcer.buildSanitizedEnv(process.env, ['CLAUDE_CONFIG_DIR', 'ANTHROPIC_API_KEY']),
			...enforcer.buildGitPushGuardEnv(approvedSet),
		};
		const isCmd = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(bin);
		const run = await spawnWithTimeout({
			command: bin,
			args,
			cwd: req.cwd,
			env,
			stdinText: req.prompt,
			timeoutMs: req.timeoutMs,
			shell: isCmd,
			signal: req.signal,
			onSpawn: req.onSpawn,
			onLog: req.onLog,
		});

		let summary = run.stdout.trim();
		let sessionId: string | undefined;
		let modelObserved: string | undefined;
		let tokensUsed: number | undefined;
		let costUsd: number | undefined;

		try {
			const parsed = JSON.parse(run.stdout.trim()) as {
				result?: string;
				session_id?: string;
				total_cost_usd?: number;
				usage?: { input_tokens?: number; output_tokens?: number };
				modelUsage?: Record<string, unknown>;
				is_error?: boolean;
			};
			if (typeof parsed.result === 'string') {
				summary = redactSecrets(parsed.result);
			}
			if (parsed.session_id) {
				sessionId = String(parsed.session_id);
			}
			if (typeof parsed.total_cost_usd === 'number') {
				costUsd = parsed.total_cost_usd;
			}
			if (parsed.usage) {
				tokensUsed = Number(parsed.usage.input_tokens ?? 0) + Number(parsed.usage.output_tokens ?? 0);
			}
			if (parsed.modelUsage && typeof parsed.modelUsage === 'object') {
				const keys = Object.keys(parsed.modelUsage);
				if (keys.length > 0) {
					modelObserved = keys[0];
				}
			}
		} catch {
			/* fallback to plain stdout */
		}

		const combinedErr = `${run.stderr}\n${summary}`;
		const quotaExhausted = detectQuotaError(combinedErr);
		const ok = run.exitCode === 0 && !run.timedOut && !run.aborted && !quotaExhausted;

		return {
			ok,
			executionMode: this.executionMode,
			provider: this.provider,
			engine: this.engineId,
			modelRequested: req.assignment.model,
			modelObserved,
			effort: req.assignment.effort,
			sessionId,
			exitCode: run.exitCode,
			durationMs: Date.now() - started,
			summary: summary.slice(0, 4000) || (ok ? 'Completed' : 'Failed'),
			stdout: run.stdout,
			stderr: run.stderr,
			error: ok
				? undefined
				: run.timedOut
					? `Timed out after ${req.timeoutMs}ms`
					: run.aborted
						? 'Aborted'
						: run.stderr.trim() || `Claude Code exited with code ${run.exitCode}`,
			quotaExhausted,
			tokensUsed,
			costUsd,
		};
	}
}

/**
 * Official OpenAI Codex CLI non-interactive adapter (`codex exec --json -C <cwd> --sandbox ...`).
 * Reuses `resolveCodexBinary()` so Windows VS Code extension binaries work cleanly even under nvm.
 */
export class CodexCliAdapter implements AgentExecutionAdapter {
	readonly engineId = 'codex-cli' as const;
	readonly provider = 'openai' as const;
	readonly executionMode = 'real' as const;

	async detect(entry?: EngineCatalogEntry): Promise<EngineHealthStatus> {
		const bin = resolveCodexBinary(entry?.binaryPath);
		if (!bin) {
			return {
				engine: this.engineId,
				provider: this.provider,
				label: entry?.label ?? 'OpenAI Codex CLI',
				available: false,
				executionMode: this.executionMode,
				reason: 'codex binary not found (PATH, editor extension, or ~/.codex/bin)',
			};
		}
		const ver = await probeBinaryVersion(bin);
		if (!ver) {
			return {
				engine: this.engineId,
				provider: this.provider,
				label: entry?.label ?? 'OpenAI Codex CLI',
				available: false,
				executionMode: this.executionMode,
				binaryPath: bin,
				reason: 'codex binary failed --version probe',
			};
		}
		return {
			engine: this.engineId,
			provider: this.provider,
			label: entry?.label ?? 'OpenAI Codex CLI',
			available: true,
			executionMode: this.executionMode,
			binaryPath: bin,
			version: ver,
			reason: `Ready (${ver})`,
		};
	}

	async execute(
		req: AgentTaskExecutionRequest,
		policy: AskPolicyConfig,
		enforcer: PolicyEnforcer,
	): Promise<AgentTaskExecutionResult> {
		const started = Date.now();
		const entry = policy.engines[this.engineId];
		const bin = resolveCodexBinary(entry?.binaryPath);
		if (!bin) {
			return {
				ok: false,
				executionMode: this.executionMode,
				provider: this.provider,
				engine: this.engineId,
				modelRequested: req.assignment.model,
				effort: req.assignment.effort,
				exitCode: null,
				durationMs: Date.now() - started,
				summary: 'Codex CLI binary not found',
				stdout: '',
				stderr: 'codex binary not found',
				error: 'Codex CLI binary not found',
			};
		}

		const approvedSet = new Set<SensitiveActionKind>(req.approvedActions ?? []);
		const lastMsgFile = path.join(os.tmpdir(), `ask-codex-last-${randomUUID()}.txt`);
		const sandboxMode =
			req.role === 'auditor' ||
			req.role === 'reviewer' ||
			req.role === 'orchestrator' ||
			entry?.sandboxMode === 'read-only'
				? 'read-only'
				: 'workspace-write';

		const args: string[] = ['exec', '--json', '--skip-git-repo-check', '-C', req.cwd, '-s', sandboxMode, '-o', lastMsgFile];
		if (req.assignment.model && req.assignment.model !== 'auto') {
			args.push('--model', req.assignment.model);
		}
		const mappedEffort = req.assignment.effort === 'max' ? 'high' : req.assignment.effort;
		args.push('-c', 'approval_policy="never"');
		args.push('-c', `model_reasoning_effort="${mappedEffort}"`);
		if (sandboxMode === 'workspace-write' && !approvedSet.has('external_network_write')) {
			args.push('-c', 'sandbox_workspace_write.network_access=false');
		}
		// Read prompt from stdin (`-`) to avoid OS command-line length and quoting limits.
		args.push('-');

		const env = {
			...enforcer.buildSanitizedEnv(process.env, ['CODEX_HOME', 'OPENAI_API_KEY']),
			...enforcer.buildGitPushGuardEnv(approvedSet),
		};
		const isCmd = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(bin);
		const run = await spawnWithTimeout({
			command: bin,
			args,
			cwd: req.cwd,
			env,
			stdinText: req.prompt,
			timeoutMs: req.timeoutMs,
			shell: isCmd,
			signal: req.signal,
			onSpawn: req.onSpawn,
			onLog: req.onLog,
		});

		let summary = '';
		let streamError = '';
		let sessionId: string | undefined;
		let tokensUsed = 0;

		if (fs.existsSync(lastMsgFile)) {
			try {
				summary = redactSecrets(fs.readFileSync(lastMsgFile, 'utf-8').trim());
			} finally {
				try {
					fs.unlinkSync(lastMsgFile);
				} catch {
					/* ignore */
				}
			}
		}

		for (const line of run.stdout.split(/\r?\n/)) {
			const trimmed = line.trim();
			if (!trimmed.startsWith('{')) {
				continue;
			}
			try {
				const ev = JSON.parse(trimmed) as {
					type?: string;
					thread_id?: string;
					message?: string;
					error?: { message?: string } | string;
					usage?: { input_tokens?: number; output_tokens?: number };
					item?: { text?: string; type?: string };
				};
				if (ev.thread_id) {
					sessionId = String(ev.thread_id);
				}
				if (ev.usage) {
					tokensUsed += Number(ev.usage.input_tokens ?? 0) + Number(ev.usage.output_tokens ?? 0);
				}
				if (!summary && ev.item?.text) {
					summary = redactSecrets(ev.item.text);
				}
				if (ev.type === 'error' && ev.message) {
					streamError = redactSecrets(String(ev.message));
				} else if (ev.type === 'turn.failed' && ev.error) {
					const errMsg = typeof ev.error === 'string' ? ev.error : ev.error.message;
					if (errMsg) {
						streamError = redactSecrets(String(errMsg));
					}
				}
			} catch {
				/* ignore non-JSON line */
			}
		}

		const combinedErr = `${streamError}\n${run.stderr}\n${summary}`;
		const quotaExhausted = detectQuotaError(combinedErr);
		const ok = run.exitCode === 0 && !run.timedOut && !run.aborted && !quotaExhausted;
		const resolvedError = streamError || run.stderr.trim() || `Codex CLI exited with code ${run.exitCode}`;

		return {
			ok,
			executionMode: this.executionMode,
			provider: this.provider,
			engine: this.engineId,
			modelRequested: req.assignment.model,
			effort: req.assignment.effort,
			sessionId,
			exitCode: run.exitCode,
			durationMs: Date.now() - started,
			summary: summary.slice(0, 4000) || (ok ? 'Completed' : resolvedError.slice(0, 1000)),
			stdout: run.stdout,
			stderr: run.stderr,
			error: ok
				? undefined
				: run.timedOut
					? `Timed out after ${req.timeoutMs}ms`
					: run.aborted
						? 'Aborted'
						: resolvedError.slice(0, 1000),
			quotaExhausted,
			tokensUsed: tokensUsed > 0 ? tokensUsed : undefined,
		};
	}
}

/**
 * Generic configurable CLI adapter for Gemini / Neon CLI, OpenCode CLI, or user-configured agents.
 */
export class GenericCliAdapter implements AgentExecutionAdapter {
	readonly executionMode = 'real' as const;

	constructor(
		readonly engineId: ExecutionEngineId,
		readonly provider: OrchestrationProviderId,
		private readonly defaultBinaryNames: string[],
		private readonly defaultArgsBuilder: (req: AgentTaskExecutionRequest) => string[],
	) {}

	resolveBinary(override?: string): string | null {
		if (override && fs.existsSync(override)) {
			return override;
		}
		return findExecutableOnPath(this.defaultBinaryNames);
	}

	async detect(entry?: EngineCatalogEntry): Promise<EngineHealthStatus> {
		const bin = this.resolveBinary(entry?.binaryPath);
		if (!bin) {
			return {
				engine: this.engineId,
				provider: this.provider,
				label: entry?.label ?? this.engineId,
				available: false,
				executionMode: this.executionMode,
				reason: `${this.defaultBinaryNames[0]} binary not found on PATH`,
			};
		}
		const ver = await probeBinaryVersion(bin);
		return {
			engine: this.engineId,
			provider: this.provider,
			label: entry?.label ?? this.engineId,
			available: Boolean(ver),
			executionMode: this.executionMode,
			binaryPath: bin,
			version: ver ?? undefined,
			reason: ver ? `Ready (${ver})` : 'Version check failed',
		};
	}

	async execute(
		req: AgentTaskExecutionRequest,
		policy: AskPolicyConfig,
		enforcer: PolicyEnforcer,
	): Promise<AgentTaskExecutionResult> {
		const started = Date.now();
		const entry = policy.engines[this.engineId];
		const bin = this.resolveBinary(entry?.binaryPath);
		if (!bin) {
			return {
				ok: false,
				executionMode: this.executionMode,
				provider: this.provider,
				engine: this.engineId,
				modelRequested: req.assignment.model,
				effort: req.assignment.effort,
				exitCode: null,
				durationMs: Date.now() - started,
				summary: `${this.engineId} binary not found`,
				stdout: '',
				stderr: `${this.engineId} binary not found`,
				error: `${this.engineId} binary not found`,
			};
		}

		const args = entry?.commandTemplate
			? entry.commandTemplate.map((tok) =>
					tok
						.replace(/\{\{prompt\}\}/g, req.prompt)
						.replace(/\{\{model\}\}/g, req.assignment.model)
						.replace(/\{\{effort\}\}/g, req.assignment.effort)
						.replace(/\{\{cwd\}\}/g, req.cwd),
				)
			: this.defaultArgsBuilder(req);

		const approvedSet = new Set<SensitiveActionKind>(req.approvedActions ?? []);
		const env = {
			...enforcer.buildSanitizedEnv(process.env),
			...enforcer.buildGitPushGuardEnv(approvedSet),
		};
		const isCmd = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(bin);
		const run = await spawnWithTimeout({
			command: bin,
			args,
			cwd: req.cwd,
			env,
			stdinText: entry?.commandTemplate?.some((t) => t.includes('{{prompt}}')) ? undefined : req.prompt,
			timeoutMs: req.timeoutMs,
			shell: isCmd,
			signal: req.signal,
			onSpawn: req.onSpawn,
			onLog: req.onLog,
		});

		const quotaExhausted = detectQuotaError(`${run.stderr}\n${run.stdout}`);
		const ok = run.exitCode === 0 && !run.timedOut && !run.aborted && !quotaExhausted;
		return {
			ok,
			executionMode: this.executionMode,
			provider: this.provider,
			engine: this.engineId,
			modelRequested: req.assignment.model,
			effort: req.assignment.effort,
			exitCode: run.exitCode,
			durationMs: Date.now() - started,
			summary: (run.stdout.trim() || run.stderr.trim() || (ok ? 'Completed' : 'Failed')).slice(0, 4000),
			stdout: run.stdout,
			stderr: run.stderr,
			error: ok ? undefined : run.stderr.trim() || `${this.engineId} exited with code ${run.exitCode}`,
			quotaExhausted,
		};
	}
}

/**
 * Zero-LLM deterministic local execution adapter for build, test, lint, git, and script steps.
 * Enforces PolicyEnforcer shell command rules before spawning anything.
 */
export class DeterministicLocalAdapter implements AgentExecutionAdapter {
	readonly engineId = 'deterministic-local' as const;
	readonly provider = 'local' as const;
	readonly executionMode = 'deterministic' as const;

	async detect(entry?: EngineCatalogEntry): Promise<EngineHealthStatus> {
		return {
			engine: this.engineId,
			provider: this.provider,
			label: entry?.label ?? 'Deterministic Local Runner (Zero-LLM)',
			available: true,
			executionMode: this.executionMode,
			binaryPath: process.execPath,
			version: process.version,
			reason: 'Built-in zero-LLM deterministic runner',
		};
	}

	async execute(
		req: AgentTaskExecutionRequest,
		_policy: AskPolicyConfig,
		enforcer: PolicyEnforcer,
	): Promise<AgentTaskExecutionResult> {
		const started = Date.now();
		const command = (req.command || '').trim();
		if (!command) {
			return {
				ok: true,
				executionMode: this.executionMode,
				provider: this.provider,
				engine: this.engineId,
				modelRequested: 'none',
				modelObserved: 'none',
				effort: 'low',
				exitCode: 0,
				durationMs: Date.now() - started,
				summary: `Deterministic checkpoint completed: ${req.title}`,
				stdout: '',
				stderr: '',
			};
		}

		const approvedSet = new Set<SensitiveActionKind>(req.approvedActions ?? []);
		const evalRes = enforcer.evaluateShellCommand(command, approvedSet, { cwd: req.cwd });
		if (!evalRes.allowed) {
			return {
				ok: false,
				executionMode: this.executionMode,
				provider: this.provider,
				engine: this.engineId,
				modelRequested: 'none',
				effort: 'low',
				exitCode: 126,
				durationMs: Date.now() - started,
				summary: `Blocked by policy: ${evalRes.reason}`,
				stdout: '',
				stderr: evalRes.reason,
				error: evalRes.reason,
			};
		}

		const env = {
			...enforcer.buildSanitizedEnv(process.env),
			...enforcer.buildGitPushGuardEnv(approvedSet),
		};
		const run = await spawnWithTimeout({
			command,
			args: [],
			cwd: req.cwd,
			env,
			timeoutMs: req.timeoutMs,
			shell: true,
			signal: req.signal,
			onSpawn: req.onSpawn,
			onLog: req.onLog,
		});

		const ok = run.exitCode === 0 && !run.timedOut && !run.aborted;
		return {
			ok,
			executionMode: this.executionMode,
			provider: this.provider,
			engine: this.engineId,
			modelRequested: 'none',
			modelObserved: 'none',
			effort: 'low',
			exitCode: run.exitCode,
			durationMs: Date.now() - started,
			summary: (run.stdout.trim() || run.stderr.trim() || (ok ? 'Command succeeded' : 'Command failed')).slice(0, 4000),
			stdout: run.stdout,
			stderr: run.stderr,
			error: ok
				? undefined
				: run.timedOut
					? `Timed out after ${req.timeoutMs}ms`
					: run.stderr.trim() || `Exited with code ${run.exitCode}`,
		};
	}
}

/**
 * Official Google Antigravity CLI (`agy`) headless execution adapter.
 * Verified against `agy` v1.5.28:
 * - Read-only / auditor / reviewer / orchestrator roles run with `--mode plan`
 * - Writable implementer roles run with `--mode accept-edits --sandbox` (blocks unapproved Bash with structured `denied_actions`)
 * - Supports `--output-format json`, `--model`, `--effort`, and `--conversation <id>` resume
 * - Never combines `--disable-slash-commands` with `--mode plan` (which disables plan mode in agy CLI)
 */
export class AntigravityCliAdapter implements AgentExecutionAdapter {
	readonly engineId = 'antigravity-cli' as const;
	readonly provider = 'google' as const;
	readonly executionMode = 'real' as const;

	async detect(entry?: EngineCatalogEntry): Promise<EngineHealthStatus> {
		const bin = resolveAntigravityBinary(entry?.binaryPath);
		if (!bin) {
			return {
				engine: this.engineId,
				provider: this.provider,
				label: entry?.label ?? 'Antigravity CLI (agy)',
				available: false,
				executionMode: this.executionMode,
				reason: 'agy binary not found (PATH, ~/.local/bin/agy, or %LOCALAPPDATA%\\agy\\bin\\agy.exe)',
			};
		}
		const ver = await probeBinaryVersion(bin, ['--version']);
		if (!ver) {
			return {
				engine: this.engineId,
				provider: this.provider,
				label: entry?.label ?? 'Antigravity CLI (agy)',
				available: false,
				executionMode: this.executionMode,
				binaryPath: bin,
				reason: 'agy binary failed --version probe',
			};
		}
		return {
			engine: this.engineId,
			provider: this.provider,
			label: entry?.label ?? 'Antigravity CLI (agy)',
			available: true,
			executionMode: this.executionMode,
			binaryPath: bin,
			version: ver,
			reason: `Ready (agy ${ver})`,
		};
	}

	async execute(
		req: AgentTaskExecutionRequest,
		policy: AskPolicyConfig,
		enforcer: PolicyEnforcer,
	): Promise<AgentTaskExecutionResult> {
		const started = Date.now();
		const entry = policy.engines[this.engineId];
		const bin = resolveAntigravityBinary(entry?.binaryPath);
		if (!bin) {
			return {
				ok: false,
				executionMode: this.executionMode,
				provider: this.provider,
				engine: this.engineId,
				modelRequested: req.assignment.model,
				effort: req.assignment.effort,
				exitCode: null,
				durationMs: Date.now() - started,
				summary: 'Antigravity CLI (agy) binary not found',
				stdout: '',
				stderr: 'agy binary not found',
				error: 'Antigravity CLI (agy) binary not found',
			};
		}

		const approvedSet = new Set<SensitiveActionKind>(req.approvedActions ?? []);
		const isReadOnly =
			entry?.sandboxMode === 'read-only' ||
			req.role === 'auditor' ||
			req.role === 'reviewer' ||
			req.role === 'orchestrator';

		const args: string[] = ['--output-format', 'json'];
		if (isReadOnly) {
			args.push('--mode', 'plan');
		} else {
			args.push('--mode', 'accept-edits', '--sandbox');
		}
		if (req.assignment.model && req.assignment.model !== 'auto') {
			args.push('--model', req.assignment.model);
		}
		if (req.assignment.effort) {
			const mappedEffort = req.assignment.effort === 'xhigh' || req.assignment.effort === 'max' ? 'high' : req.assignment.effort;
			args.push('--effort', mappedEffort);
		}
		if (req.resumeSessionId) {
			args.push('--conversation', req.resumeSessionId);
		}
		// Official headless flag takes the prompt as its value (`--print <prompt>`)
		args.push('--print', req.prompt);

		const env = {
			...enforcer.buildSanitizedEnv(process.env),
			...enforcer.buildGitPushGuardEnv(approvedSet),
		};
		const isCmd = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(bin);
		const run = await spawnWithTimeout({
			command: bin,
			args,
			cwd: req.cwd,
			env,
			timeoutMs: req.timeoutMs,
			shell: isCmd,
			signal: req.signal,
			onSpawn: req.onSpawn,
			onLog: req.onLog,
		});

		let summary = '';
		let sessionId: string | undefined;
		let tokensUsed: number | undefined;
		let jsonError: string | undefined;
		let deniedActions: Array<{ action?: string; display_name?: string }> = [];
		let statusOk = run.exitCode === 0;

		const jsonStart = run.stdout.indexOf('{');
		if (jsonStart >= 0) {
			try {
				const parsed = JSON.parse(run.stdout.slice(jsonStart)) as {
					conversation_id?: string;
					status?: string;
					response?: string;
					structured_output?: unknown;
					error?: string;
					denied_actions?: Array<{ action?: string; display_name?: string }>;
					usage?: { total_tokens?: number; input_tokens?: number; output_tokens?: number };
				};
				if (parsed.conversation_id) {
					sessionId = String(parsed.conversation_id);
				}
				if (parsed.response) {
					summary = redactSecrets(String(parsed.response).trim());
				} else if (parsed.structured_output !== undefined) {
					summary = redactSecrets(JSON.stringify(parsed.structured_output));
				}
				if (parsed.usage) {
					tokensUsed = Number(
						parsed.usage.total_tokens ??
							(parsed.usage.input_tokens ?? 0) + (parsed.usage.output_tokens ?? 0),
					);
				}
				if (parsed.error) {
					jsonError = redactSecrets(String(parsed.error));
				}
				if (Array.isArray(parsed.denied_actions)) {
					deniedActions = parsed.denied_actions;
				}
				if (parsed.status && parsed.status !== 'SUCCESS') {
					statusOk = false;
				}
			} catch {
				summary = redactSecrets(run.stdout.trim().slice(0, 4000));
			}
		} else {
			summary = redactSecrets(run.stdout.trim().slice(0, 4000));
		}

		const deniedNote =
			deniedActions.length > 0
				? `Antigravity sandbox denied actions: ${deniedActions.map((d) => d.display_name || d.action || 'unknown').join(', ')}`
				: undefined;
		const combinedErr = `${jsonError ?? ''}\n${run.stderr}\n${summary}`;
		const quotaExhausted = detectQuotaError(combinedErr);
		const ok = statusOk && !run.timedOut && !run.aborted && !quotaExhausted && !(deniedActions.length > 0 && !summary);

		return {
			ok,
			executionMode: this.executionMode,
			provider: this.provider,
			engine: this.engineId,
			modelRequested: req.assignment.model,
			modelObserved: req.assignment.model !== 'auto' ? req.assignment.model : undefined,
			effort: req.assignment.effort,
			sessionId,
			exitCode: run.exitCode,
			durationMs: Date.now() - started,
			summary: summary || deniedNote || (ok ? 'Completed' : jsonError || run.stderr.trim().slice(0, 1000) || 'Failed'),
			stdout: run.stdout,
			stderr: run.stderr,
			error: ok
				? undefined
				: run.timedOut
					? `Timed out after ${req.timeoutMs}ms`
					: run.aborted
						? 'Aborted'
						: jsonError || deniedNote || run.stderr.trim() || `agy exited with code ${run.exitCode}`,
			quotaExhausted,
			tokensUsed,
		};
	}
}

export class AdapterRegistry {
	private adapters = new Map<string, AgentExecutionAdapter>();

	constructor() {
		this.register(new ClaudeCodeAdapter());
		this.register(new CodexCliAdapter());
		this.register(new AntigravityCliAdapter());
		this.register(
			new GenericCliAdapter(
				'gemini-cli',
				'google',
				process.platform === 'win32' ? ['gemini.exe', 'gemini.cmd'] : ['gemini'],
				(req) => {
					const args = ['-p', req.prompt];
					if (req.assignment.model && req.assignment.model !== 'auto') {
						args.unshift('--model', req.assignment.model);
					}
					return args;
				},
			),
		);
		this.register(
			new GenericCliAdapter(
				'opencode-cli',
				'opencode',
				process.platform === 'win32' ? ['opencode.exe', 'opencode.cmd'] : ['opencode'],
				(req) => {
					const args = ['run', req.prompt];
					if (req.assignment.model && req.assignment.model !== 'auto') {
						args.unshift('--model', req.assignment.model);
					}
					return args;
				},
			),
		);
		this.register(new DeterministicLocalAdapter());
	}

	register(adapter: AgentExecutionAdapter): void {
		this.adapters.set(adapter.engineId, adapter);
	}

	get(engineId: ExecutionEngineId): AgentExecutionAdapter | undefined {
		return this.adapters.get(engineId);
	}

	list(): AgentExecutionAdapter[] {
		return Array.from(this.adapters.values());
	}

	async detectAll(policy: AskPolicyConfig): Promise<EngineHealthStatus[]> {
		const results: EngineHealthStatus[] = [];
		for (const adapter of this.adapters.values()) {
			const entry = policy.engines[adapter.engineId];
			results.push(await adapter.detect(entry));
		}
		return results;
	}

	getSecurityProfiles(): Record<ExecutionEngineId, AdapterSecurityProfile> {
		return ADAPTER_SECURITY_PROFILES;
	}
}
