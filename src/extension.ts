import * as vscode from 'vscode';
import { CONFIG_SECTION, readConfig, setProviderEnabled } from './config';
import { getDefaultMappings } from './providers/routatic';
import type { ProviderId, ProviderSnapshot } from './providers/types';
import { buildCombined, ProviderRegistry, type CombinedState } from './registry';
import { StatusBarManager } from './statusBar';
import { UsagePanel } from './sessionPopover';

const POLL_INTERVAL_MS = 2 * 60000;
const CACHE_TTL_MS = 115000;
const BACKOFF_STEPS_MS = [4 * 60000, 8 * 60000, 16 * 60000];
const SNAPSHOT_CACHE_KEY = 'usageTracker.snapshots.v3';
const MAPPINGS_KEY = 'claudeUsage.modelMappings';

interface CachedSnapshots {
	fetchedAt: number;
	providers: Record<string, { snapshot: ProviderSnapshot | null; error: string | null }>;
}

/** JSON round-trips turn Dates into strings; put them back. */
function reviveSnapshot(raw: ProviderSnapshot | null): ProviderSnapshot | null {
	if (!raw) {
		return null;
	}
	raw.fetchedAt = new Date(raw.fetchedAt);
	for (const window of raw.windows ?? []) {
		window.resetsAt = window.resetsAt ? new Date(window.resetsAt) : null;
	}
	return raw;
}

