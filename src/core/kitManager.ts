import * as fs from 'fs';
import * as https from 'https';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import { askHomeDir, migrateLegacyHomeDir, type LegacyHomeMigrationResult } from './config';
import {
	globalPolicyConfigPath,
	normalizeLegacyConfigToPolicy,
	savePolicyConfig,
} from './policyConfig';
import { resolveDistScripts } from './integrationManager';

export interface KitProfileCatalog {
	source: 'builtin' | 'external_pack';
	packPath: string;
	version: string;
	profiles: Record<string, string[]>;
	globalSkills: string[];
}

export interface KitSyncState {
	owner: 'ASK-Kit';
	schema: 1;
	profile: string;
	scope: 'project' | 'global';
	kitVersion: string;
	packPath: string;
	files: Record<string, string>;
}

export interface KitPlanChange {
	relPath: string;
	action: 'create' | 'update' | 'unchanged' | 'remove' | 'absent';
}

export interface KitSyncResult {
	profile: string;
	scope: 'project' | 'global';
	targetDir: string;
	dryRun: boolean;
	changes: KitPlanChange[];
	conflicts: string[];
	applied: boolean;
}

export interface InstallManifest {
	schemaVersion: number;
	version: string;
	runtimePlatform: 'win32' | 'wsl' | 'linux' | 'darwin';
	nodeVersion: string;
	cliScriptPath: string;
	mcpScriptPath: string;
	binDir: string;
	installedAt: number;
	updatedAt: number;
	previousVersions: Array<{ version: string; replacedAt: number; cliScriptPath: string }>;
}

export interface InstallResult {
	ok: boolean;
	action: 'installed' | 'updated' | 'up_to_date';
	manifest: InstallManifest;
	createdLaunchers: string[];
	configMigration: { migrated: boolean; reason: string };
	homeMigration?: LegacyHomeMigrationResult;
	warnings: string[];
}

export interface CompatibilityReport {
	compatible: boolean;
	runtimePlatform: 'win32' | 'wsl' | 'linux' | 'darwin';
	nodeVersion: string;
	hasNodeSqlite: boolean;
	installedVersion: string | null;
	currentVersion: string;
	issues: string[];
	warnings: string[];
}

const KIT_STATE_FILE = '.ask-kit-state.json';

const BUILTIN_PROFILES: Record<string, string[]> = {
	minimal: ['ask-concise', 'ask-handoff'],
	standard: ['ask-concise', 'ask-handoff', 'ask-orchestration'],
	orchestration: ['ask-concise', 'ask-handoff', 'ask-orchestration', 'ask-review'],
	review: ['ask-concise', 'ask-review'],
};

const BUILTIN_GLOBAL_SKILLS = ['ask-concise', 'ask-handoff'];

function sha256Bytes(data: Buffer): string {
	return createHash('sha256').update(data).digest('hex');
}

function toPosixRel(p: string): string {
	return p.replace(/\\/g, '/').replace(/^\/+/, '');
}

function atomicWrite(filePath: string, data: Buffer | string, mode?: number): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	const tmp = `${filePath}.ask-tmp-${process.pid}-${Math.random().toString(36).slice(2, 6)}`;
	fs.writeFileSync(tmp, data, mode !== undefined ? { mode } : undefined);
	fs.renameSync(tmp, filePath);
	if (mode !== undefined && process.platform !== 'win32') {
		try {
			fs.chmodSync(filePath, mode);
		} catch {
			/* ignore */
		}
	}
}

export function detectRuntimePlatform(): 'win32' | 'wsl' | 'linux' | 'darwin' {
	if (process.platform === 'win32') {
		return 'win32';
	}
	if (process.platform === 'darwin') {
		return 'darwin';
	}
	try {
		if (process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP) {
			return 'wsl';
		}
		if (fs.existsSync('/proc/version')) {
			const ver = fs.readFileSync('/proc/version', 'utf-8');
			if (/microsoft|wsl/i.test(ver)) {
				return 'wsl';
			}
		}
	} catch {
		/* ignore */
	}
	return 'linux';
}

