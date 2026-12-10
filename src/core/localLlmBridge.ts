import * as http from 'http';
import * as https from 'https';

export interface CompressedContextResult {
	summary: string;
	originalChars: number;
	compressedChars: number;
	estimatedTokensSaved: number;
	usedLocalLlm: boolean;
	modelUsed: string;
}

export interface BlockerClassification {
	severity: 'low' | 'medium' | 'high' | 'critical';
	notifyMobile: boolean;
	reason: string;
	usedLocalLlm: boolean;
}

function estimateTokens(text: string): number {
	return Math.ceil(text.length / 4);
}

/**
 * Deterministic fast fallback log compressor: strips repetitive noise/frames
 * and isolates root errors, failing assertions, and referenced file paths.
 */
export function heuristicSummarizeErrorLog(rawLog: string, maxLines = 12): string {
	const lines = rawLog.split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.trim().length > 0);
	if (lines.length <= maxLines) {
		return lines.join('\n');
	}

	const errorLines: string[] = [];
	const locationLines: string[] = [];
	const seen = new Set<string>();

	for (const line of lines) {
		const norm = line.trim();
		if (seen.has(norm)) {
			continue;
		}
		if (/(?:error|exception|fatal|failed|assertionerror|typeerror|syntaxerror|enoent|econnrefused|panic|traceback)/i.test(norm)) {
			seen.add(norm);
			errorLines.push(norm);
		} else if (/(?:\.[a-z]{1,4}:\d+(?::\d+)?|\bat\s+\S+)/i.test(norm) && !/node_modules/.test(norm)) {
			seen.add(norm);
			locationLines.push(norm);
		}
	}

	const out: string[] = [];
	out.push(`[Compressed ${lines.length} log lines]`);
	for (const l of errorLines.slice(0, Math.max(3, Math.floor(maxLines * 0.6)))) {
		out.push(l);
	}
	for (const l of locationLines.slice(0, Math.max(2, maxLines - out.length - 1))) {
		out.push(`  ${l}`);
	}
	if (out.length === 1) {
		// Fallback to head + tail when no structured error tokens matched
		const half = Math.max(2, Math.floor((maxLines - 2) / 2));
		out.push(...lines.slice(0, half), '  ...', ...lines.slice(-half));
	}
	return out.slice(0, maxLines + 1).join('\n');
}

export function heuristicSummarizeGitDiff(rawDiff: string): string {
	const lines = rawDiff.split(/\r?\n/);
	const files: Array<{ file: string; added: number; removed: number }> = [];
	let current: { file: string; added: number; removed: number } | null = null;

	for (const line of lines) {
		if (line.startsWith('diff --git ')) {
			const match = line.match(/\sb\/(.+)$/);
			current = { file: match ? match[1] : line.slice(11), added: 0, removed: 0 };
			files.push(current);
		} else if (line.startsWith('+++ b/') && !current) {
			current = { file: line.slice(6), added: 0, removed: 0 };
			files.push(current);
		} else if (current) {
			if (line.startsWith('+') && !line.startsWith('+++')) {
				current.added += 1;
			} else if (line.startsWith('-') && !line.startsWith('---')) {
				current.removed += 1;
			}
		}
	}

	if (files.length === 0) {
		return rawDiff.slice(0, 500);
	}

	const totalAdd = files.reduce((s, f) => s + f.added, 0);
	const totalDel = files.reduce((s, f) => s + f.removed, 0);
	const summaryLines = [
		`Diff summary: ${files.length} file(s) changed (+${totalAdd} / -${totalDel} lines)`,
		...files.slice(0, 20).map((f) => `- ${f.file}: +${f.added}/-${f.removed}`),
	];
	if (files.length > 20) {
		summaryLines.push(`... and ${files.length - 20} more file(s)`);
	}
	return summaryLines.join('\n');
}

export function heuristicClassifyBlocker(description: string): BlockerClassification {
	const text = description.toLowerCase();
	if (/(?:exhausted|data loss|delete|production|crash|panic|security|credential|fatal|conflict)/i.test(text)) {
		return {
			severity: 'critical',
			notifyMobile: true,
			reason: 'High-impact blocker or destructive/critical error detected',
			usedLocalLlm: false,
		};
	}
	if (/(?:waiting|approval|confirm|blocked|401|403|failed|error|timeout)/i.test(text)) {
		return {
			severity: 'high',
			notifyMobile: true,
			reason: 'Agent requires user intervention or encountered a blocking error',
			usedLocalLlm: false,
		};
	}
	if (/(?:warning|retry|slow|threshold)/i.test(text)) {
		return {
			severity: 'medium',
			notifyMobile: false,
			reason: 'Recoverable warning condition',
			usedLocalLlm: false,
		};
	}
	return {
		severity: 'low',
		notifyMobile: false,
		reason: 'Informational status update',
		usedLocalLlm: false,
	};
}

