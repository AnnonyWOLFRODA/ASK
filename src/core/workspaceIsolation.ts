import * as fs from 'fs';
import * as path from 'path';
import { execFileSync } from 'child_process';
import type { SessionLockEngine } from './lockEngine';
import type { GitIsolationPolicy } from './policyConfig';

export interface GitRepoState {
	isGitRepo: boolean;
	repoRoot: string;
	currentBranch: string | null;
	headSha: string | null;
	isDirty: boolean;
}

export interface TaskWorkspaceContext {
	taskId: string;
	strategy: GitIsolationPolicy['strategy'];
	workingDir: string;
	branchName?: string;
	baseBranch?: string;
	worktreePath?: string;
	reservedLocks: Array<{ path: string; fencingToken?: number }>;
	createdWorktree: boolean;
}

export interface StackedPrEntry {
	taskId: string;
	title: string;
	branch: string;
	baseBranch: string;
	commitSha?: string;
	filesChanged: string[];
	stage: string;
}

export interface IntegrationResult {
	ok: boolean;
	integrationBranch?: string;
	integrationWorktree?: string;
	mergedTasks: string[];
	conflicts: Array<{ taskId: string; branch: string; reason: string }>;
	stackedPrManifest: StackedPrEntry[];
}

function runGitSafe(cwd: string, args: string[], timeoutMs = 15000): { ok: boolean; stdout: string; stderr: string } {
	// Hard non-destructive safeguard inside git helper
	const joined = args.join(' ');
	if (/\breset\s+--hard\b/i.test(joined) || /\bclean\s+-[a-z]*f/i.test(joined) || /\bpush\b.*(?:--force|-f\b)/i.test(joined)) {
		throw new Error(`Refused destructive git command: git ${joined}`);
	}
	try {
		const stdout = execFileSync('git', ['-C', cwd, ...args], {
			timeout: timeoutMs,
			encoding: 'utf-8',
			stdio: ['ignore', 'pipe', 'pipe'],
			windowsHide: true,
		});
		return { ok: true, stdout: stdout.trim(), stderr: '' };
	} catch (err) {
		const e = err as { stdout?: string | Buffer; stderr?: string | Buffer; message?: string };
		return {
			ok: false,
			stdout: e.stdout ? String(e.stdout).trim() : '',
			stderr: e.stderr ? String(e.stderr).trim() : (e.message ?? String(err)),
		};
	}
}

export function inspectGitRepo(workspaceRoot: string): GitRepoState {
	const resolved = path.resolve(workspaceRoot);
	const top = runGitSafe(resolved, ['rev-parse', '--show-toplevel']);
	if (!top.ok || !top.stdout) {
		return {
			isGitRepo: false,
			repoRoot: resolved,
			currentBranch: null,
			headSha: null,
			isDirty: false,
		};
	}
	const repoRoot = path.resolve(top.stdout);
	const branchRes = runGitSafe(repoRoot, ['symbolic-ref', '--short', '-q', 'HEAD']);
	const headRes = runGitSafe(repoRoot, ['rev-parse', 'HEAD']);
	const statusRes = runGitSafe(repoRoot, ['status', '--porcelain']);
	return {
		isGitRepo: true,
		repoRoot,
		currentBranch: branchRes.ok && branchRes.stdout ? branchRes.stdout : null,
		headSha: headRes.ok && headRes.stdout ? headRes.stdout : null,
		isDirty: statusRes.ok && statusRes.stdout.length > 0,
	};
}

function sanitizeBranchSegment(raw: string): string {
	return raw
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 40) || 'task';
}

/**
 * Manages concurrent workspace isolation via Git worktrees/branches, write-scope lock reservation,
 * non-destructive commits, progressive integration, and stacked PR metadata.
 * NEVER performs `git reset --hard`, deletes uncommitted user work, or overwrites the user's branch.
 */
export class WorkspaceIsolationManager {
	constructor(private readonly lockEngine: SessionLockEngine) {}