export function resolveBuiltinAssetsDir(): string {
	const candidates = [
		path.resolve(__dirname, 'assets'),
		path.resolve(__dirname, '..', '..', 'assets'),
		path.resolve(__dirname, '..', 'assets'),
		path.resolve(process.cwd(), 'assets'),
	];
	return candidates.find((c) => fs.existsSync(c)) ?? candidates[0];
}

export function loadKitCatalog(packPath?: string, currentVersion = '5.1.1'): KitProfileCatalog {
	if (packPath && packPath.trim()) {
		const resolved = path.resolve(packPath.trim());
		const manifestPath = path.join(resolved, 'agentkit.json');
		const askManifestPath = path.join(resolved, 'ask-kit.json');
		const activeManifest = fs.existsSync(askManifestPath) ? askManifestPath : manifestPath;
		if (!fs.existsSync(activeManifest)) {
			throw new Error(`External kit pack manifest not found in '${resolved}' (expected ask-kit.json or agentkit.json)`);
		}
		const raw = JSON.parse(fs.readFileSync(activeManifest, 'utf-8')) as {
			version?: string;
			profiles?: Record<string, string[] | { skills?: string[] }>;
			global_skills?: string[];
			globalSkills?: string[];
		};
		const normalizedProfiles: Record<string, string[]> = {};
		for (const [k, v] of Object.entries(raw.profiles ?? {})) {
			if (Array.isArray(v)) {
				normalizedProfiles[k] = v.map(String);
			} else if (v && typeof v === 'object' && Array.isArray(v.skills)) {
				normalizedProfiles[k] = v.skills.map(String);
			}
		}
		return {
			source: 'external_pack',
			packPath: resolved,
			version: String(raw.version || '1.0.0'),
			profiles: normalizedProfiles,
			globalSkills: raw.globalSkills ?? raw.global_skills ?? [],
		};
	}

	return {
		source: 'builtin',
		packPath: resolveBuiltinAssetsDir(),
		version: currentVersion,
		profiles: BUILTIN_PROFILES,
		globalSkills: BUILTIN_GLOBAL_SKILLS,
	};
}

function validateSafeTargetPath(targetRoot: string, relPosix: string): string {
	if (!relPosix || path.isAbsolute(relPosix) || relPosix.split('/').includes('..')) {
		throw new Error(`Unsafe managed relative path: ${relPosix}`);
	}
	const resolvedRoot = path.resolve(targetRoot);
	const full = path.resolve(resolvedRoot, ...relPosix.split('/'));
	const relCheck = path.relative(resolvedRoot, full);
	if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
		throw new Error(`Managed path escapes target root: ${relPosix}`);
	}
	// Reject symlink escapes on both target AND any existing ancestor directory
	const realRoot = fs.realpathSync(resolvedRoot);
	let probe = full;
	while (!fs.existsSync(probe) && probe !== resolvedRoot && path.dirname(probe) !== probe) {
		probe = path.dirname(probe);
	}
	if (fs.existsSync(probe)) {
		const realProbe = fs.realpathSync(probe);
		const realRel = path.relative(realRoot, realProbe);
		if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
			throw new Error(`Managed path escapes target root via symlink: ${relPosix}`);
		}
	}
	return full;
}

function collectDesiredSkillFiles(
	catalog: KitProfileCatalog,
	profile: string,
	scope: 'project' | 'global',
): Map<string, Buffer> {
	const selected = catalog.profiles[profile];
	if (!selected) {
		throw new Error(
			`Unknown profile '${profile}'. Available profiles: ${Object.keys(catalog.profiles).join(', ')}`,
		);
	}
	const effectiveSkills =
		scope === 'global'
			? selected.filter((s) => catalog.globalSkills.includes(s))
			: selected;

	const desired = new Map<string, Buffer>();
	const skillsRoot = path.join(catalog.packPath, 'skills');

	const walkDir = (dir: string, skillBase: string, skillName: string) => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				walkDir(full, skillBase, skillName);
			} else if (entry.isFile()) {
				const rel = toPosixRel(path.relative(skillBase, full));
				const data = fs.readFileSync(full);
				for (const clientDir of ['.agents', '.claude']) {
					desired.set(`${clientDir}/skills/${skillName}/${rel}`, data);
				}
			}
		}
	};

	for (const skillName of effectiveSkills) {
		const skillDir = path.join(skillsRoot, skillName);
		if (!fs.existsSync(skillDir)) {
			continue;
		}
		walkDir(skillDir, skillDir, skillName);
	}

	return desired;
}

