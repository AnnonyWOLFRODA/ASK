import * as https from 'https';
import { redactSecrets, type DirectApiKeys } from '../core/config';
import type { StateStore } from '../core/stateStore';
import type {
	DetailSection,
	DetectionResult,
	ProviderSnapshot,
	QuotaWindow,
	StatRow,
	UsageProvider,
} from './types';

export type DirectVendorId = keyof DirectApiKeys;

interface VendorMeta {
	id: DirectVendorId;
	label: string;
	balanceUrl?: string;
	currency: string;
}

const VENDORS: VendorMeta[] = [
	{
		id: 'deepseek',
		label: 'DeepSeek',
		balanceUrl: 'https://api.deepseek.com/user/balance',
		currency: 'USD',
	},
	{
		id: 'kimi',
		label: 'Kimi (Moonshot)',
		balanceUrl: 'https://api.moonshot.cn/v1/users/me/balance',
		currency: 'CNY',
	},
	{
		id: 'minimax',
		label: 'MiniMax',
		currency: 'USD',
	},
	{
		id: 'glm',
		label: 'GLM (Zhipu)',
		currency: 'CNY',
	},
	{
		id: 'qwen',
		label: 'Qwen (DashScope)',
		currency: 'CNY',
	},
];

export interface ParsedBalance {
	availableBalance: number;
	currency: string;
	isAvailable: boolean;
	source: 'api_verified';
}

export interface DeepSeekBalanceResponse {
	is_available?: boolean;
	balance_infos?: Array<{
		currency?: string;
		total_balance?: string;
		granted_balance?: string;
		topped_up_balance?: string;
	}>;
}

export interface MoonshotBalanceResponse {
	code?: number;
	data?: {
		available_balance?: number;
		voucher_balance?: number;
		cash_balance?: number;
	};
	status?: boolean;
}

export function parseDeepSeekBalance(raw: DeepSeekBalanceResponse): ParsedBalance | null {
	const info =
		raw.balance_infos?.find((b) => b.currency === 'USD') ?? raw.balance_infos?.[0];
	if (!info || info.total_balance === undefined) {
		return null;
	}
	const val = Number(info.total_balance);
	if (!Number.isFinite(val)) {
		return null;
	}
	return {
		availableBalance: val,
		currency: info.currency || 'USD',
		isAvailable: raw.is_available !== false && val > 0,
		source: 'api_verified',
	};
}

export function parseMoonshotBalance(raw: MoonshotBalanceResponse): ParsedBalance | null {
	if (!raw.data || typeof raw.data.available_balance !== 'number') {
		return null;
	}
	return {
		availableBalance: raw.data.available_balance,
		currency: 'CNY',
		isAvailable: raw.data.available_balance > 0,
		source: 'api_verified',
	};
}

function httpsGetJson(url: string, bearerToken: string): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const parsed = new URL(url);
		const req = https.get(
			{
				protocol: parsed.protocol,
				hostname: parsed.hostname,
				path: parsed.pathname + parsed.search,
				headers: {
					Authorization: `Bearer ${bearerToken}`,
					Accept: 'application/json',
				},
			},
			(res) => {
				let body = '';
				res.on('data', (chunk) => (body += chunk.toString()));
				res.on('end', () => {
					if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
						try {
							resolve(JSON.parse(body));
						} catch (err) {
							reject(err);
						}
					} else {
						reject(new Error(`HTTP ${res.statusCode}: ${body}`));
					}
				});
			},
		);
		req.on('error', reject);
		req.setTimeout(7000, () => req.destroy(new Error('Request timed out')));
	});
}

function formatCurrency(amount: number, currency: string): string {
	const sym = currency === 'EUR' ? '€' : currency === 'GBP' ? '£' : currency === 'CNY' ? '¥' : '$';
	return `${sym}${amount.toFixed(2)}`;
}

export class DirectApisProvider implements UsageProvider {
	readonly id = 'direct' as const;
	readonly label = 'Direct APIs';

	constructor(
		private readonly getKeys: () => DirectApiKeys,
		private readonly getBudgetUsd: () => number,
		private readonly store?: StateStore,
		private readonly httpGetFn: (url: string, token: string) => Promise<unknown> = httpsGetJson,
	) {}

	private configuredVendors(): Array<{ meta: VendorMeta; key: string }> {
		const keys = this.getKeys();
		return VENDORS.map((meta) => ({ meta, key: (keys[meta.id] || '').trim() })).filter(
			(item) => item.key.length > 0,
		);
	}

	async detect(): Promise<DetectionResult> {
		const configured = this.configuredVendors();
		if (configured.length > 0) {
			return { detected: true };
		}
		return {
			detected: false,
			reason: 'No direct API keys configured (DEEPSEEK_API_KEY, MOONSHOT_API_KEY, MINIMAX_API_KEY, GLM_API_KEY, DASHSCOPE_API_KEY)',
		};
	}

