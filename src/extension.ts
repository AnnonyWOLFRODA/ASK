import * as vscode from 'vscode';
import { fetchUsageData } from './usageClient';
import { fetchOpenCodeUsage, getDefaultMappings } from './routaticClient';
import { StatusBarManager } from './statusBar';
import { UsagePanel } from './sessionPopover';
import { ClaudeUsageData, OpenCodeUsageData, CombinedUsageData, ModelMapping } from './types';

const POLL_INTERVAL_MS = 2 * 60_000;
const CACHE_TTL_MS = 115_000;
const BACKOFF_STEPS_MS = [4 * 60_000, 8 * 60_000, 16 * 60_000];

const CLAUDE_CACHE_KEY = 'claudeUsage.cache';
const OPENCODE_CACHE_KEY = 'openCodeUsage.cache';
const MAPPINGS_KEY = 'claudeUsage.modelMappings';

interface CacheEntry<T> {
	data: T | null;
	error: string | null;
	fetchedAt: number;
}

function reviveClaudeCache(raw: CacheEntry<ClaudeUsageData> | undefined): CacheEntry<ClaudeUsageData> | null {
	if (!raw) { return null; }
	if (raw.data) { raw.data.fetchedAt = new Date(raw.data.fetchedAt); }
	return raw;
}

function reviveOpenCodeCache(raw: CacheEntry<OpenCodeUsageData> | undefined): CacheEntry<OpenCodeUsageData> | null {
	if (!raw) { return null; }
	if (raw.data) { raw.data.fetchedAt = new Date(raw.data.fetchedAt); }
	return raw;
}