/**
 * Deterministic, SHA-256 conflict-aware skill & profile projection (converged from AgentKit).
 * Uses normalized POSIX keys in `.ask-kit-state.json` so Windows and WSL stay compatible.
 */
export function syncKitProfile(options: {
	targetDir: string;
	profile?: string;
	scope?: 'project' | 'global';
	packPath?: string;
	dryRun?: boolean;
	adopt?: boolean;
	clean?: boolean;
	currentVersion?: string;
}): KitSyncResult {
	const scope = options.scope ?? 'project';
	const targetDir = path.resolve(scope === 'global' ? os.homedir() : options.targetDir);
	fs.mkdirSync(targetDir, { recursive: true });

	const statePath = path.join(targetDir, KIT_STATE_FILE);
	let previous: KitSyncState | null = null;
	if (fs.existsSync(statePath)) {
		previous = JSON.parse(fs.readFileSync(statePath, 'utf-8')) as KitSyncState;
		if (previous.owner !== 'ASK-Kit') {
			throw new Error(`State file ${statePath} belongs to another tool (${String((previous as unknown as Record<string, unknown>).owner)})`);
		}
	}

	const catalog = loadKitCatalog(options.packPath || previous?.packPath || undefined, options.currentVersion);
	const profile = options.profile || previous?.profile || Object.keys(catalog.profiles)[0] || 'standard';
	const desired = options.clean ? new Map<string, Buffer>() : collectDesiredSkillFiles(catalog, profile, scope);
	const prevFiles = previous?.files ?? {};

	const changes: KitPlanChange[] = [];
	const conflicts: string[] = [];

	for (const [rel, data] of desired.entries()) {
		const abs = validateSafeTargetPath(targetDir, rel);
		const current = fs.existsSync(abs) && fs.statSync(abs).isFile() ? fs.readFileSync(abs) : null;
		const oldHash = prevFiles[rel];
		if (current && Buffer.compare(current, data) === 0) {
			if (oldHash !== undefined || options.adopt) {
				changes.push({ relPath: rel, action: 'unchanged' });
			} else {
				conflicts.push(`${rel} (unmanaged identical file; pass --adopt to adopt)`);
			}
		} else if (!current) {
			changes.push({ relPath: rel, action: 'create' });
		} else if (oldHash !== undefined && sha256Bytes(current) === oldHash) {
			changes.push({ relPath: rel, action: 'update' });
		} else {
			conflicts.push(`${rel} (locally modified or personal file; preserved)`);
		}
	}

	for (const [rel, expectedHash] of Object.entries(prevFiles)) {
		if (desired.has(rel)) {
			continue;
		}
		const abs = validateSafeTargetPath(targetDir, rel);
		if (!fs.existsSync(abs)) {
			changes.push({ relPath: rel, action: 'absent' });
		} else if (fs.statSync(abs).isFile() && sha256Bytes(fs.readFileSync(abs)) === expectedHash) {
			changes.push({ relPath: rel, action: 'remove' });
		} else {
			conflicts.push(`${rel} (modified managed file; preserved)`);
		}
	}

	const dryRun = Boolean(options.dryRun);
	if (dryRun || conflicts.length > 0) {
		return {
			profile,
			scope,
			targetDir,
			dryRun,
			changes,
			conflicts,
			applied: false,
		};
	}

	for (const ch of changes) {
		const abs = validateSafeTargetPath(targetDir, ch.relPath);
		if (ch.action === 'create' || ch.action === 'update') {
			atomicWrite(abs, desired.get(ch.relPath)!);
		} else if (ch.action === 'remove' && fs.existsSync(abs)) {
			fs.unlinkSync(abs);
			// Prune empty parent directories inside targetDir without touching non-empty user dirs
			let dir = path.dirname(abs);
			while (dir !== targetDir && dir.startsWith(targetDir + path.sep)) {
				try {
					if (fs.readdirSync(dir).length === 0) {
						fs.rmdirSync(dir);
						dir = path.dirname(dir);
					} else {
						break;
					}
				} catch {
					break;
				}
			}
		}
	}

	const nextFiles: Record<string, string> = {};
	for (const [rel, data] of desired.entries()) {
		nextFiles[rel] = sha256Bytes(data);
	}
	if (options.clean && Object.keys(nextFiles).length === 0) {
		if (fs.existsSync(statePath)) {
			fs.unlinkSync(statePath);
		}
	} else {
		const nextState: KitSyncState = {
			owner: 'ASK-Kit',
			schema: 1,
			profile,
			scope,
			kitVersion: catalog.version,
			packPath: catalog.source === 'external_pack' ? catalog.packPath : '',
			files: nextFiles,
		};
		atomicWrite(statePath, JSON.stringify(nextState, null, 2) + '\n');
	}

	return {
		profile,
		scope,
		targetDir,
		dryRun: false,
		changes,
		conflicts: [],
		applied: true,
	};
}

