const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runTests } = require('@vscode/test-electron');

function detectVsCodeExecutable() {
	if (process.env.VSCODE_EXECUTABLE_PATH && fs.existsSync(process.env.VSCODE_EXECUTABLE_PATH)) {
		return process.env.VSCODE_EXECUTABLE_PATH;
	}
	const candidates = [];
	if (process.platform === 'win32') {
		const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
		const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
		candidates.push(
			path.join(localAppData, 'Programs', 'Microsoft VS Code', 'Code.exe'),
			path.join(programFiles, 'Microsoft VS Code', 'Code.exe'),
		);
		try {
			const whereOut = execFileSync('where.exe', ['code.cmd'], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] });
			for (const line of whereOut.split(/\r?\n/)) {
				const trimmed = line.trim();
				if (trimmed) {
					const exeCandidate = path.resolve(path.dirname(trimmed), '..', 'Code.exe');
					candidates.push(exeCandidate);
				}
			}
		} catch {
			/* ignore */
		}
	} else if (process.platform === 'darwin') {
		candidates.push('/Applications/Visual Studio Code.app/Contents/MacOS/Electron');
	} else {
		candidates.push('/usr/share/code/code', '/usr/bin/code');
	}
	for (const c of candidates) {
		if (c && fs.existsSync(c)) {
			return c;
		}
	}
	return undefined;
}

async function main() {
	const repoRoot = path.resolve(__dirname, '..');
	const extensionTestsPath = path.join(repoRoot, 'out', 'test', 'vscodeHostSuite.js');
	const vscodeExecutablePath = detectVsCodeExecutable();

	const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'cocrutv-vsc-host-'));
	const workspaceDir = path.join(tmpBase, 'workspace');
	const userDataDir = path.join(tmpBase, 'user-data');
	const extensionsDir = path.join(tmpBase, 'extensions');
	const cocrutvHome = path.join(tmpBase, 'cocrutv-home');
	fs.mkdirSync(path.join(workspaceDir, '.vscode'), { recursive: true });
	fs.mkdirSync(userDataDir, { recursive: true });
	fs.mkdirSync(extensionsDir, { recursive: true });
	fs.mkdirSync(cocrutvHome, { recursive: true });

	fs.writeFileSync(
		path.join(workspaceDir, '.vscode', 'settings.json'),
		JSON.stringify(
			{
				'claude-usage-monitor.daemon.enabled': true,
				'claude-usage-monitor.daemon.host': '127.0.0.1',
				'claude-usage-monitor.daemon.port': 14848,
				'claude-usage-monitor.daemon.token': 'host-test-token',
				'claude-usage-monitor.notifications.desktop': false,
			},
			null,
			2,
		),
		'utf-8',
	);

	try {
		const exitCode = await runTests({
			...(vscodeExecutablePath ? { vscodeExecutablePath } : {}),
			extensionDevelopmentPath: repoRoot,
			extensionTestsPath,
			extensionTestsEnv: {
				COCRUTV_HOME: cocrutvHome,
				COCRUTV_INPROCESS_DAEMON: '1',
			},
			launchArgs: [
				workspaceDir,
				`--user-data-dir=${userDataDir}`,
				`--extensions-dir=${extensionsDir}`,
				'--disable-extensions',
				'--disable-workspace-trust',
				'--skip-welcome',
				'--skip-release-notes',
			],
		});
		if (exitCode !== 0) {
			throw new Error(`VS Code Extension Host tests exited with code ${exitCode}`);
		}
	} finally {
		fs.rmSync(tmpBase, { recursive: true, force: true });
	}
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
