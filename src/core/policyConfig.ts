import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { cocrutvHomeDir, redactSecrets } from './config';

/**
 * Explicit 7-axis taxonomy required for multi-provider orchestration:
 * 1. Provider        — Vendor / billing / auth boundary
 * 2. Engine          — Execution runtime / CLI agent
 * 3. Model           — Concrete model identifier (never hardcoded to one orchestrator model)
 * 4. EffortLevel     — Reasoning / compute budget tier
 * 5. WorkflowRole    — Functional role inside a mission workflow
 * 6. Session         — Concrete runtime session / thread identity
 * 7. Capability      — Technical capability required or offered
 */
export type OrchestrationProviderId =
	| 'anthropic'
	| 'openai'
	| 'google'
	| 'github'
	| 'opencode'
	| 'direct'
	| 'local'
	| (string & {});

export type ExecutionEngineId =
	| 'claude-code'
	| 'codex-cli'
	| 'gemini-cli'
	| 'opencode-cli'
	| 'generic-cli'
	| 'deterministic-local'
	| 'simulated'
	| (string & {});

export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export type WorkflowRole =
	| 'orchestrator'
	| 'architect'
	| 'implementer'
	| 'reviewer'
	| 'auditor'
	| 'tester'
	| 'integrator'
	| 'researcher';

export type TaskComplexity = 'low' | 'medium' | 'high' | 'critical';

export type AgentCapability =
	| 'code_edit'
	| 'shell_exec'
	| 'reasoning'
	| 'review'
	| 'audit'
	| 'testing'
	| 'git_ops'
	| 'visual_check'
	| 'fast_triage'
	| 'long_context'
	| 'deterministic';

export type SensitiveActionKind =
	| 'git_push'
	| 'merge_to_main'
	| 'release_publish'
	| 'destructive_fs'
	| 'external_network_write'
	| 'install_global'
	| 'schema_migration'
	| 'credential_access'
	| 'scope_expansion'
	| 'custom_gate';

export interface ModelAssignment {
	provider: OrchestrationProviderId;
	engine: ExecutionEngineId;
	/** Model identifier or `'auto'` to select from live discovered/default models for that engine. */
	model: string;
	effort: EffortLevel;
}

export interface EngineCatalogEntry {
	id: ExecutionEngineId;
	provider: OrchestrationProviderId;
	label: string;
	enabled: boolean;
	/** Optional explicit binary path (leave blank to auto-detect). */
	binaryPath?: string;
	/** Optional CLI template for generic/custom engines (`{{prompt}}`, `{{model}}`, `{{effort}}`, `{{cwd}}`). */
	commandTemplate?: string[];
	/** Preferred default model (use `'auto'` to let engine/discovered cache decide; never hardcoded). */
	defaultModel: string;
	defaultEffort: EffortLevel;
	maxConcurrency: number;
	capabilities: AgentCapability[];
	/** Sandbox / permission mode passed to the engine (`read-only`, `workspace-write`, `default`, etc.). */
	sandboxMode?: 'read-only' | 'workspace-write' | 'default';
	/** Allowed tool names enforced at execution time. */
	allowedTools?: string[];
	/** Explicitly forbidden tool names enforced at execution time. */
	disallowedTools?: string[];
}

export interface RoutingRule {
	role: WorkflowRole;
	complexity?: TaskComplexity;
	requiredCapabilities?: AgentCapability[];
	preferred: ModelAssignment;
	fallbacks: ModelAssignment[];
}

export interface ConcurrencyPolicy {
	maxParallelTasks: number;
	perProviderMax: Record<string, number>;
}

export interface RetryAndBudgetPolicy {
	maxTaskRetries: number;
	maxQualificationIterations: number;
	noProgressThreshold: number;
	maxTaskDurationMs: number;
	maxMissionDurationMs: number;
	/** Optional measurable spend ceiling in USD (enforced only when cost is genuinely measurable). */
	maxMeasurableCostUsd: number | null;
	/** Skip providers whose verified quota utilization exceeds this percentage (0-100). */
	quotaExhaustionCutoffPercent: number;
}

