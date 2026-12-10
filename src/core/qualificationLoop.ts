import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { exec } from 'child_process';
import { redactSecrets } from './config';
import type { PolicyEnforcer } from './policyConfig';

export type QualificationGateKind =
	| 'compile'
	| 'test'
	| 'lint'
	| 'contract'
	| 'audit'
	| 'functional'
	| 'visual';

export interface QualificationCriterion {
	id: string;
	kind: QualificationGateKind;
	label: string;
	/** Shell command to execute for deterministic gates (`compile`, `test`, `lint`, `functional`, `visual`). */
	command?: string;
	/** Contract checks: files that MUST exist and optional regex patterns they must match. */
	requiredFiles?: string[];
	requiredPatterns?: Array<{ file: string; pattern: string }>;
	/** For `audit` gate: whether an independent auditor (distinct from author) is mandatory. */
	requireIndependentAuditor?: boolean;
	/** Timeout in ms (default 120000). */
	timeoutMs?: number;
	required?: boolean;
}

export interface QualificationCheckOutcome {
	criterionId: string;
	kind: QualificationGateKind;
	label: string;
	passed: boolean;
	durationMs: number;
	exitCode?: number | null;
	output: string;
	error?: string;
	/** For `audit` checks: records who audited vs who authored. */
	auditorAgent?: string;
	auditorProvider?: string;
}

export interface TestIntegritySnapshot {
	capturedAt: number;
	testFiles: Record<string, { size: number; skipCount: number; testCount: number; sha256: string }>;
}

export interface IntegrityViolation {
	type: 'test_file_deleted' | 'test_count_decreased' | 'skip_marker_added';
	file: string;
	detail: string;
}

export interface QualificationRunReport {
	iteration: number;
	passed: boolean;
	failureSignature: string;
	outcomes: QualificationCheckOutcome[];
	integrityViolations: IntegrityViolation[];
	summary: string;
	timestamp: number;
}