export function getInstallManifestPath(homeDir = askHomeDir()): string {
	return path.join(homeDir, 'install-manifest.json');
}

export function getStableBinDir(homeDir = askHomeDir()): string {
	return path.join(homeDir, 'bin');
}

export function readInstallManifest(homeDir = askHomeDir()): InstallManifest | null {
	const p = getInstallManifestPath(homeDir);
	if (!fs.existsSync(p)) {
		return null;
	}
	try {
		return JSON.parse(fs.readFileSync(p, 'utf-8')) as InstallManifest;
	} catch {
		return null;
	}
}

export function checkInstallationCompatibility(options: {
	currentVersion: string;
	homeDir?: string;
}): CompatibilityReport {
	const runtimePlatform = detectRuntimePlatform();
	const issues: string[] = [];
	const warnings: string[] = [];
	const major = Number(process.versions.node.split('.')[0] || '0');
	if (major < 20) {
		issues.push(`Node.js ${process.version} is below minimum supported Node 20`);
	}
	let hasNodeSqlite = false;
	try {
		const mod = require('node:sqlite') as { DatabaseSync?: unknown };
		hasNodeSqlite = Boolean(mod?.DatabaseSync);
	} catch {
		hasNodeSqlite = false;
	}
	if (!hasNodeSqlite) {
		warnings.push('node:sqlite is unavailable in this Node runtime; StateStore uses JSON fallback (Node 22+ recommended for WAL SQLite)');
	}

	const manifest = readInstallManifest(options.homeDir);
	if (manifest && manifest.runtimePlatform !== runtimePlatform) {
		warnings.push(
			`Install manifest was written under '${manifest.runtimePlatform}', current runtime is '${runtimePlatform}'. Windows and WSL paths are not interchangeable; run 'ask update' inside this environment to refresh launchers.`,
		);
	}
	if (manifest && (!fs.existsSync(manifest.cliScriptPath) || !fs.existsSync(manifest.mcpScriptPath))) {
		warnings.push('Installed launcher targets no longer exist on disk; run `ask update` to relink.');
	}

	return {
		compatible: issues.length === 0,
		runtimePlatform,
		nodeVersion: process.version,
		hasNodeSqlite,
		installedVersion: manifest?.version ?? null,
		currentVersion: options.currentVersion,
		issues,
		warnings,
	};
}

function shellSingleQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Generates a self-healing POSIX shell launcher that executes Node directly against the
 * target bundle (NEVER via require() on a require.main===module bundle), resolves NVM/PATH
 * reliably even in non-interactive SSH/cron/MCP shells, and safely quotes paths with spaces.
 */