export interface GitIsolationPolicy {
	strategy: 'worktree' | 'branch' | 'shared_locked';
	branchPrefix: string;
	integrationBranchPrefix: string;
	worktreeBaseDir: string;
	autoCommitVerifiedTasks: boolean;
	generateStackedPrManifest: boolean;
	/** Hard-enforced guard: NEVER run destructive git resets or touch the user's checked-out branch. */
	forbidDestructiveGit: true;
	forbidUserBranchOverwrite: true;
}

export interface SecurityExecutionPolicy {
	/** Actions that MUST pause execution and obtain explicit human approval before proceeding. */
	humanApprovalActions: SensitiveActionKind[];
	/** Tools globally permitted for agent engines (empty = engine defaults). */
	allowedTools: string[];
	/** Tools globally denied at execution layer (enforced via CLI flags / pre-flight guard). */
	disallowedTools: string[];
	/** Environment variables explicitly permitted to pass to spawned agent subprocesses (secrets excluded by default). */
	envAllowlist: string[];
	/** Extra regex patterns blocked from shell commands executed by agents or qualification runners. */
	blockedCommandPatterns: string[];
	/** Enforce that the auditor role for a task uses a different agent/provider or session from the author. */
	requireIndependentAuditor: boolean;
	/** Reject qualification runs if tests were deleted, skipped, or assertions removed. */
	forbidTestWeakening: boolean;
}

export interface AskPolicyConfig {
	schemaVersion: number;
	activeProfile: string;
	/** Optional path to an external AgentKit-compatible profile pack (never hardcoded to any private org). */
	externalKitPackPath: string;
	engines: Record<string, EngineCatalogEntry>;
	routing: RoutingRule[];
	concurrency: ConcurrencyPolicy;
	budgets: RetryAndBudgetPolicy;
	git: GitIsolationPolicy;
	security: SecurityExecutionPolicy;
}

export type PartialAskPolicyConfig = {
	schemaVersion?: number;
	activeProfile?: string;
	externalKitPackPath?: string;
	engines?: Record<string, Partial<EngineCatalogEntry>>;
	routing?: RoutingRule[];
	concurrency?: Partial<ConcurrencyPolicy>;
	budgets?: Partial<RetryAndBudgetPolicy>;
	git?: Partial<Omit<GitIsolationPolicy, 'forbidDestructiveGit' | 'forbidUserBranchOverwrite'>>;
	security?: Partial<SecurityExecutionPolicy>;
};

export interface PolicyEvaluationResult {
	allowed: boolean;
	requiresApproval: boolean;
	matchedAction?: SensitiveActionKind;
	reason: string;
}

const DEFAULT_SENSITIVE_ENV_REGEX =
	/(?:SECRET|TOKEN|API_KEY|APIKEY|PASSWORD|PASSWD|PRIVATE_KEY|CREDENTIALS|COOKIE|SESSION_ID|AUTH_HEADER|BEARER|PAT|AWS_SECRET|LINEAR_API_KEY|NOTION_API_KEY|GH_TOKEN|GITHUB_TOKEN|DEEPSEEK_API_KEY|MOONSHOT_API_KEY|MINIMAX_API_KEY|GLM_API_KEY|DASHSCOPE_API_KEY)/i;

const DESTRUCTIVE_COMMAND_PATTERNS: Array<{ pattern: RegExp; action: SensitiveActionKind; reason: string }> = [
	{
		pattern: /\bgit\s+reset\s+--hard\b/i,
		action: 'destructive_fs',
		reason: 'Destructive `git reset --hard` is forbidden by ASK policy',
	},
	{
		pattern: /\bgit\s+clean\s+-[a-z]*f/i,
		action: 'destructive_fs',
		reason: 'Destructive `git clean -f` is forbidden by ASK policy',
	},
	{
		pattern: /\bgit\s+push\b[^\n]*(?:--force|-f\b|--force-with-lease)/i,
		action: 'git_push',
		reason: 'Force pushing is blocked and requires explicit human approval',
	},
	{
		pattern: /\bgit\s+push\b/i,
		action: 'git_push',
		reason: 'Pushing to a remote repository requires explicit human approval',
	},
	{
		pattern: /\bgit\s+checkout\s+--\s+\./i,
		action: 'destructive_fs',
		reason: 'Discarding uncommitted working tree changes is forbidden by ASK policy',
	},
	{
		pattern: /\b(?:rm\s+-rf\s+\/|Remove-Item\s+.*-Recurse\s+.*-Force|del\s+\/s\s+\/q)\b/i,
		action: 'destructive_fs',
		reason: 'Recursive forced deletion requires explicit human approval',
	},
	{
		pattern: /\bgh\s+release\s+create\b|\bnpm\s+publish\b|\bvsce\s+publish\b/i,
		action: 'release_publish',
		reason: 'Publishing a release or package requires explicit human approval',
	},
];

