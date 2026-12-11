import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { execFile, spawn } from 'child_process';
import { resolveCodexBinary } from '../providers/codex';
import { resolveAntigravityBinary } from '../providers/antigravity';
import { askHomeDir, stopLegacyDaemonIfRunning } from './config';
import type { CocrutvCore } from './daemon';
import { checkInstallationCompatibility, getStableBinDir } from './kitManager';

export type IntegrationScope = 'workspace' | 'global';
export type IntegrationTarget = 'claude-hooks' | 'claude-mcp' | 'codex-hooks' | 'codex-mcp';

export interface IntegrationOptions {
	scope: IntegrationScope;
	workspaceRoot?: string;
	claudeDir?: string;
	claudeJsonPath?: string;
	codexDir?: string;
	cliScriptPath?: string;
	mcpScriptPath?: string;
	/** Optional subset of integrations to configure (default: all four). */
	targets?: IntegrationTarget[];
	/** Prefer stable installed launchers in `~/.ask/bin/` when available (default: true when no explicit script path is provided). */
	preferStableLaunchers?: boolean;
}

export interface IntegrationFilePlan {
	label: string;
	targetPath: string;
	format: 'json' | 'toml';
	existed: boolean;
	changed: boolean;
	beforeContent: string;
	afterContent: string;
	diffPreview: string;
}

export interface IntegrationPlan {
	scope: IntegrationScope;
	workspaceRoot: string;
	cliScriptPath: string;
	mcpScriptPath: string;
	files: IntegrationFilePlan[];
}

export interface BackupFileEntry {
	label: string;
	targetPath: string;
	existed: boolean;
	backupRelativePath?: string;
}

export interface BackupManifest {
	backupId: string;
	scope: IntegrationScope;
	workspaceRoot: string;
	createdAt: number;
	rolledBackAt?: number;
	files: BackupFileEntry[];
}

export interface ApplyIntegrationResult {
	backupId: string | null;
	backupDir: string | null;
	appliedFiles: string[];
	skippedFiles: string[];
}

export interface RollbackResult {
	backupId: string;
	restoredFiles: string[];
	removedFiles: string[];
}

export interface DaemonRuntimeInfo {
	pid: number;
	host: string;
	port: number;
	startedAt: number;
	logPath: string;
}

export interface DaemonProcessStatus {
	running: boolean;
	healthy: boolean;
	pid?: number;
	host?: string;
	port?: number;
	startedAt?: number;
	logPath?: string;
	url?: string;
	listeningUrls?: string[];
	activeMissions?: number;
	version?: string;
}

export interface DoctorCheckItem {
	id: string;
	label: string;
	status: 'pass' | 'warn' | 'fail' | 'info';
	detail: string;
}

export interface DoctorReport {
	timestamp: number;
	nodeVersion: string;
	askVersion: string;
	askHome: string;
	/** @deprecated Legacy alias of `askVersion`. */
	cocrutvVersion: string;
	/** @deprecated Legacy alias of `askHome`. */
	cocrutvHome: string;
	workspaceRoot: string;
	daemon: DaemonProcessStatus;
	lanAddresses: Array<{ name: string; address: string }>;
	availableBackups: Array<{ backupId: string; scope: IntegrationScope; createdAt: number; rolledBackAt?: number }>;
	checks: DoctorCheckItem[];
}

export const ASK_HOOK_MATCHER =
	'Write|Edit|MultiEdit|NotebookEdit|apply_patch|patch|write_file|edit_file|create_file';
/** @deprecated Legacy alias of `ASK_HOOK_MATCHER`. */
export const COCRUTV_HOOK_MATCHER = ASK_HOOK_MATCHER;

const TOML_BEGIN_MARKER = '# BEGIN ASK MCP';
const TOML_END_MARKER = '# END ASK MCP';
const LEGACY_TOML_BEGIN_MARKER = '# BEGIN COCRUTV MCP';
const LEGACY_TOML_END_MARKER = '# END COCRUTV MCP';

export function getAskHomeDir(): string {
	return askHomeDir();
}

/** @deprecated Use `getAskHomeDir()` / `askHomeDir()`. */
export function getCocrutvHomeDir(): string {
	return askHomeDir();
}

export function getDefaultBackupRoot(): string {
	return path.join(askHomeDir(), 'backups');
}

function toForwardSlashes(p: string): string {
	return p.replace(/\\/g, '/');
}

export function resolveDistScripts(
	explicitCli?: string,
	explicitMcp?: string,
	preferStableLaunchers = false,
): { cliScriptPath: string; mcpScriptPath: string } {
	const stableBin = getStableBinDir();
	const stableCliCjs = path.join(stableBin, 'ask.cjs');
	const stableMcpCjs = path.join(stableBin, 'ask-mcp.cjs');

	const cliCandidates = [
		explicitCli,
		...(preferStableLaunchers ? [stableCliCjs] : []),
		path.resolve(__dirname, 'cli.js'),
		path.resolve(__dirname, '..', '..', 'dist', 'cli.js'),
		path.resolve(__dirname, '..', 'dist', 'cli.js'),
		path.resolve(process.cwd(), 'dist', 'cli.js'),
		stableCliCjs,
	].filter((c): c is string => Boolean(c));

	const mcpCandidates = [
		explicitMcp,
		...(preferStableLaunchers ? [stableMcpCjs] : []),
		path.resolve(__dirname, 'mcp-server.js'),
		path.resolve(__dirname, '..', '..', 'dist', 'mcp-server.js'),
		path.resolve(__dirname, '..', 'dist', 'mcp-server.js'),
		path.resolve(process.cwd(), 'dist', 'mcp-server.js'),
		stableMcpCjs,
	].filter((c): c is string => Boolean(c));

	const cliScriptPath = cliCandidates.find((p) => fs.existsSync(p)) ?? cliCandidates[0];
	const mcpScriptPath = mcpCandidates.find((p) => fs.existsSync(p)) ?? mcpCandidates[0];
	return { cliScriptPath, mcpScriptPath };
}