export function generatePosixLauncherScript(options: {
	name: string;
	version: string;
	targetScript: string;
	installNodeBin: string;
}): string {
	const quotedTarget = shellSingleQuote(options.targetScript);
	const quotedNode = shellSingleQuote(options.installNodeBin);
	return [
		'#!/usr/bin/env sh',
		`# ASK stable POSIX launcher (${options.name}, v${options.version})`,
		'set -eu',
		`TARGET_SCRIPT=${quotedTarget}`,
		`INSTALL_NODE_BIN=${quotedNode}`,
		'',
		'resolve_node() {',
		'  if [ -n "${ASK_NODE_BIN:-}" ] && [ -x "${ASK_NODE_BIN}" ]; then',
		'    printf "%s\\n" "${ASK_NODE_BIN}"',
		'    return 0',
		'  fi',
		'  if [ -n "${INSTALL_NODE_BIN}" ] && [ -x "${INSTALL_NODE_BIN}" ]; then',
		'    printf "%s\\n" "${INSTALL_NODE_BIN}"',
		'    return 0',
		'  fi',
		'  if command -v node >/dev/null 2>&1; then',
		'    command -v node',
		'    return 0',
		'  fi',
		'  NVM_ROOT="${NVM_DIR:-${HOME:-}/.nvm}"',
		'  if [ -d "${NVM_ROOT}/versions/node" ]; then',
		'    BEST_NVM="$(ls -1 "${NVM_ROOT}/versions/node" 2>/dev/null | sort -V | tail -n 1 || true)"',
		'    if [ -n "${BEST_NVM}" ] && [ -x "${NVM_ROOT}/versions/node/${BEST_NVM}/bin/node" ]; then',
		'      printf "%s\\n" "${NVM_ROOT}/versions/node/${BEST_NVM}/bin/node"',
		'      return 0',
		'    fi',
		'  fi',
		'  for cand in /usr/local/bin/node /usr/bin/node /opt/homebrew/bin/node; do',
		'    if [ -x "$cand" ]; then',
		'      printf "%s\\n" "$cand"',
		'      return 0',
		'    fi',
		'  done',
		'  return 1',
		'}',
		'',
		'if [ ! -f "${TARGET_SCRIPT}" ]; then',
		`  echo "ASK launcher error (${options.name}): bundle not found at \${TARGET_SCRIPT}. Re-run 'ask update' or install-ask.sh." >&2`,
		'  exit 127',
		'fi',
		'',
		'NODE_BIN="$(resolve_node || true)"',
		'if [ -z "${NODE_BIN}" ]; then',
		`  echo "ASK launcher error (${options.name}): Node.js >= 20 not found on PATH or NVM. Set ASK_NODE_BIN or install Node." >&2`,
		'  exit 127',
		'fi',
		'',
		'exec "${NODE_BIN}" "${TARGET_SCRIPT}" "$@"',
		'',
	].join('\n');
}

/**
 * Generates a self-healing Windows `.cmd` launcher executing Node directly against the
 * target bundle (preserving spaces in paths, resolving NVM4W/PATH, and propagating exit codes).
 */
export function generateWindowsLauncherScript(options: {
	name: string;
	version: string;
	targetScript: string;
	installNodeBin: string;
}): string {
	return [
		'@echo off',
		'setlocal EnableExtensions',
		`rem ASK stable Windows launcher (${options.name}, v${options.version})`,
		`set "TARGET_SCRIPT=${options.targetScript}"`,
		`set "INSTALL_NODE_BIN=${options.installNodeBin}"`,
		'set "NODE_BIN="',
		'if defined ASK_NODE_BIN if exist "%ASK_NODE_BIN%" set "NODE_BIN=%ASK_NODE_BIN%"',
		'if not defined NODE_BIN if exist "%INSTALL_NODE_BIN%" set "NODE_BIN=%INSTALL_NODE_BIN%"',
		'if not defined NODE_BIN for /f "delims=" %%I in (\'where node.exe 2^>nul\') do if not defined NODE_BIN set "NODE_BIN=%%I"',
		'if not defined NODE_BIN if defined NVM_SYMLINK if exist "%NVM_SYMLINK%\\node.exe" set "NODE_BIN=%NVM_SYMLINK%\\node.exe"',
		'if not exist "%TARGET_SCRIPT%" (',
		`  echo ASK launcher error [${options.name}]: bundle not found at "%TARGET_SCRIPT%". 1>&2`,
		'  exit /b 127',
		')',
		'if not defined NODE_BIN (',
		`  echo ASK launcher error [${options.name}]: Node.js ^>= 20 not found on PATH or NVM. Set ASK_NODE_BIN or install Node. 1>&2`,
		'  exit /b 127',
		')',
		'"%NODE_BIN%" "%TARGET_SCRIPT%" %*',
		'exit /b %ERRORLEVEL%',
		'',
	].join('\r\n');
}

