export interface QuotaBucket {
	utilization: number;
	resetsAt: string;
}

export interface ExtraUsage {
	isEnabled: boolean;
	monthlyLimit: number | null;
	usedCredits: number | null;
	utilization: number | null;
	currency: string | null;
}

export interface ClaudeUsageData {
	fiveHour: QuotaBucket | null;
	sevenDay: QuotaBucket | null;
	sevenDaySonnet: QuotaBucket | null;
	sevenDayOpus: QuotaBucket | null;
	sevenDayOauthApps: QuotaBucket | null;
	extraUsage: ExtraUsage | null;
	fetchedAt: Date;
}

export interface ModelPerfStats {
	model: string;
	count: number;
	success: number;
	failed: number;
	avgMs: number;
	p50Ms: number;
	p90Ms: number;
	p99Ms: number;
}

export interface HistoryEntry {
	id: number;
	model: string;
	provider: string;
	scenario: string;
	startTime: string;
	durationMs: number;
	inputTokens: number;
	outputTokens: number;
	streaming: boolean;
	success: boolean;
}

export interface CostBucket {
	spent: number;
	limit: number;
	percentage: number;
	resetsAt: Date;
	label: string;
}

export interface OpenCodeUsageData {
	proxyRunning: boolean;
	totalRequests: number;
	totalSuccess: number;
	totalFailed: number;
	modelCounts: Record<string, number>;
	modelPerf: ModelPerfStats[];
	recentHistory: HistoryEntry[];
	totalInputTokens: number;
	totalOutputTokens: number;
	fiveHour: CostBucket | null;
	weekly: CostBucket | null;
	monthly: CostBucket | null;
	fetchedAt: Date;
}

export interface ModelMapping {
	claudeModel: string;
	openCodeModel: string;
	family: string;
}

export interface CombinedUsageData {
	claude: ClaudeUsageData | null;
	openCode: OpenCodeUsageData | null;
	modelMappings: ModelMapping[];
	cumulativeTokens: number;
	cumulativeRequests: number;
	claudeError: string | null;
	openCodeError: string | null;
}

export type UsageData = ClaudeUsageData;