export const DEFAULT_ASK_POLICY: AskPolicyConfig = {
	schemaVersion: 2,
	activeProfile: 'standard',
	externalKitPackPath: '',
	engines: {
		'claude-code': {
			id: 'claude-code',
			provider: 'anthropic',
			label: 'Claude Code CLI',
			enabled: true,
			defaultModel: 'auto',
			defaultEffort: 'high',
			maxConcurrency: 2,
			capabilities: ['code_edit', 'shell_exec', 'reasoning', 'review', 'audit', 'testing', 'git_ops', 'long_context'],
			sandboxMode: 'workspace-write',
		},
		'codex-cli': {
			id: 'codex-cli',
			provider: 'openai',
			label: 'OpenAI Codex CLI',
			enabled: true,
			defaultModel: 'auto',
			defaultEffort: 'medium',
			maxConcurrency: 2,
			capabilities: ['code_edit', 'shell_exec', 'reasoning', 'review', 'audit', 'testing', 'git_ops', 'fast_triage'],
			sandboxMode: 'workspace-write',
		},
		'gemini-cli': {
			id: 'gemini-cli',
			provider: 'google',
			label: 'Gemini / Neon CLI',
			enabled: true,
			defaultModel: 'auto',
			defaultEffort: 'high',
			maxConcurrency: 2,
			capabilities: ['code_edit', 'shell_exec', 'reasoning', 'review', 'audit', 'testing', 'long_context'],
			sandboxMode: 'workspace-write',
		},
		'opencode-cli': {
			id: 'opencode-cli',
			provider: 'opencode',
			label: 'OpenCode CLI',
			enabled: true,
			defaultModel: 'auto',
			defaultEffort: 'medium',
			maxConcurrency: 2,
			capabilities: ['code_edit', 'shell_exec', 'testing', 'fast_triage'],
			sandboxMode: 'workspace-write',
		},
		'deterministic-local': {
			id: 'deterministic-local',
			provider: 'local',
			label: 'Deterministic Local Runner (Zero-LLM)',
			enabled: true,
			defaultModel: 'none',
			defaultEffort: 'low',
			maxConcurrency: 4,
			capabilities: ['deterministic', 'shell_exec', 'testing', 'git_ops', 'visual_check'],
			sandboxMode: 'workspace-write',
		},
	},
	// Deliberately model-agnostic defaults (`auto`): NEVER hardcode any specific orchestrator model (e.g. Fable).
	routing: [
		{
			role: 'orchestrator',
			requiredCapabilities: ['reasoning'],
			preferred: { provider: 'anthropic', engine: 'claude-code', model: 'auto', effort: 'high' },
			fallbacks: [
				{ provider: 'openai', engine: 'codex-cli', model: 'auto', effort: 'high' },
				{ provider: 'google', engine: 'gemini-cli', model: 'auto', effort: 'high' },
			],
		},
		{
			role: 'architect',
			requiredCapabilities: ['reasoning', 'long_context'],
			preferred: { provider: 'anthropic', engine: 'claude-code', model: 'auto', effort: 'high' },
			fallbacks: [
				{ provider: 'google', engine: 'gemini-cli', model: 'auto', effort: 'high' },
				{ provider: 'openai', engine: 'codex-cli', model: 'auto', effort: 'high' },
			],
		},
		{
			role: 'implementer',
			complexity: 'high',
			requiredCapabilities: ['code_edit', 'shell_exec'],
			preferred: { provider: 'anthropic', engine: 'claude-code', model: 'auto', effort: 'high' },
			fallbacks: [
				{ provider: 'openai', engine: 'codex-cli', model: 'auto', effort: 'high' },
				{ provider: 'google', engine: 'gemini-cli', model: 'auto', effort: 'high' },
				{ provider: 'opencode', engine: 'opencode-cli', model: 'auto', effort: 'medium' },
			],
		},
		{
			role: 'implementer',
			requiredCapabilities: ['code_edit'],
			preferred: { provider: 'openai', engine: 'codex-cli', model: 'auto', effort: 'medium' },
			fallbacks: [
				{ provider: 'anthropic', engine: 'claude-code', model: 'auto', effort: 'medium' },
				{ provider: 'google', engine: 'gemini-cli', model: 'auto', effort: 'medium' },
				{ provider: 'opencode', engine: 'opencode-cli', model: 'auto', effort: 'medium' },
			],
		},
		{
			role: 'reviewer',
			requiredCapabilities: ['review'],
			preferred: { provider: 'openai', engine: 'codex-cli', model: 'auto', effort: 'high' },
			fallbacks: [
				{ provider: 'anthropic', engine: 'claude-code', model: 'auto', effort: 'high' },
				{ provider: 'google', engine: 'gemini-cli', model: 'auto', effort: 'high' },
			],
		},
		{
			role: 'auditor',
			requiredCapabilities: ['audit'],
			preferred: { provider: 'openai', engine: 'codex-cli', model: 'auto', effort: 'high' },
			fallbacks: [
				{ provider: 'anthropic', engine: 'claude-code', model: 'auto', effort: 'high' },
				{ provider: 'google', engine: 'gemini-cli', model: 'auto', effort: 'high' },
			],
		},
		{
			role: 'tester',
			requiredCapabilities: ['testing'],
			preferred: { provider: 'local', engine: 'deterministic-local', model: 'none', effort: 'low' },
			fallbacks: [
				{ provider: 'openai', engine: 'codex-cli', model: 'auto', effort: 'medium' },
				{ provider: 'anthropic', engine: 'claude-code', model: 'auto', effort: 'medium' },
			],
		},
		{
			role: 'integrator',
			requiredCapabilities: ['git_ops'],
			preferred: { provider: 'local', engine: 'deterministic-local', model: 'none', effort: 'low' },
			fallbacks: [
				{ provider: 'anthropic', engine: 'claude-code', model: 'auto', effort: 'medium' },
			],
		},
		{
			role: 'researcher',
			requiredCapabilities: ['reasoning'],
			preferred: { provider: 'google', engine: 'gemini-cli', model: 'auto', effort: 'medium' },
			fallbacks: [
				{ provider: 'anthropic', engine: 'claude-code', model: 'auto', effort: 'medium' },
				{ provider: 'openai', engine: 'codex-cli', model: 'auto', effort: 'medium' },
			],
		},
	],
	concurrency: {
		maxParallelTasks: 3,
		perProviderMax: {
			anthropic: 2,
			openai: 2,
			google: 2,
			opencode: 2,
			local: 4,
		},
	},
	budgets: {
		maxTaskRetries: 2,
		maxQualificationIterations: 3,
		noProgressThreshold: 2,
		maxTaskDurationMs: 10 * 60 * 1000,
		maxMissionDurationMs: 60 * 60 * 1000,
		maxMeasurableCostUsd: null,
		quotaExhaustionCutoffPercent: 95,
	},
	git: {
		strategy: 'worktree',
		branchPrefix: 'ask/task/',
		integrationBranchPrefix: 'ask/mission/',
		worktreeBaseDir: '.ask-worktrees',
		autoCommitVerifiedTasks: true,
		generateStackedPrManifest: true,
		forbidDestructiveGit: true,
		forbidUserBranchOverwrite: true,
	},
	security: {
		humanApprovalActions: [
			'git_push',
			'merge_to_main',
			'release_publish',
			'destructive_fs',
			'external_network_write',
			'install_global',
			'schema_migration',
			'credential_access',
		],
		allowedTools: [],
		disallowedTools: [],
		envAllowlist: [
			'PATH',
			'PATHEXT',
			'SYSTEMROOT',
			'COMSPEC',
			'WINDIR',
			'TEMP',
			'TMP',
			'HOME',
			'USERPROFILE',
			'HOMEDRIVE',
			'HOMEPATH',
			'APPDATA',
			'LOCALAPPDATA',
			'XDG_CONFIG_HOME',
			'XDG_DATA_HOME',
			'XDG_STATE_HOME',
			'XDG_CACHE_HOME',
			'LANG',
			'LC_ALL',
			'TERM',
			'COLORTERM',
			'NODE_ENV',
			'COCRUTV_HOME',
			'ASK_HOME',
			'CLAUDE_CONFIG_DIR',
			'CODEX_HOME',
		],
		blockedCommandPatterns: [],
		requireIndependentAuditor: true,
		forbidTestWeakening: true,
	},
};