/**
 * Generates a stable `.cjs` wrapper that invokes the target bundle's exported `main()`
 * (or spawns Node directly as fallback) — NEVER silently exiting 0 when required.
 */
export function generateCjsWrapperScript(options: {
	name: string;
	version: string;
	targetScript: string;
}): string {
	return [
		'#!/usr/bin/env node',
		`// ASK stable Node wrapper (${options.name}, v${options.version})`,
		'const fs = require("fs");',
		'const { spawnSync } = require("child_process");',
		`const target = ${JSON.stringify(options.targetScript)};`,
		'if (!fs.existsSync(target)) {',
		`  console.error("ASK launcher error (${options.name}): bundle not found at " + target);`,
		'  process.exit(127);',
		'}',
		'const mod = require(target);',
		'if (typeof mod.main === "function") {',
		'  mod.main(process.argv.slice(2));',
		'} else if (typeof mod.startMcpServerMain === "function") {',
		'  mod.startMcpServerMain();',
		'} else {',
		'  const res = spawnSync(process.execPath, [target, ...process.argv.slice(2)], { stdio: "inherit" });',
		'  process.exit(res.status === null ? 1 : res.status);',
		'}',
		'',
	].join('\n');
}

/**
 * Unified reproducible install & coordinated update:
 * - Safely migrates legacy `~/.cocrutv` -> `~/.ask` (non-destructive, idempotent) when upgrading
 * - Writes stable direct-execution launchers under `<ASK_HOME>/bin/` (`ask`, `ask-mcp`, plus temporary compatibility shims `cocrutv`, `cocrutv-mcp`)
 * - Preserves all user data (`state.db`, backups, custom settings)
 * - Migrates legacy v3 `config.json` -> `ask.config.json` safely without overwriting user edits
 * - Records version history in `install-manifest.json` for rollback diagnostics
 */
export function installOrUpdateAsk(options: {
	version: string;
	homeDir?: string;
	cliScriptPath?: string;
	mcpScriptPath?: string;
	externalKitPackPath?: string;
	migrateLegacy?: boolean;
}): InstallResult {
	let homeMigration: LegacyHomeMigrationResult | undefined;
	if (!options.homeDir && options.migrateLegacy !== false && !process.env.ASK_HOME && !process.env.COCRUTV_HOME) {
		homeMigration = migrateLegacyHomeDir();
	}
	const homeDir = options.homeDir || askHomeDir();
	const binDir = getStableBinDir(homeDir);
	fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });

	const { cliScriptPath, mcpScriptPath } = resolveDistScripts(
		options.cliScriptPath,
		options.mcpScriptPath,
	);
	const runtimePlatform = detectRuntimePlatform();
	const warnings: string[] = [];

	// Warn if cross-OS path was explicitly passed across Windows/WSL boundary
	if (runtimePlatform === 'wsl' && /^[a-zA-Z]:\\/.test(cliScriptPath)) {
		warnings.push('Windows path supplied inside WSL; use WSL-native checkout or /mnt/<drive> path.');
	}

	const createdLaunchers: string[] = [];
	const writePair = (name: string, targetScript: string) => {
		// Stable Node wrapper so legacy `node ~/.ask/bin/ask.cjs ...` invocations invoke main() directly
		const cjsPath = path.join(binDir, `${name}.cjs`);
		const cjsContent = generateCjsWrapperScript({
			name,
			version: options.version,
			targetScript,
		});
		atomicWrite(cjsPath, cjsContent, 0o755);
		createdLaunchers.push(cjsPath);

		if (process.platform === 'win32') {
			const cmdPath = path.join(binDir, `${name}.cmd`);
			const cmdContent = generateWindowsLauncherScript({
				name,
				version: options.version,
				targetScript,
				installNodeBin: process.execPath,
			});
			atomicWrite(cmdPath, cmdContent);
			createdLaunchers.push(cmdPath);
		} else {
			const shPath = path.join(binDir, name);
			const shContent = generatePosixLauncherScript({
				name,
				version: options.version,
				targetScript,
				installNodeBin: process.execPath,
			});
			atomicWrite(shPath, shContent, 0o755);
			createdLaunchers.push(shPath);
		}
	};

	writePair('ask', cliScriptPath);
	writePair('ask-mcp', mcpScriptPath);
	// Temporary backward-compatible CLI shims for existing scripts/hooks during COCRUTV -> ASK migration
	writePair('cocrutv', cliScriptPath);
	writePair('cocrutv-mcp', mcpScriptPath);

	const legacyConfigPath = path.join(homeDir, 'config.json');
	const policyPath = globalPolicyConfigPath(homeDir);
	const configMigration = normalizeLegacyConfigToPolicy(legacyConfigPath, policyPath);
	if (options.externalKitPackPath && options.externalKitPackPath.trim()) {
		savePolicyConfig(policyPath, { externalKitPackPath: path.resolve(options.externalKitPackPath.trim()) });
	}

	const prev = readInstallManifest(homeDir);
	const now = Date.now();
	const history = prev?.previousVersions ? [...prev.previousVersions] : [];
	if (prev && (prev.version !== options.version || prev.cliScriptPath !== cliScriptPath)) {
		history.unshift({
			version: prev.version,
			replacedAt: now,
			cliScriptPath: prev.cliScriptPath,
		});
	}

	const action: InstallResult['action'] = !prev
		? 'installed'
		: prev.version === options.version &&
			  prev.cliScriptPath === cliScriptPath &&
			  prev.runtimePlatform === runtimePlatform
			? 'up_to_date'
			: 'updated';

	const manifest: InstallManifest = {
		schemaVersion: 1,
		version: options.version,
		runtimePlatform,
		nodeVersion: process.version,
		cliScriptPath,
		mcpScriptPath,
		binDir,
		installedAt: prev?.installedAt ?? now,
		updatedAt: now,
		previousVersions: history.slice(0, 10),
	};
	atomicWrite(getInstallManifestPath(homeDir), JSON.stringify(manifest, null, 2) + '\n', 0o600);

	return {
		ok: true,
		action,
		manifest,
		createdLaunchers,
		configMigration,
		homeMigration,
		warnings,
	};
}