/**
 * Extracts target file paths from Claude Code and Codex hook JSON inputs,
 * including single-file tools (Write, Edit, NotebookEdit, write_file, edit_file),
 * MultiEdit arrays, and Codex `apply_patch` payloads.
 */
export function extractTargetPathsFromHookInput(
	toolName: string,
	toolInput: Record<string, unknown>,
	hookJson: Record<string, unknown> = {},
): string[] {
	const found: string[] = [];
	const pushPath = (val: unknown) => {
		if (typeof val !== 'string') {
			return;
		}
		const trimmed = val.trim();
		if (!trimmed || trimmed === '/dev/null') {
			return;
		}
		if (!found.includes(trimmed)) {
			found.push(trimmed);
		}
	};

	pushPath(toolInput.file_path);
	pushPath(toolInput.path);
	pushPath(toolInput.notebook_path);
	pushPath(toolInput.target_file);

	if (Array.isArray(toolInput.edits)) {
		for (const item of toolInput.edits) {
			if (item && typeof item === 'object') {
				const rec = item as Record<string, unknown>;
				pushPath(rec.file_path);
				pushPath(rec.path);
				pushPath(rec.target_file);
			}
		}
	}

	if (Array.isArray(toolInput.files)) {
		for (const item of toolInput.files) {
			if (typeof item === 'string') {
				pushPath(item);
			} else if (item && typeof item === 'object') {
				const rec = item as Record<string, unknown>;
				pushPath(rec.file_path);
				pushPath(rec.path);
				pushPath(rec.target_file);
			}
		}
	}

	const rawToolInput = hookJson.tool_input ?? hookJson.input;
	const patchCandidates = [
		toolInput.patch,
		toolInput.input,
		toolInput.diff,
		typeof rawToolInput === 'string' ? rawToolInput : undefined,
		hookJson.patch,
	];

	for (const candidate of patchCandidates) {
		if (typeof candidate !== 'string' || !candidate.trim()) {
			continue;
		}
		const lines = candidate.split(/\r?\n/);
		for (const line of lines) {
			const codexPatchMatch = line.match(/^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)$/);
			if (codexPatchMatch) {
				pushPath(codexPatchMatch[1]);
				continue;
			}
			const codexMoveMatch = line.match(/^\*\*\*\s+Move to:\s*(.+)$/);
			if (codexMoveMatch) {
				pushPath(codexMoveMatch[1]);
				continue;
			}
			const unifiedMatch = line.match(/^(?:\+\+\+|---)\s+(?:a|b)\/(.+)$/);
			if (unifiedMatch) {
				pushPath(unifiedMatch[1]);
				continue;
			}
			const gitDiffMatch = line.match(/^diff --git a\/(.+?)\s+b\/(.+)$/);
			if (gitDiffMatch) {
				pushPath(gitDiffMatch[1]);
				pushPath(gitDiffMatch[2]);
			}
		}
	}

	if (found.length === 0 && toolName.toLowerCase() === 'apply_patch' && typeof toolInput.command === 'string') {
		const cmdMatch = toolInput.command.match(/\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*([^\r\n]+)/g);
		if (cmdMatch) {
			for (const hit of cmdMatch) {
				pushPath(hit.replace(/^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*/, ''));
			}
		}
	}

	return found;
}