export function globalPolicyConfigPath(homeDir = cocrutvHomeDir()): string {
	return path.join(homeDir, 'ask.config.json');
}

export function projectPolicyConfigPath(workspaceRoot: string): string {
	const dotAsk = path.join(workspaceRoot, '.ask', 'config.json');
	if (fs.existsSync(dotAsk)) {
		return dotAsk;
	}
	const rootFile = path.join(workspaceRoot, 'ask.config.json');
	if (fs.existsSync(rootFile)) {
		return rootFile;
	}
	return dotAsk;
}

function readJsonSafe<T>(filePath: string): T | null {
	try {
		if (!fs.existsSync(filePath)) {
			return null;
		}
		const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
		return parsed && typeof parsed === 'object' ? (parsed as T) : null;
	} catch {
		return null;
	}
}

export function mergeAskPolicy(
	base: AskPolicyConfig,
	override?: PartialAskPolicyConfig | null,
): AskPolicyConfig {
	if (!override) {
		return structuredClone(base);
	}
	const engines: Record<string, EngineCatalogEntry> = {};
	for (const [k, v] of Object.entries(base.engines)) {
		engines[k] = structuredClone(v);
	}
	for (const [k, patch] of Object.entries(override.engines ?? {})) {
		if (engines[k]) {
			engines[k] = {
				...engines[k],
				...patch,
				capabilities: patch.capabilities ?? engines[k].capabilities,
			};
		} else if (patch && patch.provider && patch.label) {
			engines[k] = {
				id: k,
				provider: patch.provider,
				label: patch.label,
				enabled: patch.enabled ?? true,
				binaryPath: patch.binaryPath,
				commandTemplate: patch.commandTemplate,
				defaultModel: patch.defaultModel ?? 'auto',
				defaultEffort: patch.defaultEffort ?? 'medium',
				maxConcurrency: patch.maxConcurrency ?? 1,
				capabilities: patch.capabilities ?? ['code_edit'],
				sandboxMode: patch.sandboxMode ?? 'workspace-write',
				allowedTools: patch.allowedTools,
				disallowedTools: patch.disallowedTools,
			};
		}
	}

	return {
		schemaVersion: override.schemaVersion ?? base.schemaVersion,
		activeProfile: override.activeProfile ?? base.activeProfile,
		externalKitPackPath: override.externalKitPackPath ?? base.externalKitPackPath,
		engines,
		routing: override.routing && override.routing.length > 0 ? structuredClone(override.routing) : structuredClone(base.routing),
		concurrency: {
			maxParallelTasks: Math.max(1, override.concurrency?.maxParallelTasks ?? base.concurrency.maxParallelTasks),
			perProviderMax: {
				...base.concurrency.perProviderMax,
				...(override.concurrency?.perProviderMax ?? {}),
			},
		},
		budgets: {
			...base.budgets,
			...(override.budgets ?? {}),
		},
		git: {
			...base.git,
			...(override.git ?? {}),
			// Hard safety invariants cannot be disabled by project/mission overrides.
			forbidDestructiveGit: true,
			forbidUserBranchOverwrite: true,
		},
		security: {
			...base.security,
			...(override.security ?? {}),
			humanApprovalActions:
				override.security?.humanApprovalActions ?? base.security.humanApprovalActions,
			allowedTools: override.security?.allowedTools ?? base.security.allowedTools,
			disallowedTools: Array.from(
				new Set([...base.security.disallowedTools, ...(override.security?.disallowedTools ?? [])]),
			),
			envAllowlist: override.security?.envAllowlist ?? base.security.envAllowlist,
			blockedCommandPatterns: Array.from(
				new Set([
					...base.security.blockedCommandPatterns,
					...(override.security?.blockedCommandPatterns ?? []),
				]),
			),
		},
	};
}

