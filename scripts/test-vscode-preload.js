/**
 * Lightweight `vscode` module mock preloaded ONLY during headless `node --test` unit runs
 * (`npm run test:unit`). Real VS Code Extension Host tests (`npm run test:vscode`) run
 * against the genuine VS Code API without this preload.
 */
const Module = require('module');

class ThemeColor {
	constructor(id) {
		this.id = id;
	}
}

class MarkdownString {
	constructor(value = '') {
		this.value = value;
		this.supportThemeIcons = false;
	}
}

const Uri = {
	file(p) {
		return { scheme: 'file', fsPath: p, path: p };
	},
	joinPath(base, ...segments) {
		return {
			scheme: 'file',
			fsPath: [base.fsPath, ...segments].join('/'),
			path: [base.path, ...segments].join('/'),
		};
	},
};

const vscodeMock = {
	ThemeColor,
	MarkdownString,
	StatusBarAlignment: { Left: 1, Right: 2 },
	ViewColumn: { One: 1, Two: 2 },
	ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
	Uri,
	workspace: {
		workspaceFolders: [],
		getConfiguration() {
			return {
				get(_key, def) {
					return def;
				},
				inspect() {
					return undefined;
				},
				async update() {},
			};
		},
		onDidChangeConfiguration() {
			return { dispose() {} };
		},
		async openTextDocument(opts) {
			return { getText: () => (opts && opts.content) || '', uri: Uri.file('untitled') };
		},
	},
	window: {
		createStatusBarItem() {
			return {
				show() {},
				dispose() {},
				text: '',
				tooltip: '',
				backgroundColor: undefined,
				command: '',
			};
		},
		createWebviewPanel() {
			return {
				webview: {
					html: '',
					postMessage() {},
					onDidReceiveMessage() {
						return { dispose() {} };
					},
				},
				onDidDispose() {
					return { dispose() {} };
				},
				reveal() {},
				dispose() {},
			};
		},
		onDidChangeWindowState() {
			return { dispose() {} };
		},
		async showInformationMessage() {},
		async showWarningMessage() {},
		async showErrorMessage() {},
		async showTextDocument() {},
		async showQuickPick() {
			return undefined;
		},
		async showInputBox() {
			return undefined;
		},
	},
	commands: {
		registerCommand() {
			return { dispose() {} };
		},
		async executeCommand() {},
		async getCommands() {
			return [];
		},
	},
	env: {
		clipboard: {
			async writeText() {},
			async readText() {
				return '';
			},
		},
	},
	authentication: {
		async getSession() {
			return undefined;
		},
	},
};

const origLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
	if (request === 'vscode') {
		return vscodeMock;
	}
	return origLoad.apply(this, arguments);
};