function readJsonOrEmpty(filePath: string): { existed: boolean; raw: string; obj: Record<string, unknown> } {
	if (!fs.existsSync(filePath)) {
		return { existed: false, raw: '', obj: {} };
	}
	const raw = fs.readFileSync(filePath, 'utf-8');
	if (!raw.trim()) {
		return { existed: true, raw, obj: {} };
	}
	try {
		const parsed = JSON.parse(raw);
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
			throw new Error(`Expected JSON object in ${filePath}`);
		}
		return { existed: true, raw, obj: parsed as Record<string, unknown> };
	} catch (err) {
		throw new Error(
			`Refusing to overwrite malformed JSON at ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
}

type CocrutvHookSubcommand = 'pre-tool' | 'post-tool' | 'stop' | 'notification';

function isCocrutvHookEntry(entry: unknown, hookSubcommand: CocrutvHookSubcommand): boolean {
	if (!entry || typeof entry !== 'object') {
		return false;
	}
	const rec = entry as Record<string, unknown>;
	const hooks = Array.isArray(rec.hooks) ? rec.hooks : [];
	return hooks.some((h) => {
		if (!h || typeof h !== 'object') {
			return false;
		}
		const cmd = String((h as Record<string, unknown>).command || '').toLowerCase();
		return cmd.includes('hooks') && cmd.includes(hookSubcommand) && (cmd.includes('ask') || cmd.includes('cocrutv') || cmd.includes('cli.js'));
	});
}

function mergeHookEventList(
	existingList: unknown,
	hookSubcommand: CocrutvHookSubcommand,
	command: string,
	matcher?: string,
): unknown[] {
	const preserved = Array.isArray(existingList)
		? existingList.filter((item) => !isCocrutvHookEntry(item, hookSubcommand))
		: [];
	preserved.push(
		matcher
			? {
					matcher,
					hooks: [{ type: 'command', command }],
				}
			: {
					hooks: [{ type: 'command', command }],
				},
	);
	return preserved;
}

function mergeHooksFile(
	existingObj: Record<string, unknown>,
	cliScriptPath: string,
): Record<string, unknown> {
	const existingHooks =
		existingObj.hooks && typeof existingObj.hooks === 'object' && !Array.isArray(existingObj.hooks)
			? { ...(existingObj.hooks as Record<string, unknown>) }
			: {};
	const cliCmdPath = toForwardSlashes(cliScriptPath);
	const preCommand = `node "${cliCmdPath}" hooks pre-tool`;
	const postCommand = `node "${cliCmdPath}" hooks post-tool`;
	const stopCommand = `node "${cliCmdPath}" hooks stop`;
	const notificationCommand = `node "${cliCmdPath}" hooks notification`;

	existingHooks.PreToolUse = mergeHookEventList(
		existingHooks.PreToolUse,
		'pre-tool',
		preCommand,
		COCRUTV_HOOK_MATCHER,
	);
	existingHooks.PostToolUse = mergeHookEventList(
		existingHooks.PostToolUse,
		'post-tool',
		postCommand,
		COCRUTV_HOOK_MATCHER,
	);
	existingHooks.Stop = mergeHookEventList(existingHooks.Stop, 'stop', stopCommand);
	existingHooks.Notification = mergeHookEventList(
		existingHooks.Notification,
		'notification',
		notificationCommand,
	);

	return {
		...existingObj,
		hooks: existingHooks,
	};
}

function mergeMcpJson(
	existingObj: Record<string, unknown>,
	mcpScriptPath: string,
): Record<string, unknown> {
	const existingServers =
		existingObj.mcpServers &&
		typeof existingObj.mcpServers === 'object' &&
		!Array.isArray(existingObj.mcpServers)
			? { ...(existingObj.mcpServers as Record<string, unknown>) }
			: {};

	// Upgrade legacy `cocrutv` entry cleanly to canonical `ask`
	if ('cocrutv' in existingServers) {
		delete existingServers.cocrutv;
	}
	existingServers.ask = {
		command: 'node',
		args: [toForwardSlashes(mcpScriptPath)],
	};

	return {
		...existingObj,
		mcpServers: existingServers,
	};
}

function mergeCodexToml(existingRaw: string, mcpScriptPath: string): string {
	const tomlBlock = [
		TOML_BEGIN_MARKER,
		'[mcp_servers.ask]',
		'command = "node"',
		`args = ["${toForwardSlashes(mcpScriptPath)}"]`,
		'startup_timeout_sec = 15',
		TOML_END_MARKER,
	].join('\n');

	const fencedPattern = new RegExp(
		`${TOML_BEGIN_MARKER}[\\s\\S]*?${TOML_END_MARKER}\\r?\\n?`,
		'm',
	);
	if (fencedPattern.test(existingRaw)) {
		return existingRaw.replace(fencedPattern, `${tomlBlock}\n`);
	}

	// Seamlessly upgrade legacy COCRUTV fenced or bare MCP blocks
	const legacyFencedPattern = new RegExp(
		`${LEGACY_TOML_BEGIN_MARKER}[\\s\\S]*?${LEGACY_TOML_END_MARKER}\\r?\\n?`,
		'm',
	);
	if (legacyFencedPattern.test(existingRaw)) {
		return existingRaw.replace(legacyFencedPattern, `${tomlBlock}\n`);
	}

	const bareAskPattern = /^\[mcp_servers\.ask\][\r\n]+(?:(?!^\[)[^\r\n]*[\r\n]*)*/m;
	if (bareAskPattern.test(existingRaw)) {
		return existingRaw.replace(bareAskPattern, `${tomlBlock}\n`);
	}

	const bareLegacyPattern = /^\[mcp_servers\.cocrutv\][\r\n]+(?:(?!^\[)[^\r\n]*[\r\n]*)*/m;
	if (bareLegacyPattern.test(existingRaw)) {
		return existingRaw.replace(bareLegacyPattern, `${tomlBlock}\n`);
	}

	if (!existingRaw.trim()) {
		return `${tomlBlock}\n`;
	}
	const trailing = existingRaw.endsWith('\n') ? '' : '\n';
	return `${existingRaw}${trailing}\n${tomlBlock}\n`;
}

function buildUnifiedDiffPreview(filePath: string, before: string, after: string): string {
	if (before === after) {
		return `=== ${filePath} (unchanged) ===`;
	}
	const beforeLines = before ? before.replace(/\r?\n$/, '').split(/\r?\n/) : [];
	const afterLines = after ? after.replace(/\r?\n$/, '').split(/\r?\n/) : [];
	const out: string[] = [`--- a/${filePath}`, `+++ b/${filePath}`];

	let prefix = 0;
	while (
		prefix < beforeLines.length &&
		prefix < afterLines.length &&
		beforeLines[prefix] === afterLines[prefix]
	) {
		prefix++;
	}

	let suffix = 0;
	while (
		suffix < beforeLines.length - prefix &&
		suffix < afterLines.length - prefix &&
		beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
	) {
		suffix++;
	}

	const ctxStart = Math.max(0, prefix - 2);
	const beforeEnd = beforeLines.length - suffix;
	const afterEnd = afterLines.length - suffix;
	const ctxAfterEnd = Math.min(afterLines.length, afterEnd + 2);

	for (let i = ctxStart; i < prefix; i++) {
		out.push(`  ${afterLines[i]}`);
	}
	for (let i = prefix; i < beforeEnd; i++) {
		out.push(`- ${beforeLines[i]}`);
	}
	for (let i = prefix; i < afterEnd; i++) {
		out.push(`+ ${afterLines[i]}`);
	}
	for (let i = afterEnd; i < ctxAfterEnd; i++) {
		out.push(`  ${afterLines[i]}`);
	}
	return out.join('\n');
}

export function planIntegration(options: IntegrationOptions): IntegrationPlan {
	const workspaceRoot = path.resolve(options.workspaceRoot || process.cwd());
	const useStable =
		options.preferStableLaunchers !== undefined
			? options.preferStableLaunchers
			: !options.cliScriptPath && !options.mcpScriptPath;
	const { cliScriptPath, mcpScriptPath } = resolveDistScripts(
		options.cliScriptPath,
		options.mcpScriptPath,
		useStable,
	);
	const claudeDir = options.claudeDir || path.join(os.homedir(), '.claude');
	const claudeJsonPath = options.claudeJsonPath || path.join(os.homedir(), '.claude.json');
	const codexDir = options.codexDir || path.join(os.homedir(), '.codex');

	const enabledTargets = new Set<IntegrationTarget>(
		options.targets && options.targets.length > 0
			? options.targets
			: ['claude-hooks', 'claude-mcp', 'codex-hooks', 'codex-mcp'],
	);

	const targets =
		options.scope === 'global'
			? {
					claudeHooksPath: path.join(claudeDir, 'settings.json'),
					claudeMcpPath: claudeJsonPath,
					codexHooksPath: path.join(codexDir, 'hooks.json'),
					codexConfigPath: path.join(codexDir, 'config.toml'),
				}
			: {
					claudeHooksPath: path.join(workspaceRoot, '.claude', 'settings.json'),
					claudeMcpPath: path.join(workspaceRoot, '.mcp.json'),
					codexHooksPath: path.join(workspaceRoot, '.codex', 'hooks.json'),
					codexConfigPath: path.join(workspaceRoot, '.codex', 'config.toml'),
				};

	const files: IntegrationFilePlan[] = [];

	// 1. Claude Code Hooks (settings.json)
	if (enabledTargets.has('claude-hooks')) {
		const claudeHooksState = readJsonOrEmpty(targets.claudeHooksPath);
		const mergedClaudeHooks = mergeHooksFile(claudeHooksState.obj, cliScriptPath);
		const claudeHooksAfter = `${JSON.stringify(mergedClaudeHooks, null, 2)}\n`;
		files.push({
			label: 'Claude Code Hooks',
			targetPath: targets.claudeHooksPath,
			format: 'json',
			existed: claudeHooksState.existed,
			changed: claudeHooksState.raw !== claudeHooksAfter,
			beforeContent: claudeHooksState.raw,
			afterContent: claudeHooksAfter,
			diffPreview: buildUnifiedDiffPreview(targets.claudeHooksPath, claudeHooksState.raw, claudeHooksAfter),
		});
	}

	// 2. Claude Code MCP (.mcp.json or ~/.claude.json)
	if (enabledTargets.has('claude-mcp')) {
		const claudeMcpState = readJsonOrEmpty(targets.claudeMcpPath);
		const mergedClaudeMcp = mergeMcpJson(claudeMcpState.obj, mcpScriptPath);
		const claudeMcpAfter = `${JSON.stringify(mergedClaudeMcp, null, 2)}\n`;
		files.push({
			label: 'Claude Code MCP',
			targetPath: targets.claudeMcpPath,
			format: 'json',
			existed: claudeMcpState.existed,
			changed: claudeMcpState.raw !== claudeMcpAfter,
			beforeContent: claudeMcpState.raw,
			afterContent: claudeMcpAfter,
			diffPreview: buildUnifiedDiffPreview(targets.claudeMcpPath, claudeMcpState.raw, claudeMcpAfter),
		});
	}

	// 3. Codex Hooks (hooks.json)
	if (enabledTargets.has('codex-hooks')) {
		const codexHooksState = readJsonOrEmpty(targets.codexHooksPath);
		const mergedCodexHooks = mergeHooksFile(codexHooksState.obj, cliScriptPath);
		const codexHooksAfter = `${JSON.stringify(mergedCodexHooks, null, 2)}\n`;
		files.push({
			label: 'Codex CLI Hooks',
			targetPath: targets.codexHooksPath,
			format: 'json',
			existed: codexHooksState.existed,
			changed: codexHooksState.raw !== codexHooksAfter,
			beforeContent: codexHooksState.raw,
			afterContent: codexHooksAfter,
			diffPreview: buildUnifiedDiffPreview(targets.codexHooksPath, codexHooksState.raw, codexHooksAfter),
		});
	}

	// 4. Codex MCP (config.toml)
	if (enabledTargets.has('codex-mcp')) {
		const codexTomlExisted = fs.existsSync(targets.codexConfigPath);
		const codexTomlBefore = codexTomlExisted ? fs.readFileSync(targets.codexConfigPath, 'utf-8') : '';
		const codexTomlAfter = mergeCodexToml(codexTomlBefore, mcpScriptPath);
		files.push({
			label: 'Codex CLI MCP',
			targetPath: targets.codexConfigPath,
			format: 'toml',
			existed: codexTomlExisted,
			changed: codexTomlBefore !== codexTomlAfter,
			beforeContent: codexTomlBefore,
			afterContent: codexTomlAfter,
			diffPreview: buildUnifiedDiffPreview(targets.codexConfigPath, codexTomlBefore, codexTomlAfter),
		});
	}

	return {
		scope: options.scope,
		workspaceRoot,
		cliScriptPath,
		mcpScriptPath,
		files,
	};
}

export function applyIntegration(
	plan: IntegrationPlan,
	backupRoot = getDefaultBackupRoot(),
): ApplyIntegrationResult {
	const toChange = plan.files.filter((f) => f.changed);
	const skippedFiles = plan.files.filter((f) => !f.changed).map((f) => f.targetPath);
	if (toChange.length === 0) {
		return {
			backupId: null,
			backupDir: null,
			appliedFiles: [],
			skippedFiles,
		};
	}

	const stamp = new Date().toISOString().replace(/[:.]/g, '-');
	const backupId = `${stamp}-${plan.scope}-${Math.random().toString(36).slice(2, 6)}`;
	const backupDir = path.join(backupRoot, backupId);
	const filesBackupDir = path.join(backupDir, 'files');
	fs.mkdirSync(filesBackupDir, { recursive: true });

	const manifestEntries: BackupFileEntry[] = [];
	toChange.forEach((filePlan, index) => {
		if (filePlan.existed && fs.existsSync(filePlan.targetPath)) {
			const safeName = `${String(index).padStart(2, '0')}_${path.basename(filePlan.targetPath)}`;
			const rel = path.join('files', safeName);
			fs.copyFileSync(filePlan.targetPath, path.join(backupDir, rel));
			manifestEntries.push({
				label: filePlan.label,
				targetPath: filePlan.targetPath,
				existed: true,
				backupRelativePath: rel,
			});
		} else {
			manifestEntries.push({
				label: filePlan.label,
				targetPath: filePlan.targetPath,
				existed: false,
			});
		}
	});

	const manifest: BackupManifest = {
		backupId,
		scope: plan.scope,
		workspaceRoot: plan.workspaceRoot,
		createdAt: Date.now(),
		files: manifestEntries,
	};
	fs.writeFileSync(path.join(backupDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf-8');

	const appliedFiles: string[] = [];
	for (const filePlan of toChange) {
		fs.mkdirSync(path.dirname(filePlan.targetPath), { recursive: true });
		fs.writeFileSync(filePlan.targetPath, filePlan.afterContent, 'utf-8');
		appliedFiles.push(filePlan.targetPath);
	}

	return {
		backupId,
		backupDir,
		appliedFiles,
		skippedFiles,
	};
}

export function listIntegrationBackups(
	backupRoot = getDefaultBackupRoot(),
): BackupManifest[] {
	if (!fs.existsSync(backupRoot)) {
		return [];
	}
	const dirs = fs.readdirSync(backupRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
	const manifests: BackupManifest[] = [];
	for (const d of dirs) {
		const mfPath = path.join(backupRoot, d.name, 'manifest.json');
		if (!fs.existsSync(mfPath)) {
			continue;
		}
		try {
			manifests.push(JSON.parse(fs.readFileSync(mfPath, 'utf-8')) as BackupManifest);
		} catch {
			/* ignore malformed backup manifests */
		}
	}
	return manifests.sort((a, b) => b.createdAt - a.createdAt);
}

export function rollbackIntegration(
	backupRoot = getDefaultBackupRoot(),
	backupId?: string,
): RollbackResult {
	const manifests = listIntegrationBackups(backupRoot);
	if (manifests.length === 0) {
		throw new Error(`No integration backups found in ${backupRoot}`);
	}
	const target = backupId
		? manifests.find((m) => m.backupId === backupId)
		: manifests.find((m) => !m.rolledBackAt) ?? manifests[0];
	if (!target) {
		throw new Error(`Backup '${backupId}' not found in ${backupRoot}`);
	}

	const backupDir = path.join(backupRoot, target.backupId);
	const restoredFiles: string[] = [];
	const removedFiles: string[] = [];

	for (const entry of target.files) {
		if (entry.existed && entry.backupRelativePath) {
			const src = path.join(backupDir, entry.backupRelativePath);
			if (!fs.existsSync(src)) {
				throw new Error(`Backup payload missing for ${entry.targetPath}: ${src}`);
			}
			fs.mkdirSync(path.dirname(entry.targetPath), { recursive: true });
			fs.copyFileSync(src, entry.targetPath);
			restoredFiles.push(entry.targetPath);
		} else if (!entry.existed && fs.existsSync(entry.targetPath)) {
			fs.unlinkSync(entry.targetPath);
			removedFiles.push(entry.targetPath);
		}
	}

	target.rolledBackAt = Date.now();
	fs.writeFileSync(path.join(backupDir, 'manifest.json'), JSON.stringify(target, null, 2), 'utf-8');

	return {
		backupId: target.backupId,
		restoredFiles,
		removedFiles,
	};
}

function getDaemonMetadataPath(homeDir = getCocrutvHomeDir()): string {
	return path.join(homeDir, 'daemon.json');
}

function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) {
		return false;
	}
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function probeDaemonHealthInfo(
	host: string,
	port: number,
	timeoutMs = 1200,
): Promise<{ healthy: boolean; version?: string; activeMissions?: number; listeningUrls?: string[] }> {
	const connectHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
	return new Promise((resolve) => {
		const req = http.get(`http://${connectHost}:${port}/api/v1/health`, { timeout: timeoutMs }, (res) => {
			let body = '';
			res.on('data', (c) => (body += c.toString()));
			res.on('end', () => {
				if (res.statusCode !== 200) {
					resolve({ healthy: false });
					return;
				}
				try {
					const parsed = JSON.parse(body) as {
						version?: string;
						activeMissions?: number;
						listeningUrls?: string[];
					};
					resolve({
						healthy: true,
						version: parsed.version,
						activeMissions: typeof parsed.activeMissions === 'number' ? parsed.activeMissions : undefined,
						listeningUrls: Array.isArray(parsed.listeningUrls) ? parsed.listeningUrls : undefined,
					});
				} catch {
					resolve({ healthy: true });
				}
			});
		});
		req.on('error', () => resolve({ healthy: false }));
		req.on('timeout', () => {
			req.destroy();
			resolve({ healthy: false });
		});
	});
}