/**
 * Clean uninstallation: removes ASK-owned launchers and manifest while preserving user data
 * (`state.db`, `ask.config.json`, `backups/`) unless `purgeUserData` is explicitly requested.
 */
export function uninstallAsk(options: {
	homeDir?: string;
	purgeUserData?: boolean;
} = {}): { removed: string[]; preserved: string[] } {
	const homeDir = options.homeDir || askHomeDir();
	const binDir = getStableBinDir(homeDir);
	const removed: string[] = [];
	const preserved: string[] = [];

	const ownedBinFiles = [
		'ask.cjs',
		'ask.cmd',
		'ask',
		'cocrutv.cjs',
		'cocrutv.cmd',
		'cocrutv',
		'ask-mcp.cjs',
		'ask-mcp.cmd',
		'ask-mcp',
		'cocrutv-mcp.cjs',
		'cocrutv-mcp.cmd',
		'cocrutv-mcp',
	];
	for (const f of ownedBinFiles) {
		const full = path.join(binDir, f);
		if (fs.existsSync(full)) {
			fs.unlinkSync(full);
			removed.push(full);
		}
	}
	if (fs.existsSync(binDir) && fs.readdirSync(binDir).length === 0) {
		fs.rmdirSync(binDir);
		removed.push(binDir);
	}

	const manifestPath = getInstallManifestPath(homeDir);
	if (fs.existsSync(manifestPath)) {
		fs.unlinkSync(manifestPath);
		removed.push(manifestPath);
	}

	const userDataFiles = ['state.db', 'state.json', 'config.json', 'ask.config.json', 'backups'];
	for (const name of userDataFiles) {
		const full = path.join(homeDir, name);
		if (!fs.existsSync(full)) {
			continue;
		}
		if (options.purgeUserData) {
			fs.rmSync(full, { recursive: true, force: true });
			removed.push(full);
		} else {
			preserved.push(full);
		}
	}

	return { removed, preserved };
}