/**
 * Loads effective configuration using strict 3-layer precedence:
 * Defaults -> Global (~/.cocrutv/ask.config.json) -> Project (<repo>/.ask/config.json) -> Mission override.
 */
export function loadEffectivePolicy(options: {
	workspaceRoot?: string;
	homeDir?: string;
	missionOverride?: PartialAskPolicyConfig | null;
} = {}): AskPolicyConfig {
	const globalCfg = readJsonSafe<PartialAskPolicyConfig>(globalPolicyConfigPath(options.homeDir));
	const projectCfg = options.workspaceRoot
		? readJsonSafe<PartialAskPolicyConfig>(projectPolicyConfigPath(options.workspaceRoot))
		: null;

	const withGlobal = mergeAskPolicy(DEFAULT_ASK_POLICY, globalCfg);
	const withProject = mergeAskPolicy(withGlobal, projectCfg);
	return mergeAskPolicy(withProject, options.missionOverride);
}

export function savePolicyConfig(
	targetPath: string,
	patch: PartialAskPolicyConfig,
): AskPolicyConfig {
	fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
	const existing = readJsonSafe<PartialAskPolicyConfig>(targetPath);
	const base = mergeAskPolicy(DEFAULT_ASK_POLICY, existing);
	const merged = mergeAskPolicy(base, patch);
	const tmp = `${targetPath}.tmp-${process.pid}`;
	fs.writeFileSync(tmp, JSON.stringify(merged, null, 2) + '\n', { encoding: 'utf-8', mode: 0o600 });
	fs.renameSync(tmp, targetPath);
	try {
		fs.chmodSync(targetPath, 0o600);
	} catch {
		/* non-POSIX */
	}
	return merged;
}