function probeDaemonHealth(host: string, port: number, timeoutMs = 1200): Promise<boolean> {
	return probeDaemonHealthInfo(host, port, timeoutMs).then((r) => r.healthy);
}

export async function getDaemonProcessStatus(
	defaultHost = '127.0.0.1',
	defaultPort = 4848,
	homeDir = getCocrutvHomeDir(),
): Promise<DaemonProcessStatus> {
	const metaPath = getDaemonMetadataPath(homeDir);
	if (fs.existsSync(metaPath)) {
		try {
			const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8')) as DaemonRuntimeInfo;
			const alive = isPidAlive(meta.pid);
			const probe = await probeDaemonHealthInfo(meta.host, meta.port);
			if (alive || probe.healthy) {
				return {
					running: alive || probe.healthy,
					healthy: probe.healthy,
					pid: alive ? meta.pid : undefined,
					host: meta.host,
					port: meta.port,
					startedAt: meta.startedAt,
					logPath: meta.logPath,
					url: `http://${meta.host === '0.0.0.0' ? '127.0.0.1' : meta.host}:${meta.port}`,
					listeningUrls: probe.listeningUrls,
					activeMissions: probe.activeMissions,
					version: probe.version,
				};
			}
			// Stale metadata cleanup
			fs.unlinkSync(metaPath);
		} catch {
			/* fall through */
		}
	}

	const fallback = await probeDaemonHealthInfo(defaultHost, defaultPort);
	return {
		running: fallback.healthy,
		healthy: fallback.healthy,
		host: defaultHost,
		port: defaultPort,
		url: fallback.healthy
			? `http://${defaultHost === '0.0.0.0' ? '127.0.0.1' : defaultHost}:${defaultPort}`
			: undefined,
		listeningUrls: fallback.listeningUrls,
		activeMissions: fallback.activeMissions,
		version: fallback.version,
	};
}