export interface GitHubReleaseCheck {
	currentVersion: string;
	latestVersion: string | null;
	updateAvailable: boolean;
	releaseUrl?: string;
	vsixDownloadUrl?: string;
	checkedAt: number;
	error?: string;
}

function compareSemver(a: string, b: string): number {
	const pa = a.replace(/^v/i, '').split(/[-+]/)[0].split('.').map((n) => Number(n) || 0);
	const pb = b.replace(/^v/i, '').split(/[-+]/)[0].split('.').map((n) => Number(n) || 0);
	for (let i = 0; i < 3; i++) {
		if ((pa[i] ?? 0) !== (pb[i] ?? 0)) {
			return (pa[i] ?? 0) > (pb[i] ?? 0) ? 1 : -1;
		}
	}
	return 0;
}

function fetchSingleGitHubRelease(
	currentVersion: string,
	repoSlug: string,
	timeoutMs: number,
): Promise<{ statusCode?: number; result: GitHubReleaseCheck }> {
	return new Promise((resolve) => {
		const req = https.get(
			`https://api.github.com/repos/${repoSlug}/releases/latest`,
			{
				timeout: timeoutMs,
				headers: {
					'User-Agent': `ASK/${currentVersion}`,
					Accept: 'application/vnd.github+json',
				},
			},
			(res) => {
				let raw = '';
				res.on('data', (c) => (raw += c.toString()));
				res.on('end', () => {
					if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
						resolve({
							statusCode: res.statusCode,
							result: {
								currentVersion,
								latestVersion: null,
								updateAvailable: false,
								checkedAt: Date.now(),
								error: `GitHub Releases returned HTTP ${res.statusCode}`,
							},
						});
						return;
					}
					try {
						const data = JSON.parse(raw) as {
							tag_name?: string;
							html_url?: string;
							assets?: Array<{ name?: string; browser_download_url?: string }>;
						};
						const latest = (data.tag_name || '').replace(/^v/i, '') || null;
						const vsix = (data.assets || []).find((a) => (a.name || '').endsWith('.vsix'));
						resolve({
							statusCode: res.statusCode,
							result: {
								currentVersion,
								latestVersion: latest,
								updateAvailable: Boolean(latest && compareSemver(latest, currentVersion) > 0),
								releaseUrl: data.html_url,
								vsixDownloadUrl: vsix?.browser_download_url,
								checkedAt: Date.now(),
							},
						});
					} catch (err) {
						resolve({
							statusCode: res.statusCode,
							result: {
								currentVersion,
								latestVersion: null,
								updateAvailable: false,
								checkedAt: Date.now(),
								error: err instanceof Error ? err.message : String(err),
							},
						});
					}
				});
			},
		);
		req.on('error', (err) => {
			resolve({
				result: {
					currentVersion,
					latestVersion: null,
					updateAvailable: false,
					checkedAt: Date.now(),
					error: err.message,
				},
			});
		});
		req.on('timeout', () => {
			req.destroy();
			resolve({
				result: {
					currentVersion,
					latestVersion: null,
					updateAvailable: false,
					checkedAt: Date.now(),
					error: 'Timed out contacting GitHub Releases API',
				},
			});
		});
	});
}

/**
 * Checks GitHub Releases for a newer ASK release and returns the direct VSIX download URL
 * (enabling automatic update notifications without requiring Visual Studio Marketplace).
 * Uses canonical `AnnonyWOLFRODA/ASK` and falls back silently to legacy `AnnonyWOLFRODA/COCRUTV`
 * if the repository rename has not yet occurred.
 */
export async function checkLatestGitHubRelease(
	currentVersion: string,
	repoSlug = process.env.ASK_GITHUB_RELEASE_REPO || 'AnnonyWOLFRODA/ASK',
	timeoutMs = 5000,
): Promise<GitHubReleaseCheck> {
	const primary = await fetchSingleGitHubRelease(currentVersion, repoSlug, timeoutMs);
	if (primary.statusCode === 404 && repoSlug === 'AnnonyWOLFRODA/ASK') {
		const fallback = await fetchSingleGitHubRelease(currentVersion, 'AnnonyWOLFRODA/COCRUTV', timeoutMs);
		return fallback.result;
	}
	return primary.result;
}