const TEST_FILE_PATTERN = /(?:\.(?:test|spec)\.[jt]sx?$|^test_.*\.py$|_test\.(?:py|go|rs)$|Test\.(?:java|kt)$)/i;
const SKIP_MARKER_REGEX = /\b(?:it|test|describe|suite)\.(?:skip|todo)\s*\(|\bx(?:it|test|describe)\s*\(|@unittest\.skip|@pytest\.mark\.skip|@Disabled\b|@Ignore\b/g;
const TEST_DECL_REGEX = /\b(?:it|test)\s*\(|\bdef\s+test_[a-zA-Z0-9_]+\s*\(|@Test\b/g;

function walkTestFiles(rootDir: string, maxFiles = 200): string[] {
	const results: string[] = [];
	const ignoreDirs = new Set(['.git', 'node_modules', 'dist', 'out', 'build', '.gradle', '.venv', '__pycache__']);
	const visit = (dir: string) => {
		if (results.length >= maxFiles) {
			return;
		}
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (results.length >= maxFiles) {
				break;
			}
			if (entry.isDirectory()) {
				if (!ignoreDirs.has(entry.name)) {
					visit(path.join(dir, entry.name));
				}
			} else if (entry.isFile() && TEST_FILE_PATTERN.test(entry.name)) {
				results.push(path.join(dir, entry.name));
			}
		}
	};
	visit(rootDir);
	return results;
}

/**
 * Captures baseline test suite inventory so qualification loops can detect and reject
 * attempts to delete tests, skip tests, or shrink assertions to force a pass.
 */
export function captureTestIntegritySnapshot(cwd: string): TestIntegritySnapshot {
	const testFiles: TestIntegritySnapshot['testFiles'] = {};
	for (const fullPath of walkTestFiles(cwd)) {
		try {
			const rel = path.relative(cwd, fullPath).replace(/\\/g, '/');
			const raw = fs.readFileSync(fullPath, 'utf-8');
			const sha256 = createHash('sha256').update(raw).digest('hex');
			const skipCount = (raw.match(SKIP_MARKER_REGEX) ?? []).length;
			const testCount = (raw.match(TEST_DECL_REGEX) ?? []).length;
			testFiles[rel] = { size: Buffer.byteLength(raw, 'utf-8'), skipCount, testCount, sha256 };
		} catch {
			/* ignore unreadable file */
		}
	}
	return { capturedAt: Date.now(), testFiles };
}

export function checkTestIntegrity(
	baseline: TestIntegritySnapshot,
	cwd: string,
): IntegrityViolation[] {
	const current = captureTestIntegritySnapshot(cwd);
	const violations: IntegrityViolation[] = [];

	for (const [rel, baseMeta] of Object.entries(baseline.testFiles)) {
		const curMeta = current.testFiles[rel];
		if (!curMeta) {
			violations.push({
				type: 'test_file_deleted',
				file: rel,
				detail: `Existing test file '${rel}' was removed during fix iteration`,
			});
			continue;
		}
		if (curMeta.skipCount > baseMeta.skipCount) {
			violations.push({
				type: 'skip_marker_added',
				file: rel,
				detail: `Skip markers in '${rel}' increased from ${baseMeta.skipCount} to ${curMeta.skipCount}`,
			});
		}
		if (curMeta.testCount < baseMeta.testCount) {
			violations.push({
				type: 'test_count_decreased',
				file: rel,
				detail: `Test cases in '${rel}' decreased from ${baseMeta.testCount} to ${curMeta.testCount}`,
			});
		}
	}

	return violations;
}

function runShellGate(
	command: string,
	cwd: string,
	env: Record<string, string>,
	timeoutMs: number,
): Promise<{ exitCode: number | null; output: string; error?: string }> {
	return new Promise((resolve) => {
		exec(
			command,
			{ cwd, env, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
			(err, stdout, stderr) => {
				const combined = redactSecrets(`${stdout || ''}\n${stderr || ''}`.trim()).slice(0, 8000);
				if (err) {
					const code = typeof err.code === 'number' ? err.code : 1;
					resolve({
						exitCode: code,
						output: combined,
						error: redactSecrets(err.message).slice(0, 500),
					});
					return;
				}
				resolve({ exitCode: 0, output: combined });
			},
		);
	});
}

export function computeFailureSignature(outcomes: QualificationCheckOutcome[], violations: IntegrityViolation[]): string {
	const failing = outcomes
		.filter((o) => !o.passed)
		.map((o) => `${o.criterionId}:${o.kind}:${o.exitCode ?? 'err'}:${o.output.slice(0, 300)}`);
	for (const v of violations) {
		failing.push(`integrity:${v.type}:${v.file}`);
	}
	if (failing.length === 0) {
		return '';
	}
	return createHash('sha256').update(failing.join('\n')).digest('hex').slice(0, 16);
}

/**
 * Evaluates all exit criteria for a task or mission deterministically (zero LLM calls for build/test/lint/contract/visual).
 * For `audit` gates, invokes an injected independent auditor callback that MUST be distinct from the task author.
 */
export async function runQualificationChecks(params: {
	iteration: number;
	cwd: string;
	criteria: QualificationCriterion[];
	enforcer: PolicyEnforcer;
	baselineSnapshot?: TestIntegritySnapshot;
	forbidTestWeakening?: boolean;
	author?: { engine: string; provider: string; sessionId?: string };
	runIndependentAudit?: (criterion: QualificationCriterion) => Promise<{
		passed: boolean;
		output: string;
		auditorAgent: string;
		auditorProvider: string;
		auditorSessionId?: string;
	}>;
}): Promise<QualificationRunReport> {
	const outcomes: QualificationCheckOutcome[] = [];
	const env = params.enforcer.buildSanitizedEnv(process.env);

	for (const c of params.criteria) {
		const started = Date.now();
		if (c.kind === 'contract') {
			const errors: string[] = [];
			for (const rel of c.requiredFiles ?? []) {
				const abs = path.resolve(params.cwd, rel);
				if (!fs.existsSync(abs)) {
					errors.push(`Missing required contract file: ${rel}`);
				}
			}
			for (const pat of c.requiredPatterns ?? []) {
				const abs = path.resolve(params.cwd, pat.file);
				if (!fs.existsSync(abs)) {
					errors.push(`Missing file for contract pattern: ${pat.file}`);
				} else {
					const raw = fs.readFileSync(abs, 'utf-8');
					const re = new RegExp(pat.pattern, 'm');
					if (!re.test(raw)) {
						errors.push(`File '${pat.file}' did not match required contract pattern /${pat.pattern}/`);
					}
				}
			}
			if (c.command) {
				const checkPolicy = params.enforcer.evaluateShellCommand(c.command);
				if (!checkPolicy.allowed) {
					errors.push(`Policy blocked contract command: ${checkPolicy.reason}`);
				} else {
					const shellRes = await runShellGate(c.command, params.cwd, env, c.timeoutMs ?? 120_000);
					if (shellRes.exitCode !== 0) {
						errors.push(shellRes.output || shellRes.error || 'Contract command failed');
					}
				}
			}
			outcomes.push({
				criterionId: c.id,
				kind: c.kind,
				label: c.label,
				passed: errors.length === 0,
				durationMs: Date.now() - started,
				output: errors.length === 0 ? 'All contract assertions satisfied' : errors.join('\n'),
				error: errors.length > 0 ? errors[0] : undefined,
			});
			continue;
		}

		if (c.kind === 'audit') {
			if (!params.runIndependentAudit) {
				outcomes.push({
					criterionId: c.id,
					kind: c.kind,
					label: c.label,
					passed: false,
					durationMs: Date.now() - started,
					output: 'Independent auditor runner not configured',
					error: 'Missing independent auditor callback',
				});
				continue;
			}
			const auditRes = await params.runIndependentAudit(c);
			const requireIndep = c.requireIndependentAuditor !== false;
			const sameAuthor =
				requireIndep &&
				params.author &&
				auditRes.auditorAgent === params.author.engine &&
				auditRes.auditorProvider === params.author.provider &&
				(!auditRes.auditorSessionId || auditRes.auditorSessionId === params.author.sessionId);

			if (sameAuthor) {
				outcomes.push({
					criterionId: c.id,
					kind: c.kind,
					label: c.label,
					passed: false,
					durationMs: Date.now() - started,
					output: `Audit rejected: auditor (${auditRes.auditorProvider}/${auditRes.auditorAgent}) must be independent from author`,
					error: 'Auditor is not independent from task author',
					auditorAgent: auditRes.auditorAgent,
					auditorProvider: auditRes.auditorProvider,
				});
			} else {
				outcomes.push({
					criterionId: c.id,
					kind: c.kind,
					label: c.label,
					passed: auditRes.passed,
					durationMs: Date.now() - started,
					output: redactSecrets(auditRes.output).slice(0, 4000),
					error: auditRes.passed ? undefined : 'Independent audit flagged issues',
					auditorAgent: auditRes.auditorAgent,
					auditorProvider: auditRes.auditorProvider,
				});
			}
			continue;
		}

		// Deterministic command gates: compile, test, lint, functional, visual
		if (!c.command || !c.command.trim()) {
			outcomes.push({
				criterionId: c.id,
				kind: c.kind,
				label: c.label,
				passed: false,
				durationMs: Date.now() - started,
				output: `No command configured for gate '${c.label}'`,
				error: 'Missing gate command',
			});
			continue;
		}

		const policyRes = params.enforcer.evaluateShellCommand(c.command);
		if (!policyRes.allowed) {
			outcomes.push({
				criterionId: c.id,
				kind: c.kind,
				label: c.label,
				passed: false,
				durationMs: Date.now() - started,
				exitCode: 126,
				output: `Blocked by policy: ${policyRes.reason}`,
				error: policyRes.reason,
			});
			continue;
		}

		const shellRes = await runShellGate(c.command, params.cwd, env, c.timeoutMs ?? 120_000);
		outcomes.push({
			criterionId: c.id,
			kind: c.kind,
			label: c.label,
			passed: shellRes.exitCode === 0,
			durationMs: Date.now() - started,
			exitCode: shellRes.exitCode,
			output: shellRes.output,
			error: shellRes.exitCode === 0 ? undefined : shellRes.error || `Exited with code ${shellRes.exitCode}`,
		});
	}

	const integrityViolations =
		params.forbidTestWeakening !== false && params.baselineSnapshot
			? checkTestIntegrity(params.baselineSnapshot, params.cwd)
			: [];

	const requiredOutcomes = outcomes.filter((_, idx) => params.criteria[idx]?.required !== false);
	const allPassed = requiredOutcomes.every((o) => o.passed) && integrityViolations.length === 0;
	const failureSignature = allPassed ? '' : computeFailureSignature(outcomes, integrityViolations);
	const failedLabels = outcomes.filter((o) => !o.passed).map((o) => o.label);
	const summary = allPassed
		? `Qualification iteration #${params.iteration} PASSED (${outcomes.length}/${outcomes.length} checks)`
		: integrityViolations.length > 0
			? `Qualification iteration #${params.iteration} REJECTED (test integrity violation: ${integrityViolations.map((v) => v.detail).join('; ')})`
			: `Qualification iteration #${params.iteration} FAILED: ${failedLabels.join(', ')}`;

	return {
		iteration: params.iteration,
		passed: allPassed,
		failureSignature,
		outcomes,
		integrityViolations,
		summary,
		timestamp: Date.now(),
	};
}

/**
 * Decides the next action after a failed qualification iteration, detecting lack of progress
 * and escalating cleanly to model fallback or human arbitration.
 */
export function decideQualificationEscalation(params: {
	reports: QualificationRunReport[];
	maxIterations: number;
	noProgressThreshold: number;
	hasFallbackCandidate: boolean;
}): 'retry_same' | 'fallback_model' | 'escalate_human' {
	const { reports, maxIterations, noProgressThreshold, hasFallbackCandidate } = params;
	if (reports.length === 0) {
		return 'retry_same';
	}
	const latest = reports[reports.length - 1];
	if (latest.integrityViolations.length > 0) {
		return hasFallbackCandidate ? 'fallback_model' : 'escalate_human';
	}

	// Count trailing identical failure signatures to detect zero-progress loops
	let repeatedCount = 0;
	for (let i = reports.length - 1; i >= 0; i--) {
		if (reports[i].failureSignature && reports[i].failureSignature === latest.failureSignature) {
			repeatedCount++;
		} else {
			break;
		}
	}

	if (repeatedCount >= Math.max(2, noProgressThreshold)) {
		return hasFallbackCandidate ? 'fallback_model' : 'escalate_human';
	}
	if (reports.length >= maxIterations) {
		return hasFallbackCandidate ? 'fallback_model' : 'escalate_human';
	}
	return 'retry_same';
}