export async function startBackgroundDaemon(options: {
	host: string;
	bindHosts?: string[];
	port: number;
	token?: string;
	cliScriptPath?: string;
	homeDir?: string;
}): Promise<DaemonProcessStatus> {
	const homeDir = options.homeDir || getAskHomeDir();
	// Ensure no legacy ~/.cocrutv daemon continues running in parallel and emitting duplicate notifications
	const defaultLegacyDir = path.resolve(path.join(os.homedir(), '.cocrutv'));
	if (path.resolve(homeDir) !== defaultLegacyDir && !options.homeDir) {
		stopLegacyDaemonIfRunning(defaultLegacyDir);
	}
	const existing = await getDaemonProcessStatus(options.host, options.port, homeDir);
	if (existing.running && existing.healthy) {
		return existing;
	}

	fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
	const logPath = path.join(homeDir, 'daemon.log');
	const outFd = fs.openSync(logPath, 'a', 0o600);
	try {
		fs.chmodSync(logPath, 0o600);
	} catch {
		/* best effort on non-POSIX filesystems */
	}
	const { cliScriptPath } = resolveDistScripts(options.cliScriptPath);

	// Inside VS Code Extension Host, process.execPath is Electron (Code.exe), not node.
	// Prefer a real `node` binary on PATH so the daemon survives VS Code exit/updates;
	// otherwise fall back to ELECTRON_RUN_AS_NODE=1.
	const isElectron = Boolean((process.versions as Record<string, string | undefined>).electron);
	let runtimeExec = process.execPath;
	const childEnv: NodeJS.ProcessEnv = { ...process.env };
	if (options.homeDir) {
		childEnv.ASK_HOME = options.homeDir;
	}
	if (options.token) {
		childEnv.ASK_DAEMON_TOKEN = options.token;
	}
	if (options.bindHosts && options.bindHosts.length > 0) {
		childEnv.ASK_DAEMON_BIND_HOSTS = options.bindHosts.join(',');
	}
	if (isElectron) {
		const nodeProbe = await checkCliCommand('node', ['--version']);
		if (nodeProbe.ok) {
			runtimeExec = process.platform === 'win32' ? 'node.exe' : 'node';
		} else {
			childEnv.ELECTRON_RUN_AS_NODE = '1';
		}
	}

	const child = spawn(
		runtimeExec,
		[cliScriptPath, 'daemon', '--host', options.host, '--port', String(options.port)],
		{
			detached: true,
			stdio: ['ignore', outFd, outFd],
			windowsHide: true,
			env: childEnv,
		},
	);
	child.unref();
	fs.closeSync(outFd);

	if (!child.pid) {
		throw new Error('Failed to spawn ASK background daemon process.');
	}

	const info: DaemonRuntimeInfo = {
		pid: child.pid,
		host: options.host,
		port: options.port,
		startedAt: Date.now(),
		logPath,
	};
	fs.writeFileSync(getDaemonMetadataPath(homeDir), JSON.stringify(info, null, 2), 'utf-8');

	for (let i = 0; i < 20; i++) {
		const probe = await probeDaemonHealthInfo(options.host, options.port, 500);
		if (probe.healthy) {
			return {
				running: true,
				healthy: true,
				pid: child.pid,
				host: options.host,
				port: options.port,
				startedAt: info.startedAt,
				logPath,
				url: `http://${options.host === '0.0.0.0' ? '127.0.0.1' : options.host}:${options.port}`,
				listeningUrls: probe.listeningUrls,
				activeMissions: probe.activeMissions,
				version: probe.version,
			};
		}
		await new Promise((r) => setTimeout(r, 200));
	}

	return {
		running: isPidAlive(child.pid),
		healthy: false,
		pid: child.pid,
		host: options.host,
		port: options.port,
		startedAt: info.startedAt,
		logPath,
	};
}

