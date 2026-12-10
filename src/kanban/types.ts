export type KanbanStatus = 'todo' | 'in_progress' | 'in_review' | 'done';

export type KanbanSource = 'local' | 'github' | 'linear' | 'notion' | 'cli';

export interface KanbanTask {
	id: string;
	title: string;
	status: KanbanStatus;
	source: KanbanSource;
	project?: string;
	assignedAgentId?: string;
	priority?: 'P0' | 'P1' | 'P2' | 'P3';
	labels: string[];
	comments: string[];
	commits: string[];
	tokensUsed?: number;
	url?: string;
	updatedAt: number;
}

export interface ConnectorDiagnostic {
	configured: boolean;
	authMethod: string;
	guidance: string;
}

export interface KanbanConnector {
	readonly id: KanbanSource;
	readonly label: string;
	isAvailable(): Promise<boolean>;
	getDiagnostics?(): ConnectorDiagnostic;
	fetchTasks(): Promise<KanbanTask[]>;
	createTask(title: string, status?: KanbanStatus, idHint?: string): Promise<KanbanTask>;
	updateTaskStatus(taskId: string, status: KanbanStatus, summaryComment?: string): Promise<KanbanTask | null>;
	assignTask(taskId: string, agentId: string): Promise<KanbanTask | null>;
}
