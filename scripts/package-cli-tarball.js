#!/usr/bin/env node
/**
 * Builds a self-contained, zero-VS-Code, zero-npm-install CLI & MCP runtime archive
 * (`ask-cli-<version>.tar.gz` + `.sha256`) for Linux, Ubuntu VPS, WSL, and macOS.
 *
 * Requires ONLY Node.js >= 20 (22.5+ recommended for native SQLite WAL) and Git on the target host.
 */
const { execFileSync } = require('child_process');
const { createHash } = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const repoRoot = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf-8'));
const version = pkg.version;
const bundleName = `ask-cli-${version}`;
const outTarGz = path.join(repoRoot, `${bundleName}.tar.gz`);
const outSha = path.join(repoRoot, `${bundleName}.tar.gz.sha256`);

const requiredFiles = [
	'dist/cli.js',
	'dist/mcp-server.js',
	'scripts/install-ask.sh',
	'scripts/install-ask.ps1',
	'LICENSE',
	'README.md',
	'CHANGELOG.md',
];

for (const rel of requiredFiles) {
	if (!fs.existsSync(path.join(repoRoot, rel))) {
		console.error(`[package-cli-tarball] Missing required file: ${rel}. Run 'npm run package' first.`);
		process.exit(1);
	}
}

const stageBase = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-cli-stage-'));
const stageDir = path.join(stageBase, bundleName);
fs.mkdirSync(stageDir, { recursive: true });

function copyRecursive(src, dst) {
	const st = fs.statSync(src);
	if (st.isDirectory()) {
		fs.mkdirSync(dst, { recursive: true });
		for (const entry of fs.readdirSync(src)) {
			copyRecursive(path.join(src, entry), path.join(dst, entry));
		}
	} else {
		fs.mkdirSync(path.dirname(dst), { recursive: true });
		fs.copyFileSync(src, dst);
	}
}

try {
	for (const rel of requiredFiles) {
		copyRecursive(path.join(repoRoot, rel), path.join(stageDir, rel));
	}
	if (fs.existsSync(path.join(repoRoot, 'assets'))) {
		copyRecursive(path.join(repoRoot, 'assets'), path.join(stageDir, 'assets'));
	}
	// Strip CR on POSIX installer so Ubuntu/Linux bash runs it cleanly even when built on Windows
	const shPath = path.join(stageDir, 'scripts', 'install-ask.sh');
	fs.writeFileSync(shPath, fs.readFileSync(shPath, 'utf-8').replace(/\r\n/g, '\n'), 'utf-8');
	try {
		fs.chmodSync(shPath, 0o755);
	} catch {
		/* Windows */
	}

	// Minimal standalone metadata file (no VS Code manifest needed)
	fs.writeFileSync(
		path.join(stageDir, 'VERSION'),
		`${version}\n`,
		'utf-8',
	);

	// Use tar (available on Linux, macOS, and Windows 10/11 bsdtar)
	execFileSync('tar', ['-czf', outTarGz, '-C', stageBase, bundleName], { stdio: 'inherit' });

	const sha = createHash('sha256').update(fs.readFileSync(outTarGz)).digest('hex');
	fs.writeFileSync(outSha, `${sha}  ${bundleName}.tar.gz\n`, 'utf-8');

	const sizeKb = (fs.statSync(outTarGz).size / 1024).toFixed(1);
	console.log(`[ASK] Packaged standalone CLI bundle: ${path.basename(outTarGz)} (${sizeKb} KB)`);
	console.log(`[ASK] SHA-256: ${sha}`);
} finally {
	fs.rmSync(stageBase, { recursive: true, force: true });
}
