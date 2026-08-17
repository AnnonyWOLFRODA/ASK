import * as vscode from 'vscode';
import type { ProviderId } from './providers/types';

export const CONFIG_SECTION = 'claude-usage-monitor';

export type StatusBarMode = '5h' | '7d' | 'both';
export type ColorSource = '5h' | '7d' | 'max';
export type AggregateMode = 'average' | 'max' | 'perProvider';

export interface ExtensionConfig {
	mode: StatusBarMode;
	colorSource: ColorSource;
	aggregate: AggregateMode;
	warningThreshold: number;
	errorThreshold: number;
	clockFormat: 'auto' | '12h' | '24h';
	codexPath: string;
	routaticDbPath: string;
	routaticLimits: { fiveHour: number; weekly: number; monthly: number };
	enabled: Record<ProviderId, boolean>;
}

export function readConfig(): ExtensionConfig {
	const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
	return {
		mode: cfg.get<StatusBarMode>('statusBar', '5h'),
		colorSource: cfg.get<ColorSource>('statusBarColorFrom', 'max'),
		aggregate: cfg.get<AggregateMode>('statusBarAggregate', 'average'),
		warningThreshold: cfg.get<number>('warningThreshold', 60),
		errorThreshold: cfg.get<number>('errorThreshold', 80),
		clockFormat: cfg.get<'auto' | '12h' | '24h'>('clockFormat', 'auto'),
		codexPath: cfg.get<string>('codexPath', ''),
		routaticDbPath: cfg.get<string>('routaticDbPath', ''),
		routaticLimits: {
			fiveHour: cfg.get<number>('routaticLimits.fiveHour', 12),
			weekly: cfg.get<number>('routaticLimits.weekly', 30),
			monthly: cfg.get<number>('routaticLimits.monthly', 60),
		},
		enabled: {
			claude: cfg.get<boolean>('providers.claude.enabled', true),
			codex: cfg.get<boolean>('providers.codex.enabled', true),
			routatic: cfg.get<boolean>('providers.routatic.enabled', true),
		},
	};
}

/** Maps the user-facing window preference onto `selectWindow`'s vocabulary. */
export function windowPreference(source: ColorSource): 'short' | 'long' | 'max' {
	if (source === '5h') {
		return 'short';
	}
	if (source === '7d') {
		return 'long';
	}
	return 'max';
}

export async function setProviderEnabled(id: ProviderId, enabled: boolean): Promise<void> {
	await vscode.workspace
		.getConfiguration()
		.update(`${CONFIG_SECTION}.providers.${id}.enabled`, enabled, vscode.ConfigurationTarget.Global);
}