/**
 * Optional local 4B-8B LLM context pre-processor (Ollama / OpenAI-compatible)
 * with fast deterministic local fallback when Ollama is offline.
 */
export class LocalLlmBridge {
	constructor(
		private readonly getOllamaUrl: () => string,
		private readonly getModel: () => string,
	) {}

	private async queryOllama(prompt: string): Promise<string | null> {
		const baseUrl = (this.getOllamaUrl() || '').trim();
		const model = (this.getModel() || '').trim();
		if (!baseUrl || !model) {
			return null;
		}
		try {
			const url = new URL('/api/generate', baseUrl);
			const payload = JSON.stringify({
				model,
				prompt,
				stream: false,
				options: { temperature: 0.1, num_predict: 300 },
			});
			const transport = url.protocol === 'https:' ? https : http;
			const responseText = await new Promise<string>((resolve, reject) => {
				const req = transport.request(
					url,
					{
						method: 'POST',
						headers: {
							'Content-Type': 'application/json',
							'Content-Length': Buffer.byteLength(payload),
						},
					},
					(res) => {
						let body = '';
						res.on('data', (chunk) => (body += chunk.toString()));
						res.on('end', () => {
							if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
								resolve(body);
							} else {
								reject(new Error(`HTTP ${res.statusCode}`));
							}
						});
					},
				);
				req.on('error', reject);
				req.setTimeout(3500, () => req.destroy(new Error('Ollama timeout')));
				req.write(payload);
				req.end();
			});
			const parsed = JSON.parse(responseText) as { response?: string };
			return parsed.response?.trim() || null;
		} catch {
			return null;
		}
	}

	async summarizeErrorLog(rawLog: string, maxLines = 12): Promise<CompressedContextResult> {
		const inputSlice = rawLog.slice(0, 24000);
		const llmOut = await this.queryOllama(
			`Summarize this developer error log into at most ${maxLines} concise lines stating root cause and exact file/line locations:\n\n${inputSlice}`,
		);
		const summary = llmOut || heuristicSummarizeErrorLog(rawLog, maxLines);
		const saved = Math.max(0, estimateTokens(rawLog) - estimateTokens(summary));
		return {
			summary,
			originalChars: rawLog.length,
			compressedChars: summary.length,
			estimatedTokensSaved: saved,
			usedLocalLlm: Boolean(llmOut),
			modelUsed: llmOut ? this.getModel() : 'heuristic-local',
		};
	}

	async summarizeGitDiff(rawDiff: string): Promise<CompressedContextResult> {
		const inputSlice = rawDiff.slice(0, 24000);
		const llmOut = await this.queryOllama(
			`Provide a concise technical handoff summary of these git diff changes for another coding agent:\n\n${inputSlice}`,
		);
		const summary = llmOut || heuristicSummarizeGitDiff(rawDiff);
		const saved = Math.max(0, estimateTokens(rawDiff) - estimateTokens(summary));
		return {
			summary,
			originalChars: rawDiff.length,
			compressedChars: summary.length,
			estimatedTokensSaved: saved,
			usedLocalLlm: Boolean(llmOut),
			modelUsed: llmOut ? this.getModel() : 'heuristic-local',
		};
	}

	async classifyBlockerSeverity(description: string): Promise<BlockerClassification> {
		const llmOut = await this.queryOllama(
			`Classify severity as one of low, medium, high, critical and reply JSON {"severity":"...","notifyMobile":true|false,"reason":"..."} for: ${description.slice(0, 1500)}`,
		);
		if (llmOut) {
			try {
				const match = llmOut.match(/\{[\s\S]*\}/);
				if (match) {
					const parsed = JSON.parse(match[0]);
					if (['low', 'medium', 'high', 'critical'].includes(parsed.severity)) {
						return {
							severity: parsed.severity,
							notifyMobile: Boolean(parsed.notifyMobile),
							reason: String(parsed.reason || 'Classified by local LLM'),
							usedLocalLlm: true,
						};
					}
				}
			} catch {
				/* fall back to heuristic */
			}
		}
		return heuristicClassifyBlocker(description);
	}
}