export async function stopBackgroundDaemon(
	homeDir = getCocrutvHomeDir(),
): Promise<{ stopped: boolean; pid?: number; message: string }> {
	const metaPath = getDaemonMetadataPath(homeDir);
	if (!fs.existsSync(metaPath)) {
		return { stopped: false, message: 'No background daemon PID file found.' };
	}
	const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8')) as DaemonRuntimeInfo;
	const alive = isPidAlive(meta.pid);
	if (alive) {
		try {
			process.kill(meta.pid, 'SIGTERM');
		} catch {
			/* ignore */
		}
		for (let i = 0; i < 15; i++) {
			if (!isPidAlive(meta.pid)) {
				break;
			}
			await new Promise((r) => setTimeout(r, 150));
		}
		if (isPidAlive(meta.pid)) {
			try {
				process.kill(meta.pid, 'SIGKILL');
			} catch {
				/* ignore */
			}
		}
	}
	try {
		fs.unlinkSync(metaPath);
	} catch {
		/* ignore */
	}
	return {
		stopped: true,
		pid: meta.pid,
		message: alive
			? `Stopped ASK daemon (PID ${meta.pid}).`
			: `Cleaned up stale daemon state (PID ${meta.pid} already exited).`,
	};
}

function checkCliCommand(cmd: string, args: string[]): Promise<{ ok: boolean; output: string }> {
	return new Promise((resolve) => {
		const isExplicitBatch = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(cmd);
		const run = (command: string, commandArgs: string[], fallbackOnEnoent: boolean) => {
			execFile(
				command,
				commandArgs,
				{ timeout: 4000, windowsHide: true },
				(err, stdout, stderr) => {
					if (err) {
						if (fallbackOnEnoent && process.platform === 'win32' && (err as NodeJS.ErrnoException).code === 'ENOENT') {
							run('cmd.exe', ['/d', '/s', '/c', cmd, ...args], false);
							return;
						}
						resolve({ ok: false, output: (stderr || err.message).trim() });
						return;
					}
					resolve({ ok: true, output: (stdout || stderr).trim().split(/\r?\n/)[0] || 'available' });
				},
			);
		};
		if (isExplicitBatch) {
			run('cmd.exe', ['/d', '/s', '/c', cmd, ...args], false);
		} else {
			run(cmd, args, true);
		}
	});
}