	async prepareTaskWorkspace(params: {
		missionId: string;
		taskId: string;
		agentId: string;
		workspaceRoot: string;
		policy: GitIsolationPolicy;
		writeScopes: string[];
		parentBranch?: string;
		leaseMs?: number;
		immediateLock?: boolean;
	}): Promise<TaskWorkspaceContext> {
		const repo = inspectGitRepo(params.workspaceRoot);
		const shortMission = sanitizeBranchSegment(params.missionId).slice(0, 12);
		const shortTask = sanitizeBranchSegment(params.taskId).slice(0, 24);
		const effectiveStrategy: GitIsolationPolicy['strategy'] =
			repo.isGitRepo && repo.headSha ? params.policy.strategy : 'shared_locked';

		let workingDir = repo.repoRoot;
		let branchName: string | undefined;
		let baseBranch: string | undefined;
		let worktreePath: string | undefined;
		let createdWorktree = false;

		if (effectiveStrategy === 'worktree' && repo.isGitRepo && repo.headSha) {
			const baseRef = params.parentBranch || repo.currentBranch || repo.headSha;
			baseBranch = baseRef;
			branchName = `${params.policy.branchPrefix}${shortMission}/${shortTask}`;
			const wtBase = path.isAbsolute(params.policy.worktreeBaseDir)
				? params.policy.worktreeBaseDir
				: path.join(path.dirname(repo.repoRoot), `${path.basename(repo.repoRoot)}-${params.policy.worktreeBaseDir.replace(/^\.+/, '')}`);
			worktreePath = path.join(wtBase, shortMission, shortTask);
			fs.mkdirSync(path.dirname(worktreePath), { recursive: true });

			if (fs.existsSync(path.join(worktreePath, '.git'))) {
				workingDir = worktreePath;
			} else {
				const branchExists = runGitSafe(repo.repoRoot, ['rev-parse', '--verify', `refs/heads/${branchName}`]).ok;
				const wtArgs = branchExists
					? ['worktree', 'add', worktreePath, branchName]
					: ['worktree', 'add', '-b', branchName, worktreePath, baseRef];
				const addRes = runGitSafe(repo.repoRoot, wtArgs, 20000);
				if (addRes.ok) {
					workingDir = worktreePath;
					createdWorktree = true;
				} else {
					// Fallback safely to shared_locked without disturbing user's checked-out branch
					workingDir = repo.repoRoot;
					branchName = undefined;
					worktreePath = undefined;
				}
			}
		} else if (effectiveStrategy === 'branch' && repo.isGitRepo && repo.headSha && !repo.isDirty) {
			// Only create a branch in-place if the working tree is clean; never overwrite user branch
			baseBranch = params.parentBranch || repo.currentBranch || repo.headSha;
			branchName = `${params.policy.branchPrefix}${shortMission}/${shortTask}`;
			const exists = runGitSafe(repo.repoRoot, ['rev-parse', '--verify', `refs/heads/${branchName}`]).ok;
			if (!exists) {
				runGitSafe(repo.repoRoot, ['branch', branchName, baseBranch]);
			}
			workingDir = repo.repoRoot;
		}

		// Reserve write scopes in the atomic SessionLockEngine so concurrent tasks cannot edit overlapping paths.
		const reservedLocks: Array<{ path: string; fencingToken?: number }> = [];
		const scopesToLock = params.writeScopes.length > 0 ? params.writeScopes : [];
		const lockBaseDir = effectiveStrategy === 'worktree' && worktreePath ? worktreePath : repo.repoRoot;

		for (const rawScope of scopesToLock) {
			const cleanScope = rawScope.replace(/\/\*\*$|\/\*$/, '').replace(/^\.\//, '').trim();
			if (!cleanScope || cleanScope === '*' || cleanScope === '**') {
				continue;
			}
			const acq = await this.lockEngine.acquireLock({
				path: cleanScope,
				agentId: params.agentId,
				agentName: `ASK Task ${params.taskId}`,
				workspace: lockBaseDir,
				reason: `Mission ${params.missionId} task ${params.taskId} write scope`,
				leaseMs: params.leaseMs ?? 10 * 60 * 1000,
				immediate: params.immediateLock ?? true,
			});
			if (!acq.granted) {
				// Release previously acquired locks for this task before failing cleanly
				for (const prev of reservedLocks) {
					this.lockEngine.releaseLock(prev.path, params.agentId, prev.fencingToken, lockBaseDir);
				}
				throw new Error(
					`Write scope conflict on '${cleanScope}' for task ${params.taskId}: ${acq.message}`,
				);
			}
			reservedLocks.push({
				path: acq.lock?.path ?? cleanScope,
				fencingToken: acq.fencingToken,
			});
		}

		return {
			taskId: params.taskId,
			strategy: effectiveStrategy,
			workingDir,
			branchName,
			baseBranch,
			worktreePath,
			reservedLocks,
			createdWorktree,
		};
	}

	/** Lists files modified/added inside a task's working directory (relative POSIX paths). */
	listModifiedFiles(workingDir: string, baseRef?: string): string[] {
		const repo = inspectGitRepo(workingDir);
		if (!repo.isGitRepo) {
			return [];
		}
		const files = new Set<string>();
		const porcelain = runGitSafe(workingDir, ['status', '--porcelain']);
		if (porcelain.ok && porcelain.stdout) {
			for (const line of porcelain.stdout.split(/\r?\n/)) {
				if (line.length >= 4) {
					const rawPath = line.slice(3).trim();
					const finalPath = rawPath.includes(' -> ') ? rawPath.split(' -> ').pop()!.trim() : rawPath;
					if (finalPath) {
						files.add(finalPath.replace(/\\/g, '/'));
					}
				}
			}
		}
		if (baseRef) {
			const diffRes = runGitSafe(workingDir, ['diff', '--name-only', `${baseRef}...HEAD`]);
			if (diffRes.ok && diffRes.stdout) {
				for (const f of diffRes.stdout.split(/\r?\n/)) {
					if (f.trim()) {
						files.add(f.trim().replace(/\\/g, '/'));
					}
				}
			}
		}
		return Array.from(files).sort();
	}

	/** Commits verified task changes inside an isolated worktree branch (never on user's checked-out branch). */
	commitTaskChanges(ctx: TaskWorkspaceContext, message: string): { committed: boolean; commitSha?: string; reason: string } {
		if (ctx.strategy !== 'worktree' || !ctx.worktreePath || !ctx.branchName) {
			return { committed: false, reason: 'Skipping auto-commit outside isolated task worktree' };
		}
		const status = runGitSafe(ctx.worktreePath, ['status', '--porcelain']);
		if (!status.ok || !status.stdout) {
			const head = runGitSafe(ctx.worktreePath, ['rev-parse', 'HEAD']);
			return {
				committed: false,
				commitSha: head.ok ? head.stdout : undefined,
				reason: 'No uncommitted changes in task worktree',
			};
		}
		const addRes = runGitSafe(ctx.worktreePath, ['add', '-A']);
		if (!addRes.ok) {
			return { committed: false, reason: `git add failed: ${addRes.stderr}` };
		}
		const commitRes = runGitSafe(ctx.worktreePath, ['commit', '-m', message, '--no-verify']);
		if (!commitRes.ok) {
			return { committed: false, reason: `git commit failed: ${commitRes.stderr}` };
		}
		const head = runGitSafe(ctx.worktreePath, ['rev-parse', 'HEAD']);
		return {
			committed: true,
			commitSha: head.ok ? head.stdout : undefined,
			reason: `Committed verified changes on ${ctx.branchName}`,
		};
	}

	/** Releases locks reserved by a task without deleting user work or branches. */
	releaseTaskLocks(ctx: TaskWorkspaceContext, agentId: string): void {
		const lockBaseDir = ctx.worktreePath || ctx.workingDir;
		for (const l of ctx.reservedLocks) {
			this.lockEngine.releaseLock(l.path, agentId, l.fencingToken, lockBaseDir);
		}
	}

	/**
	 * Progressively integrates verified task branches onto a dedicated mission integration worktree/branch
	 * (NEVER overwriting or checking out onto the user's current branch).
	 */
	integrateMissionBranches(params: {
		missionId: string;
		workspaceRoot: string;
		policy: GitIsolationPolicy;
		orderedTasks: Array<{
			taskId: string;
			title: string;
			branchName?: string;
			baseBranch?: string;
			commitSha?: string;
			filesChanged: string[];
			stage: string;
		}>;
	}): IntegrationResult {
		const repo = inspectGitRepo(params.workspaceRoot);
		const stackedPrManifest: StackedPrEntry[] = params.orderedTasks
			.filter((t) => Boolean(t.branchName))
			.map((t) => ({
				taskId: t.taskId,
				title: t.title,
				branch: t.branchName!,
				baseBranch: t.baseBranch || repo.currentBranch || 'main',
				commitSha: t.commitSha,
				filesChanged: t.filesChanged,
				stage: t.stage,
			}));

		const taskBranches = params.orderedTasks.filter((t) => Boolean(t.branchName));
		if (!repo.isGitRepo || !repo.headSha || taskBranches.length === 0) {
			return {
				ok: true,
				mergedTasks: params.orderedTasks.map((t) => t.taskId),
				conflicts: [],
				stackedPrManifest,
			};
		}

		const shortMission = sanitizeBranchSegment(params.missionId).slice(0, 12);
		const integrationBranch = `${params.policy.integrationBranchPrefix}${shortMission}`;
		const wtBase = path.isAbsolute(params.policy.worktreeBaseDir)
			? params.policy.worktreeBaseDir
			: path.join(path.dirname(repo.repoRoot), `${path.basename(repo.repoRoot)}-${params.policy.worktreeBaseDir.replace(/^\.+/, '')}`);
		const integrationWorktree = path.join(wtBase, shortMission, '_integration');
		fs.mkdirSync(path.dirname(integrationWorktree), { recursive: true });

		if (!fs.existsSync(path.join(integrationWorktree, '.git'))) {
			const exists = runGitSafe(repo.repoRoot, ['rev-parse', '--verify', `refs/heads/${integrationBranch}`]).ok;
			const baseRef = repo.currentBranch || repo.headSha;
			const wtArgs = exists
				? ['worktree', 'add', integrationWorktree, integrationBranch]
				: ['worktree', 'add', '-b', integrationBranch, integrationWorktree, baseRef];
			const addRes = runGitSafe(repo.repoRoot, wtArgs, 20000);
			if (!addRes.ok) {
				return {
					ok: false,
					integrationBranch,
					mergedTasks: [],
					conflicts: [{ taskId: '_integration', branch: integrationBranch, reason: addRes.stderr }],
					stackedPrManifest,
				};
			}
		}

		const mergedTasks: string[] = [];
		const conflicts: Array<{ taskId: string; branch: string; reason: string }> = [];

		for (const t of taskBranches) {
			const mergeRes = runGitSafe(integrationWorktree, [
				'merge',
				'--no-ff',
				'--no-edit',
				t.branchName!,
			]);
			if (mergeRes.ok) {
				mergedTasks.push(t.taskId);
			} else {
				// Cleanly abort the failed merge inside the isolated integration worktree only
				runGitSafe(integrationWorktree, ['merge', '--abort']);
				conflicts.push({
					taskId: t.taskId,
					branch: t.branchName!,
					reason: mergeRes.stderr || 'Merge conflict during progressive integration',
				});
			}
		}

		return {
			ok: conflicts.length === 0,
			integrationBranch,
			integrationWorktree,
			mergedTasks,
			conflicts,
			stackedPrManifest,
		};
	}

	/** Removes clean mission worktrees on explicit cleanup (never deletes dirty worktrees). */
	cleanupCleanWorktree(repoRoot: string, worktreePath: string): { removed: boolean; reason: string } {
		if (!fs.existsSync(worktreePath)) {
			return { removed: false, reason: 'Worktree path does not exist' };
		}
		const status = runGitSafe(worktreePath, ['status', '--porcelain']);
		if (status.ok && status.stdout.length > 0) {
			return { removed: false, reason: 'Refused to remove worktree with uncommitted changes' };
		}
		const res = runGitSafe(repoRoot, ['worktree', 'remove', worktreePath]);
		return res.ok
			? { removed: true, reason: `Removed clean worktree ${worktreePath}` }
			: { removed: false, reason: res.stderr };
	}
}