export function activate(context: vscode.ExtensionContext) {
	const version =
		(context.extension?.packageJSON?.version as string | undefined) ?? '3.0.0';
	const registry = new ProviderRegistry(version);
	const statusBar = new StatusBarManager();

	function getMappings(): CombinedState['modelMappings'] {
		return context.globalState.get(MAPPINGS_KEY) ?? getDefaultMappings();
	}

	const panel = new UsagePanel(context.extensionUri, async (mappings) => {
		await context.globalState.update(MAPPINGS_KEY, mappings);
		applyState();
	});

	let errorCount = 0;
	let timer: NodeJS.Timeout | null = null;
	let windowFocused = true;

	function applyState(): void {
		const combined = buildCombined(registry, getMappings());
		statusBar.update(combined);
		panel.update(combined);
	}

	async function refresh(): Promise<void> {
		const anyError = await registry.refresh();
		errorCount = anyError ? errorCount + 1 : 0;
		await context.globalState.update(SNAPSHOT_CACHE_KEY, {
			fetchedAt: Date.now(),
			providers: registry.snapshotsForCache(),
		} satisfies CachedSnapshots);
		applyState();
	}

	function scheduleNext(): void {
		if (!windowFocused) {
			return;
		}
		const delay =
			errorCount === 0
				? POLL_INTERVAL_MS
				: BACKOFF_STEPS_MS[Math.min(errorCount - 1, BACKOFF_STEPS_MS.length - 1)];
		timer = setTimeout(async () => {
			await refresh();
			scheduleNext();
		}, delay);
	}

	// Warm start from cache so the bar has a number before the first poll lands.
	const cached = context.globalState.get<CachedSnapshots>(SNAPSHOT_CACHE_KEY);
	if (cached?.providers) {
		for (const [id, entry] of Object.entries(cached.providers)) {
			registry.restoreSnapshot(id as ProviderId, reviveSnapshot(entry.snapshot), entry.error);
		}
		applyState();
		const age = Date.now() - cached.fetchedAt;
		if (age < CACHE_TTL_MS) {
			timer = setTimeout(() => {
				refresh().then(() => scheduleNext());
			}, CACHE_TTL_MS - age);
		} else {
			refresh().then(() => scheduleNext());
		}
	} else {
		statusBar.showInitializing();
		refresh().then(() => scheduleNext());
	}

	const onFocus = vscode.window.onDidChangeWindowState((state) => {
		windowFocused = state.focused;
		if (timer) {
			clearTimeout(timer);
			timer = null;
		}
		if (state.focused) {
			refresh().then(() => scheduleNext());
		}
	});

	// Changing a provider toggle or a path must re-probe, not wait for the poll.
	const onConfig = vscode.workspace.onDidChangeConfiguration(async (e) => {
		if (
			e.affectsConfiguration(`${CONFIG_SECTION}.providers`) ||
			e.affectsConfiguration(`${CONFIG_SECTION}.codexPath`) ||
			e.affectsConfiguration(`${CONFIG_SECTION}.routaticDbPath`)
		) {
			registry.invalidateDetection();
			await refresh();
		} else if (e.affectsConfiguration(`${CONFIG_SECTION}.routaticLimits`)) {
			await refresh();
		}
	});

	const showPopup = vscode.commands.registerCommand('claude-usage-monitor.showPopup', () => {
		panel.show(buildCombined(registry, getMappings()));
	});

	const refreshCmd = vscode.commands.registerCommand('claude-usage-monitor.refresh', async () => {
		if (timer) {
			clearTimeout(timer);
			timer = null;
		}
		registry.invalidateDetection();
		await context.globalState.update(SNAPSHOT_CACHE_KEY, undefined);
		await refresh();
		scheduleNext();
	});

	const toggleProviders = vscode.commands.registerCommand(
		'claude-usage-monitor.toggleProviders',
		async () => {
			const cfg = readConfig();
			const states = registry.states();
			const picked = await vscode.window.showQuickPick(
				states.map((state) => ({
					label: state.label,
					description: state.detected
						? state.enabled
							? 'connected'
							: 'disabled'
						: 'not detected',
					detail: state.detected ? state.error ?? undefined : state.detectionReason,
					picked: state.enabled && state.detected,
					id: state.id,
				})),
				{ canPickMany: true, placeHolder: 'Providers counted in the status bar total' },
			);
			if (!picked) {
				return;
			}
			const chosen = new Set(picked.map((p) => p.id));
			for (const state of states) {
				const next = chosen.has(state.id);
				if (next !== cfg.enabled[state.id]) {
					await setProviderEnabled(state.id, next);
				}
			}
			registry.invalidateDetection();
			await refresh();
		},
	);

	const editMappings = vscode.commands.registerCommand(
		'claude-usage-monitor.editMappings',
		async () => {
			const mappings = getMappings();
			type Item = vscode.QuickPickItem & { mapping: (typeof mappings)[number] | null };
			const items: Item[] = mappings.map((m) => ({
				label: `${m.claudeModel} → ${m.openCodeModel}`,
				description: m.family,
				mapping: m,
			}));
			items.push({ label: '$(add) Add new mapping', description: '', mapping: null });

			const picked = await vscode.window.showQuickPick(items, {
				placeHolder: 'Edit model mappings',
			});
			if (!picked) {
				return;
			}

			if (!picked.mapping) {
				const claude = await vscode.window.showInputBox({
					prompt: 'Claude model name',
					placeHolder: 'claude-opus-5',
				});
				if (!claude) {
					return;
				}
				const openCode = await vscode.window.showInputBox({
					prompt: 'OpenCode model name',
					placeHolder: 'kimi-k3',
				});
				if (!openCode) {
					return;
				}
				const family = await vscode.window.showInputBox({
					prompt: 'Family',
					placeHolder: 'opus',
				});
				if (!family) {
					return;
				}
				mappings.push({ claudeModel: claude, openCodeModel: openCode, family });
			} else {
				const action = await vscode.window.showQuickPick(
					[
						{ label: 'Edit', value: 'edit' },
						{ label: 'Delete', value: 'delete' },
					],
					{ placeHolder: picked.label },
				);
				if (!action) {
					return;
				}
				if (action.value === 'delete') {
					const idx = mappings.indexOf(picked.mapping);
					if (idx >= 0) {
						mappings.splice(idx, 1);
					}
				} else {
					const openCode = await vscode.window.showInputBox({
						prompt: `OpenCode model for ${picked.mapping.claudeModel}`,
						value: picked.mapping.openCodeModel,
					});
					if (openCode) {
						picked.mapping.openCodeModel = openCode;
					}
				}
			}

			await context.globalState.update(MAPPINGS_KEY, mappings);
			applyState();
			vscode.window.showInformationMessage('Model mappings updated');
		},
	);

	context.subscriptions.push(
		{
			dispose: () => {
				if (timer) {
					clearTimeout(timer);
				}
			},
		},
		statusBar,
		panel,
		onFocus,
		onConfig,
		showPopup,
		refreshCmd,
		toggleProviders,
		editMappings,
	);
}

export function deactivate() {}