function listLanIpv4Addresses(): Array<{ name: string; address: string }> {
	const ifaces = os.networkInterfaces();
	const results: Array<{ name: string; address: string }> = [];
	for (const [name, entries] of Object.entries(ifaces)) {
		if (!entries) {
			continue;
		}
		for (const e of entries) {
			if (e.family === 'IPv4' && !e.internal) {
				results.push({ name, address: e.address });
			}
		}
	}
	return results;
}

export async function runDoctor(
	core: CocrutvCore,
	options: { workspaceRoot?: string; backupRoot?: string } = {},
): Promise<DoctorReport> {
	const cfg = core.getConfig();
	const workspaceRoot = path.resolve(options.workspaceRoot || cfg.workspaceRoot || process.cwd());
	const backupRoot = options.backupRoot || getDefaultBackupRoot();
	const askHome = getAskHomeDir();
	const checks: DoctorCheckItem[] = [];

	// 1. SQLite StateStore
	const activeLocks = core.locks.listActiveLocks();
	checks.push({
		id: 'sqlite-store',
		label: 'Core StateStore (SQLite)',
		status: 'pass',
		detail: `Operational (${activeLocks.length} active lock(s), ${core.agents.listAgents(true).length} tracked agent(s))`,
	});

	// 2. Daemon Status
	const daemon = await getDaemonProcessStatus(cfg.daemonHost, cfg.daemonPort, askHome);
	checks.push({
		id: 'daemon',
		label: 'ASK Background Daemon',
		status: daemon.healthy ? 'pass' : 'warn',
		detail: daemon.healthy
			? `Healthy at ${daemon.url}${daemon.pid ? ` (PID ${daemon.pid})` : ''}`
			: `Not reachable on ${cfg.daemonHost}:${cfg.daemonPort} (start with: ask daemon start --background)`,
	});

	// 3. Security Configuration
	const isLoopback = cfg.daemonHost === '127.0.0.1' || cfg.daemonHost === 'localhost' || cfg.daemonHost === '::1';
	if (!isLoopback && !cfg.daemonToken) {
		checks.push({
			id: 'security-token',
			label: 'Daemon Network & Token Security',
			status: 'warn',
			detail: `Non-loopback host (${cfg.daemonHost}) configured without static daemonToken (an ephemeral token will be auto-generated; set a static token for Android pairing).`,
		});
	} else {
		checks.push({
			id: 'security-token',
			label: 'Daemon Network & Token Security',
			status: 'pass',
			detail: isLoopback
				? `Bound safely to loopback (${cfg.daemonHost}:${cfg.daemonPort})${cfg.daemonToken ? ' with Bearer token' : ''}`
				: `Bound to ${cfg.daemonHost}:${cfg.daemonPort} with Bearer token configured`,
		});
	}

	// 4. Claude Code CLI & Auth
	const claudeCli = await checkCliCommand('claude', ['--version']);
	const claudeCreds = fs.existsSync(path.join(os.homedir(), '.claude', '.credentials.json'));
	checks.push({
		id: 'claude-code',
		label: 'Claude Code CLI',
		status: claudeCli.ok ? 'pass' : 'warn',
		detail: claudeCli.ok
			? `${claudeCli.output}; OAuth credentials ${claudeCreds ? 'present' : 'not found'}`
			: `CLI check failed: ${claudeCli.output}`,
	});

	// 5. Codex CLI & Auth (uses resolved working binary across PATH and editor extensions)
	const resolvedCodex = resolveCodexBinary(cfg.codexPath);
	const codexCli = resolvedCodex
		? await checkCliCommand(resolvedCodex, ['--version'])
		: await checkCliCommand('codex', ['--version']);
	const codexAuth = fs.existsSync(path.join(os.homedir(), '.codex', 'auth.json'));
	checks.push({
		id: 'codex-cli',
		label: 'Codex CLI',
		status: codexCli.ok ? 'pass' : 'warn',
		detail: codexCli.ok
			? `${codexCli.output}${resolvedCodex ? ` (${resolvedCodex})` : ''}; auth.json ${codexAuth ? 'present' : 'not found'}`
			: `CLI check failed: ${codexCli.output}`,
	});

	// 5a. Antigravity CLI (`agy`)
	const resolvedAgy = resolveAntigravityBinary(cfg.antigravityPath);
	const agyCli = resolvedAgy ? await checkCliCommand(resolvedAgy, ['--version']) : { ok: false, output: 'not installed' };
	const agyToken = fs.existsSync(path.join(os.homedir(), '.gemini', 'antigravity-cli', 'antigravity-oauth-token'));
	checks.push({
		id: 'antigravity-cli',
		label: 'Antigravity CLI (agy)',
		status: agyCli.ok ? 'pass' : 'info',
		detail: agyCli.ok
			? `${agyCli.output}${resolvedAgy ? ` (${resolvedAgy})` : ''}; OAuth token ${agyToken ? 'present' : 'not detected'}`
			: `Not detected on this OS (optional; install via official antigravity.google/cli installer)`,
	});

	// 5b. ASK Unified Installation & Environment Compatibility
	const compat = checkInstallationCompatibility({
		currentVersion: core.version,
		homeDir: askHome,
	});
	const stableLauncher = path.join(getStableBinDir(askHome), 'ask.cjs');
	checks.push({
		id: 'install-compat',
		label: 'ASK Unified Installation & Compatibility',
		status: !compat.compatible ? 'fail' : compat.warnings.length > 0 ? 'warn' : fs.existsSync(stableLauncher) ? 'pass' : 'info',
		detail: compat.issues.length > 0
			? compat.issues.join('; ')
			: compat.warnings.length > 0
				? compat.warnings.join(' | ')
				: fs.existsSync(stableLauncher)
					? `Platform=${compat.runtimePlatform}, installed v${compat.installedVersion}, sqlite=${compat.hasNodeSqlite ? 'native' : 'json-fallback'}`
					: `Platform=${compat.runtimePlatform}, sqlite=${compat.hasNodeSqlite ? 'native' : 'json-fallback'} (run 'ask install' to link stable launchers)`,
	});

	// 6. Workspace vs Global Integration Status
	const wsPlan = planIntegration({ scope: 'workspace', workspaceRoot });
	const wsConfiguredCount = wsPlan.files.filter((f) => !f.changed).length;
	checks.push({
		id: 'integration-workspace',
		label: `Workspace Integration (${workspaceRoot})`,
		status: wsConfiguredCount === wsPlan.files.length ? 'pass' : wsConfiguredCount > 0 ? 'warn' : 'info',
		detail: `${wsConfiguredCount}/${wsPlan.files.length} target config(s) integrated (preview with: ask integrate --scope workspace --dry-run)`,
	});

	const globalPlan = planIntegration({ scope: 'global', workspaceRoot });
	const globalConfiguredCount = globalPlan.files.filter((f) => !f.changed).length;
	checks.push({
		id: 'integration-global',
		label: 'Global Claude/Codex Integration',
		status: globalConfiguredCount === globalPlan.files.length ? 'pass' : 'info',
		detail: `${globalConfiguredCount}/${globalPlan.files.length} global config(s) include ASK (preview with: ask integrate --scope global --dry-run)`,
	});

	// 7. LAN / Tailscale interfaces for Android phone setup
	const lanAddresses = listLanIpv4Addresses();
	checks.push({
		id: 'android-network',
		label: 'Phone / LAN Network Interfaces',
		status: lanAddresses.length > 0 ? 'info' : 'warn',
		detail:
			lanAddresses.length > 0
				? lanAddresses.map((i) => `${i.name}: ${i.address}`).join(', ')
				: 'No non-internal IPv4 interface detected',
	});

	const backups = listIntegrationBackups(backupRoot).map((b) => ({
		backupId: b.backupId,
		scope: b.scope,
		createdAt: b.createdAt,
		rolledBackAt: b.rolledBackAt,
	}));

	return {
		timestamp: Date.now(),
		nodeVersion: process.version,
		askVersion: core.version,
		askHome,
		cocrutvVersion: core.version,
		cocrutvHome: askHome,
		workspaceRoot,
		daemon,
		lanAddresses,
		availableBackups: backups,
		checks,
	};
}