export function validatePolicyConfig(cfg: AskPolicyConfig): { valid: boolean; errors: string[] } {
	const errors: string[] = [];
	if (cfg.concurrency.maxParallelTasks < 1 || cfg.concurrency.maxParallelTasks > 32) {
		errors.push('concurrency.maxParallelTasks must be between 1 and 32');
	}
	if (cfg.budgets.maxTaskRetries < 0 || cfg.budgets.maxTaskRetries > 20) {
		errors.push('budgets.maxTaskRetries must be between 0 and 20');
	}
	if (cfg.budgets.maxQualificationIterations < 1 || cfg.budgets.maxQualificationIterations > 20) {
		errors.push('budgets.maxQualificationIterations must be between 1 and 20');
	}
	if (cfg.budgets.quotaExhaustionCutoffPercent < 50 || cfg.budgets.quotaExhaustionCutoffPercent > 100) {
		errors.push('budgets.quotaExhaustionCutoffPercent must be between 50 and 100');
	}
	if (cfg.routing.length === 0) {
		errors.push('routing must define at least one rule');
	}
	for (const rule of cfg.routing) {
		if (!rule.preferred?.engine || !rule.preferred?.provider) {
			errors.push(`routing rule for role '${rule.role}' is missing preferred provider/engine`);
		}
	}
	return { valid: errors.length === 0, errors };
}

/**
 * Runtime security & execution policy enforcer.
 * Sensitive actions and secret boundaries are enforced here in code—never left to prompt instructions alone.
 */
export class PolicyEnforcer {
	constructor(private readonly policy: AskPolicyConfig) {}

	/** Checks whether a requested action kind requires explicit human approval. */
	evaluateAction(
		action: SensitiveActionKind,
		approvedActions: Set<SensitiveActionKind> = new Set(),
	): PolicyEvaluationResult {
		if (approvedActions.has(action)) {
			return {
				allowed: true,
				requiresApproval: false,
				matchedAction: action,
				reason: `Action '${action}' explicitly approved by human arbitration`,
			};
		}
		if (this.policy.security.humanApprovalActions.includes(action)) {
			return {
				allowed: false,
				requiresApproval: true,
				matchedAction: action,
				reason: `Action '${action}' requires explicit human approval under active security policy`,
			};
		}
		return {
			allowed: true,
			requiresApproval: false,
			matchedAction: action,
			reason: `Action '${action}' allowed by policy`,
		};
	}