	async fetch(): Promise<ProviderSnapshot> {
		const configured = this.configuredVendors();
		if (configured.length === 0) {
			throw new Error('No direct API keys configured');
		}

		const now = Date.now();
		const monthAgo = now - 30 * 24 * 60 * 60 * 1000;
		const localLogs = this.store?.listDirectUsage(monthAgo) ?? [];
		const budgetUsd = Math.max(1, this.getBudgetUsd());

		const windows: QuotaWindow[] = [];
		const stats: StatRow[] = [];
		const balanceRows: StatRow[] = [];
		const localRows: StatRow[] = [];
		let totalLocalSpendUsd = 0;
		let totalTokens = 0;
		let totalRequests = localLogs.length;

		for (const entry of localLogs) {
			totalLocalSpendUsd += entry.costUsd;
			totalTokens += entry.inputTokens + entry.outputTokens;
		}

		await Promise.all(
			configured.map(async ({ meta, key }) => {
				const vendorLogs = localLogs.filter((l) => l.vendor === meta.id);
				const vendorLocalSpend = vendorLogs.reduce((s, l) => s + l.costUsd, 0);
				localRows.push({
					label: `${meta.label} (Local Tracked)`,
					value:
						vendorLogs.length > 0
							? `$${vendorLocalSpend.toFixed(3)} · ${vendorLogs.length} req`
							: '0 local req',
				});

				if (!meta.balanceUrl) {
					balanceRows.push({
						label: `${meta.label}`,
						value: 'Key active (no balance endpoint — local logs only)',
					});
					return;
				}

				try {
					const raw = await this.httpGetFn(meta.balanceUrl, key);
					const parsed =
						meta.id === 'deepseek'
							? parseDeepSeekBalance(raw as DeepSeekBalanceResponse)
							: parseMoonshotBalance(raw as MoonshotBalanceResponse);

					if (parsed) {
						balanceRows.push({
							label: `${meta.label} (API Verified)`,
							value: `${formatCurrency(parsed.availableBalance, parsed.currency)} remaining`,
						});
						const isUsdComparable = parsed.currency.toUpperCase() === 'USD';
						if (isUsdComparable) {
							const usedAgainstBudget = Math.max(0, budgetUsd - parsed.availableBalance);
							const pct =
								parsed.availableBalance <= 0
									? 100
									: Math.max(0, Math.min(100, (usedAgainstBudget / budgetUsd) * 100));
							windows.push({
								key: `${meta.id}-balance`,
								label: `${meta.label} Balance`,
								scope: 'long',
								percent: Math.round(pct * 10) / 10,
								resetsAt: null,
								detail: `${formatCurrency(parsed.availableBalance, parsed.currency)} left`,
								confidence: 'verified',
							});
						} else {
							// Do not subtract non-USD balances (e.g. CNY) from a USD budget.
							windows.push({
								key: `${meta.id}-balance`,
								label: `${meta.label} Balance`,
								scope: 'long',
								percent: 0,
								resetsAt: null,
								detail: `${formatCurrency(parsed.availableBalance, parsed.currency)} left (${parsed.currency} — quota % unknown)`,
								confidence: 'unknown',
							});
						}
					} else {
						balanceRows.push({
							label: `${meta.label} (API)`,
							value: 'Balance unavailable from response',
						});
					}
				} catch (err) {
					const msg = redactSecrets(err instanceof Error ? err.message : String(err));
					balanceRows.push({
						label: `${meta.label} (API Error)`,
						value: msg.slice(0, 80),
					});
				}
			}),
		);

		const localPct = Math.min(100, Math.round((totalLocalSpendUsd / budgetUsd) * 1000) / 10);
		if (windows.length === 0 || totalLocalSpendUsd > 0) {
			windows.push({
				key: 'direct-local-30d',
				label: 'Direct API Local Spend (30d)',
				scope: 'long',
				percent: localPct,
				resetsAt: null,
				detail:
					totalLocalSpendUsd > 0
						? `$${totalLocalSpendUsd.toFixed(2)} / $${budgetUsd} (est.)`
						: 'quota unknown (no balance API)',
				secondary: windows.length > 0,
				confidence: totalLocalSpendUsd > 0 ? 'estimated' : 'unknown',
			});
		}

		const hasVerified = windows.some((w) => w.confidence === 'verified');
		const hasEstimated = windows.some((w) => w.confidence === 'estimated');
		const quotaStatus = hasVerified ? 'verified' : hasEstimated ? 'estimated' : 'unknown';

		stats.push(
			{ label: 'Configured vendors', value: configured.map((c) => c.meta.label).join(', ') },
			{ label: 'Local tracked spend (30d)', value: `$${totalLocalSpendUsd.toFixed(3)}` },
		);

		const sections: DetailSection[] = [];
		if (balanceRows.length > 0) {
			sections.push({ title: 'API Verified Balances', rows: balanceRows });
		}
		if (localRows.length > 0) {
			sections.push({ title: 'Local Tracked Usage (Logs)', rows: localRows });
		}

		return {
			id: this.id,
			label: this.label,
			windows,
			stats,
			sections,
			plan: `${configured.length} API${configured.length > 1 ? 's' : ''}`,
			quotaStatus,
			requests: totalRequests,
			tokens: totalTokens,
			fetchedAt: new Date(now),
		};
	}
}
