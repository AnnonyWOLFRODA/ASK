import * as fs from 'fs';
import * as path from 'path';
import type { KanbanConnector, KanbanStatus, KanbanTask } from './types';

const STATUS_HEADERS: Record<KanbanStatus, string> = {
	todo: '## Todo',
	in_progress: '## In Progress',
	in_review: '## In Review',
	done: '## Done',
};

const HEADER_TO_STATUS: Array<{ pattern: RegExp; status: KanbanStatus }> = [
	{ pattern: /^##\s*(?:todo|to do|backlog|à faire)\b/i, status: 'todo' },
	{ pattern: /^##\s*(?:in[\s_-]?progress|doing|active|en cours)\b/i, status: 'in_progress' },
	{ pattern: /^##\s*(?:in[\s_-]?review|review|qa|validation)\b/i, status: 'in_review' },
	{ pattern: /^##\s*(?:done|completed|closed|termin[ée]s?)\b/i, status: 'done' },
];

export function discoverKanbanFile(workspaceRoot: string, overridePath?: string): string {
	if (overridePath && overridePath.trim()) {
		return path.isAbsolute(overridePath.trim())
			? overridePath.trim()
			: path.resolve(workspaceRoot, overridePath.trim());
	}
	const candidates = [
		path.join(workspaceRoot, 'kanban.md'),
		path.join(workspaceRoot, 'KANBAN.md'),
		path.join(workspaceRoot, 'docs', 'kanban.md'),
		path.join(workspaceRoot, '.ask', 'kanban.md'),
		path.join(workspaceRoot, '.cocrutv', 'kanban.md'),
	];
	for (const c of candidates) {
		if (fs.existsSync(c)) {
			return c;
		}
	}
	return candidates[0];
}

export function parseKanbanMarkdown(content: string): KanbanTask[] {
	const tasks: KanbanTask[] = [];
	let currentStatus: KanbanStatus = 'todo';
	let autoCounter = 1;
	let lastTask: KanbanTask | null = null;

	for (const rawLine of content.split(/\r?\n/)) {
		const line = rawLine.trimEnd();
		const trimmed = line.trim();

		const headerMatch = HEADER_TO_STATUS.find((h) => h.pattern.test(trimmed));
		if (headerMatch) {
			currentStatus = headerMatch.status;
			lastTask = null;
			continue;
		}

		// Match task items: "- [ ] **ID** Title @agent:claude" or "- [x] [ID] Title"
		const taskMatch = trimmed.match(/^[-*]\s+\[([ xX])\]\s+(.+)$/);
		if (taskMatch) {
			const checked = taskMatch[1].toLowerCase() === 'x';
			let body = taskMatch[2].trim();

			let id = '';
			const boldId = body.match(/^\*\*([A-Za-z0-9_-]+)\*\*(?::|\s+-)?\s*(.*)$/);
			const bracketId = body.match(/^\[([A-Za-z0-9_-]+)\]\s*(.*)$/);
			if (boldId) {
				id = boldId[1];
				body = boldId[2].trim();
			} else if (bracketId) {
				id = bracketId[1];
				body = bracketId[2].trim();
			} else {
				id = `LOCAL-${autoCounter++}`;
			}

			let assignedAgentId: string | undefined;
			const agentMatch = body.match(/@agent:([^\s]+)/);
			if (agentMatch) {
				assignedAgentId = agentMatch[1];
				body = body.replace(agentMatch[0], '').trim();
			}

			let priority: KanbanTask['priority'];
			const prioMatch = body.match(/\b(P[0-3])\b/);
			if (prioMatch) {
				priority = prioMatch[1] as KanbanTask['priority'];
				body = body.replace(prioMatch[0], '').trim();
			}

			const labels: string[] = [];
			body = body
				.replace(/#([A-Za-z0-9_-]+)/g, (_m, tag) => {
					labels.push(tag);
					return '';
				})
				.replace(/\s{2,}/g, ' ')
				.trim();

			const task: KanbanTask = {
				id,
				title: body || id,
				status: checked ? 'done' : currentStatus,
				source: 'local',
				assignedAgentId,
				priority,
				labels,
				comments: [],
				commits: [],
				updatedAt: Date.now(),
			};
			tasks.push(task);
			lastTask = task;
			continue;
		}

		// Indented sub-bullet comments under the preceding task
		if (lastTask && /^\s{2,}[-*]\s+/.test(rawLine)) {
			lastTask.comments.push(trimmed.replace(/^[-*]\s+/, ''));
		}
	}

	return tasks;
}

export function serializeKanbanMarkdown(tasks: KanbanTask[], boardTitle = 'ASK Project Kanban'): string {
	const columns: Record<KanbanStatus, KanbanTask[]> = {
		todo: [],
		in_progress: [],
		in_review: [],
		done: [],
	};
	for (const task of tasks) {
		columns[task.status].push(task);
	}

	const lines: string[] = [`# ${boardTitle}`, ''];
	const order: KanbanStatus[] = ['todo', 'in_progress', 'in_review', 'done'];

	for (const status of order) {
		lines.push(STATUS_HEADERS[status]);
		for (const t of columns[status]) {
			const box = status === 'done' ? '[x]' : '[ ]';
			const parts = [`- ${box} **${t.id}** ${t.title}`];
			if (t.priority) {
				parts.push(t.priority);
			}
			for (const lbl of t.labels) {
				parts.push(`#${lbl}`);
			}
			if (t.assignedAgentId) {
				parts.push(`@agent:${t.assignedAgentId}`);
			}
			lines.push(parts.join(' '));
			for (const comment of t.comments) {
				lines.push(`  - ${comment}`);
			}
		}
		lines.push('');
	}

	return lines.join('\n').trimEnd() + '\n';
}

export class LocalKanbanConnector implements KanbanConnector {
	readonly id = 'local' as const;
	readonly label = 'Local kanban.md';

	constructor(private readonly getFilePath: () => string) {}

	getDiagnostics(): { configured: boolean; authMethod: string; guidance: string } {
		const target = this.getFilePath();
		const exists = Boolean(target && fs.existsSync(target));
		return {
			configured: exists,
			authMethod: 'Local workspace file (kanban.md)',
			guidance: exists
				? `Reading local tasks from ${path.basename(target)}.`
				: 'Click "Create kanban.md" to initialize a local Markdown Kanban board in this workspace.',
		};
	}

	filePath(): string {
		return this.getFilePath();
	}

	async isAvailable(): Promise<boolean> {
		return fs.existsSync(this.getFilePath());
	}

	async fetchTasks(): Promise<KanbanTask[]> {
		const file = this.getFilePath();
		if (!fs.existsSync(file)) {
			return [];
		}
		const content = fs.readFileSync(file, 'utf-8');
		return parseKanbanMarkdown(content);
	}

	private writeTasks(tasks: KanbanTask[]): void {
		const file = this.getFilePath();
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, serializeKanbanMarkdown(tasks), 'utf-8');
	}

	async createTask(title: string, status: KanbanStatus = 'todo', idHint?: string): Promise<KanbanTask> {
		const tasks = await this.fetchTasks();
		let nextNum = tasks.length + 1;
		while (tasks.some((t) => t.id === `COCRU-${nextNum}`)) {
			nextNum++;
		}
		const task: KanbanTask = {
			id: idHint || `COCRU-${nextNum}`,
			title: title.trim(),
			status,
			source: 'local',
			labels: [],
			comments: [],
			commits: [],
			updatedAt: Date.now(),
		};
		tasks.push(task);
		this.writeTasks(tasks);
		return task;
	}

	async updateTaskStatus(
		taskId: string,
		status: KanbanStatus,
		summaryComment?: string,
	): Promise<KanbanTask | null> {
		const tasks = await this.fetchTasks();
		const target = tasks.find((t) => t.id.toLowerCase() === taskId.toLowerCase());
		if (!target) {
			return null;
		}
		target.status = status;
		target.updatedAt = Date.now();
		if (summaryComment && summaryComment.trim()) {
			target.comments.push(summaryComment.trim());
		}
		this.writeTasks(tasks);
		return target;
	}

	async assignTask(taskId: string, agentId: string): Promise<KanbanTask | null> {
		const tasks = await this.fetchTasks();
		const target = tasks.find((t) => t.id.toLowerCase() === taskId.toLowerCase());
		if (!target) {
			return null;
		}
		target.assignedAgentId = agentId;
		if (target.status === 'todo') {
			target.status = 'in_progress';
		}
		target.updatedAt = Date.now();
		this.writeTasks(tasks);
		return target;
	}
}