	/** Inspects a shell command before execution to block destructive ops or gate sensitive ops. */
	evaluateShellCommand(
		command: string,
		approvedActions: Set<SensitiveActionKind> = new Set(),
	): PolicyEvaluationResult {
		const trimmed = command.trim();
		if (!trimmed) {
			return { allowed: false, requiresApproval: false, reason: 'Empty command rejected' };
		}

		// Hard blocks on destructive Git when policy enforces forbidDestructiveGit
		if (this.policy.git.forbidDestructiveGit) {
			if (/\bgit\s+reset\s+--hard\b/i.test(trimmed) || /\bgit\s+clean\s+-[a-z]*f/i.test(trimmed)) {
				return {
					allowed: false,
					requiresApproval: false,
					matchedAction: 'destructive_fs',
					reason: 'Hard policy block: destructive git reset/clean is strictly forbidden',
				};
			}
		}

		for (const rule of DESTRUCTIVE_COMMAND_PATTERNS) {
			if (rule.pattern.test(trimmed)) {
				const evalRes = this.evaluateAction(rule.action, approvedActions);
				if (!evalRes.allowed) {
					return {
						allowed: false,
						requiresApproval: evalRes.requiresApproval,
						matchedAction: rule.action,
						reason: rule.reason,
					};
				}
			}
		}

		for (const rawPat of this.policy.security.blockedCommandPatterns) {
			try {
				if (new RegExp(rawPat, 'i').test(trimmed)) {
					return {
						allowed: false,
						requiresApproval: true,
						matchedAction: 'custom_gate',
						reason: `Command matched blocked policy pattern: ${rawPat}`,
					};
				}
			} catch {
				/* ignore malformed custom regex */
			}
		}

		return { allowed: true, requiresApproval: false, reason: 'Command permitted' };
	}

	/**
	 * Builds a sanitized environment map for spawned agent processes:
	 * strips secrets by default while preserving essential OS & CLI runtime variables.
	 */
	buildSanitizedEnv(
		baseEnv: NodeJS.ProcessEnv = process.env,
		extraAllowedKeys: string[] = [],
	): Record<string, string> {
		const allow = new Set([
			...this.policy.security.envAllowlist.map((k) => k.toUpperCase()),
			...extraAllowedKeys.map((k) => k.toUpperCase()),
		]);
		const out: Record<string, string> = {};
		for (const [key, val] of Object.entries(baseEnv)) {
			if (val === undefined) {
				continue;
			}
			const upper = key.toUpperCase();
			if (allow.has(upper)) {
				out[key] = val;
				continue;
			}
			if (DEFAULT_SENSITIVE_ENV_REGEX.test(key) || upper === 'NODE_TEST_CONTEXT') {
				continue;
			}
			// Keep harmless non-secret runtime vars (e.g. NVM, PYTHON, GIT, VSCODE) while dropping anything secret-like
			if (/^(?:GIT_|PYTHON|NODE_|NPM_|UV_|CARGO_|GOPATH|JAVA_HOME|OS|PROCESSOR_|NUMBER_OF_|USER|LOGNAME|SHELL|PWD|TMPDIR)/i.test(key)) {
				out[key] = val;
			}
		}
		return out;
	}

	/**
	 * Verifies that every file modified by a task falls inside its reserved writeScopes
	 * (when writeScopes are specified).
	 */
	verifyWriteScopes(
		modifiedFiles: string[],
		writeScopes: string[],
	): { ok: boolean; violations: string[] } {
		if (!writeScopes || writeScopes.length === 0) {
			return { ok: true, violations: [] };
		}
		const normScopes = writeScopes.map((s) =>
			s.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase(),
		);
		const violations: string[] = [];
		for (const file of modifiedFiles) {
			const normFile = file.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
			const matched = normScopes.some((scope) => {
				if (scope === '*' || scope === '**' || scope === '.') {
					return true;
				}
				if (scope.endsWith('/**')) {
					const prefix = scope.slice(0, -3);
					return normFile === prefix || normFile.startsWith(prefix + '/');
				}
				if (scope.endsWith('/*')) {
					const prefix = scope.slice(0, -2);
					return normFile.startsWith(prefix + '/') && !normFile.slice(prefix.length + 1).includes('/');
				}
				return normFile === scope || normFile.startsWith(scope + '/');
			});
			if (!matched) {
				violations.push(file);
			}
		}
		return { ok: violations.length === 0, violations };
	}