export function activate(context: vscode.ExtensionContext) {
	const statusBar = new StatusBarManager();
	const panel = new UsagePanel(context.extensionUri);

	let currentClaude: ClaudeUsageData | null = null;
	let currentOpenCode: OpenCodeUsageData | null = null;
	let claudeError: string | null = null;
	let openCodeError: string | null = null;
	let errorCount = 0;
	let timer: ReturnType<typeof setTimeout> | null = null;
	let windowFocused = true;

	function getMappings(): ModelMapping[] {
		const stored = context.globalState.get<ModelMapping[]>(MAPPINGS_KEY);
		return stored ?? getDefaultMappings();
	}

	function buildCombined(): CombinedUsageData {
		const mappings = getMappings();
		let cumulativeTokens = 0;
		let cumulativeRequests = 0;

		if (currentOpenCode) {
			cumulativeTokens += currentOpenCode.totalInputTokens + currentOpenCode.totalOutputTokens;
			cumulativeRequests += currentOpenCode.totalRequests;
		}

		return {
			claude: currentClaude,
			openCode: currentOpenCode,
			modelMappings: mappings,
			cumulativeTokens,
			cumulativeRequests,
			claudeError,
			openCodeError,
		};
	}

	function applyState() {
		const combined = buildCombined();
		statusBar.update(combined);
		panel.update(combined);
	}

	function scheduleNext() {
		if (!windowFocused) { return; }
		const delay = errorCount === 0
			? POLL_INTERVAL_MS
			: BACKOFF_STEPS_MS[Math.min(errorCount - 1, BACKOFF_STEPS_MS.length - 1)];
		timer = setTimeout(async () => {
			await refresh();
			scheduleNext();
		}, delay);
	}

	async function refresh() {
		let anyError = false;

		const cachedClaude = reviveClaudeCache(context.globalState.get<CacheEntry<ClaudeUsageData>>(CLAUDE_CACHE_KEY));
		if (cachedClaude && (Date.now() - cachedClaude.fetchedAt) < CACHE_TTL_MS) {
			if (cachedClaude.data) { currentClaude = cachedClaude.data; }
			claudeError = cachedClaude.error;
		} else {
			try {
				currentClaude = await fetchUsageData();
				claudeError = null;
				await context.globalState.update(CLAUDE_CACHE_KEY, { data: currentClaude, error: null, fetchedAt: Date.now() });
			} catch (err) {
				anyError = true;
				claudeError = err instanceof Error ? err.message : String(err);
				await context.globalState.update(CLAUDE_CACHE_KEY, { data: null, error: claudeError, fetchedAt: Date.now() });
				console.error('[Claude Usage] Claude API:', claudeError);
			}
		}

		const cachedOC = reviveOpenCodeCache(context.globalState.get<CacheEntry<OpenCodeUsageData>>(OPENCODE_CACHE_KEY));
		if (cachedOC && (Date.now() - cachedOC.fetchedAt) < CACHE_TTL_MS) {
			if (cachedOC.data) { currentOpenCode = cachedOC.data; }
			openCodeError = cachedOC.error;
		} else {
			try {
				const baseUrl = vscode.workspace.getConfiguration('claude-usage-monitor').get<string>('routaticProxyUrl', 'http://127.0.0.1:3445');
				currentOpenCode = await fetchOpenCodeUsage(baseUrl);
				openCodeError = null;
				await context.globalState.update(OPENCODE_CACHE_KEY, { data: currentOpenCode, error: null, fetchedAt: Date.now() });
			} catch (err) {
				anyError = true;
				openCodeError = err instanceof Error ? err.message : String(err);
				await context.globalState.update(OPENCODE_CACHE_KEY, { data: null, error: openCodeError, fetchedAt: Date.now() });
				console.error('[Claude Usage] OpenCode proxy:', openCodeError);
			}
		}

		errorCount = anyError ? errorCount + 1 : 0;
		applyState();
	}

	const cachedClaude = reviveClaudeCache(context.globalState.get<CacheEntry<ClaudeUsageData>>(CLAUDE_CACHE_KEY));
	const cachedOC = reviveOpenCodeCache(context.globalState.get<CacheEntry<OpenCodeUsageData>>(OPENCODE_CACHE_KEY));
	if (cachedClaude?.data || cachedOC?.data) {
		if (cachedClaude?.data) { currentClaude = cachedClaude.data; claudeError = cachedClaude.error; }
		if (cachedOC?.data) { currentOpenCode = cachedOC.data; openCodeError = cachedOC.error; }
		applyState();
		const age = Math.min(
			cachedClaude ? Date.now() - cachedClaude.fetchedAt : Infinity,
			cachedOC ? Date.now() - cachedOC.fetchedAt : Infinity
		);
		if (age < CACHE_TTL_MS) {
			timer = setTimeout(() => { refresh().then(() => scheduleNext()); }, CACHE_TTL_MS - age);
		} else {
			refresh().then(() => scheduleNext());
		}
	} else {
		statusBar.showInitializing();
		refresh().then(() => scheduleNext());
	}

	const onFocus = vscode.window.onDidChangeWindowState((state) => {
		windowFocused = state.focused;
		if (state.focused) {
			if (timer) { clearTimeout(timer); timer = null; }
			refresh().then(() => scheduleNext());
		} else {
			if (timer) { clearTimeout(timer); timer = null; }
		}
	});

	const showPopup = vscode.commands.registerCommand('claude-usage-monitor.showPopup', () => {
		panel.show(buildCombined());
	});

	const refreshCmd = vscode.commands.registerCommand('claude-usage-monitor.refresh', async () => {
		if (timer) { clearTimeout(timer); timer = null; }
		await context.globalState.update(CLAUDE_CACHE_KEY, undefined);
		await context.globalState.update(OPENCODE_CACHE_KEY, undefined);
		await refresh();
		scheduleNext();
	});

	const editMappings = vscode.commands.registerCommand('claude-usage-monitor.editMappings', async () => {
		const mappings = getMappings();
		const items = mappings.map(m => ({
			label: `${m.claudeModel} → ${m.openCodeModel}`,
			description: m.family,
			mapping: m,
		}));
		items.push({ label: '$(add) Add new mapping', description: '', mapping: null as any });

		const picked = await vscode.window.showQuickPick(items, { placeHolder: 'Edit model mappings' });
		if (!picked) { return; }

		if (!picked.mapping) {
			const claude = await vscode.window.showInputBox({ prompt: 'Claude model name', placeHolder: 'claude-opus-4' });
			if (!claude) { return; }
			const opencode = await vscode.window.showInputBox({ prompt: 'OpenCode model name', placeHolder: 'glm-5.1' });
			if (!opencode) { return; }
			const family = await vscode.window.showInputBox({ prompt: 'Family', placeHolder: 'opus' });
			if (!family) { return; }
			mappings.push({ claudeModel: claude, openCodeModel: opencode, family });
		} else {
			const action = await vscode.window.showQuickPick(
				[{ label: 'Edit', value: 'edit' }, { label: 'Delete', value: 'delete' }],
				{ placeHolder: picked.label }
			);
			if (!action) { return; }
			if (action.value === 'delete') {
				const idx = mappings.indexOf(picked.mapping);
				if (idx >= 0) { mappings.splice(idx, 1); }
			} else {
				const opencode = await vscode.window.showInputBox({
					prompt: `OpenCode model for ${picked.mapping.claudeModel}`,
					value: picked.mapping.openCodeModel,
				});
				if (opencode) { picked.mapping.openCodeModel = opencode; }
			}
		}

		await context.globalState.update(MAPPINGS_KEY, mappings);
		applyState();
		vscode.window.showInformationMessage('Model mappings updated');
	});

	context.subscriptions.push(
		{ dispose: () => { if (timer) { clearTimeout(timer); } } },
		statusBar,
		panel,
		onFocus,
		showPopup,
		refreshCmd,
		editMappings,
	);
}

export function deactivate() {}
