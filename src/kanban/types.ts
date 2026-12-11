export type KanbanStatus = 'todo' | 'in_progress' | 'in_review' | 'done';

export type KanbanSource = 'local' | 'github' | 'linear' | 'notion' | 'cli';

export interface KanbanProjectRef {
	projectId: string;
	projectTitle: string;
	owner?: string;
	projectNumber?: number;
	statusColumn?: string;
	url?: string;
}

export interface KanbanTask {
	id: string;
	/** Stable canonical identifier across multi-repo/multi-project aggregations (e.g. `github:owner/repo#42`). */
	stableKey?: string;
	title: string;
	status: KanbanStatus;
	source: KanbanSource;
	/** Primary project/board label (or repository name). */
	project?: string;
	/** Source repository (`owner/repo`) for GitHub items. */
	repo?: string;
	/** All GitHub Projects v2 memberships & per-project column metadata preserved across deduplication. */
	projectRefs?: KanbanProjectRef[];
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
	discoveredRepos?: string[];
	discoveredProjects?: string[];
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