	/** Redacts secrets from any outbound report, prompt handoff, or artifact text. */
	sanitizeText(text: string): string {
		return redactSecrets(text);
	}
}

/**
 * Selects the ordered candidate chain (preferred + fallbacks) for a task role/complexity/capabilities,
 * filtering disabled engines, missing capabilities, exhausted providers, and excluded engines.
 */
export function resolveAssignmentCandidates(params: {
	policy: AskPolicyConfig;
	role: WorkflowRole;
	complexity: TaskComplexity;
	requiredCapabilities?: AgentCapability[];
	override?: Partial<ModelAssignment>;
	excludeEngines?: Set<string>;
	excludeProviders?: Set<string>;
	providerQuotaPercent?: Record<string, number | null>;
}): ModelAssignment[] {
	const {
		policy,
		role,
		complexity,
		requiredCapabilities = [],
		override,
		excludeEngines = new Set(),
		excludeProviders = new Set(),
		providerQuotaPercent = {},
	} = params;

	const matchingRule =
		policy.routing.find((r) => r.role === role && r.complexity === complexity) ??
		policy.routing.find((r) => r.role === role && !r.complexity) ??
		policy.routing[0];

	const rawChain: ModelAssignment[] = [];
	if (override?.engine || override?.provider) {
		const engineEntry = override.engine
			? policy.engines[override.engine]
			: Object.values(policy.engines).find((e) => e.provider === override.provider && e.enabled);
		rawChain.push({
			provider: override.provider ?? engineEntry?.provider ?? matchingRule.preferred.provider,
			engine: override.engine ?? engineEntry?.id ?? matchingRule.preferred.engine,
			model: override.model ?? engineEntry?.defaultModel ?? matchingRule.preferred.model,
			effort: override.effort ?? engineEntry?.defaultEffort ?? matchingRule.preferred.effort,
		});
	}
	if (matchingRule) {
		rawChain.push(matchingRule.preferred, ...matchingRule.fallbacks);
	}

	const seen = new Set<string>();
	const filtered: ModelAssignment[] = [];
	const reqCaps = new Set([...(matchingRule?.requiredCapabilities ?? []), ...requiredCapabilities]);

	for (const candidate of rawChain) {
		const key = `${candidate.provider}:${candidate.engine}:${candidate.model}:${candidate.effort}`;
		if (seen.has(key)) {
			continue;
		}
		seen.add(key);

		if (excludeEngines.has(candidate.engine) || excludeProviders.has(candidate.provider)) {
			continue;
		}
		const engine = policy.engines[candidate.engine];
		if (engine && !engine.enabled) {
			continue;
		}
		if (engine && reqCaps.size > 0) {
			const hasAll = Array.from(reqCaps).every((cap) => engine.capabilities.includes(cap));
			if (!hasAll) {
				continue;
			}
		}
		const verifiedPct = providerQuotaPercent[candidate.provider];
		if (
			typeof verifiedPct === 'number' &&
			verifiedPct >= policy.budgets.quotaExhaustionCutoffPercent
		) {
			continue;
		}
		filtered.push(candidate);
	}

	return filtered;
}

export function normalizeLegacyConfigToPolicy(legacyConfigPath: string, targetPolicyPath: string): {
	migrated: boolean;
	reason: string;
} {
	if (fs.existsSync(targetPolicyPath)) {
		return { migrated: false, reason: 'ask.config.json already exists; preserved without overwrite' };
	}
	const legacy = readJsonSafe<Record<string, unknown>>(legacyConfigPath);
	const patch: PartialAskPolicyConfig = {};
	if (legacy && typeof legacy.codexPath === 'string' && legacy.codexPath.trim()) {
		patch.engines = {
			'codex-cli': {
				binaryPath: legacy.codexPath.trim(),
			},
		};
	}
	savePolicyConfig(targetPolicyPath, patch);
	return {
		migrated: true,
		reason: legacy
			? `Migrated legacy settings from ${legacyConfigPath} to ${targetPolicyPath}`
			: `Initialized default policy configuration at ${targetPolicyPath}`,
	};
}

export function getHomeDirSafe(): string {
	return os.homedir();
}
