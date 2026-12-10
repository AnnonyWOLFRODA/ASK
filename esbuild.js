const esbuild = require('esbuild');
const fs = require('fs');
const path = require('path');

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

/** Resources and generic bundled assets are referenced from dist/, so copy them next to it. */
function copyDirRecursive(src, dest) {
	if (!fs.existsSync(src)) {
		return;
	}
	fs.mkdirSync(dest, { recursive: true });
	for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
		const srcPath = path.join(src, entry.name);
		const destPath = path.join(dest, entry.name);
		if (entry.isDirectory()) {
			copyDirRecursive(srcPath, destPath);
		} else {
			fs.copyFileSync(srcPath, destPath);
		}
	}
}

function copyResources() {
	copyDirRecursive(path.join(__dirname, 'resources'), path.join(__dirname, 'dist', 'resources'));
	copyDirRecursive(path.join(__dirname, 'assets'), path.join(__dirname, 'dist', 'assets'));
}

async function main() {
	const extCtx = await esbuild.context({
		entryPoints: ['src/extension.ts'],
		bundle: true,
		format: 'cjs',
		minify: production,
		sourcemap: !production,
		sourcesContent: false,
		platform: 'node',
		target: 'node18',
		outfile: 'dist/extension.js',
		external: ['vscode', 'node:sqlite'],
		logLevel: 'info',
	});

	const cliCtx = await esbuild.context({
		entryPoints: ['src/cli.ts'],
		bundle: true,
		format: 'cjs',
		minify: production,
		sourcemap: !production,
		sourcesContent: false,
		platform: 'node',
		target: 'node18',
		outfile: 'dist/cli.js',
		external: ['node:sqlite'],
		logLevel: 'info',
	});

	const mcpCtx = await esbuild.context({
		entryPoints: ['src/mcpServerMain.ts'],
		bundle: true,
		format: 'cjs',
		minify: production,
		sourcemap: !production,
		sourcesContent: false,
		platform: 'node',
		target: 'node18',
		outfile: 'dist/mcp-server.js',
		external: ['node:sqlite'],
		logLevel: 'info',
	});

	copyResources();

	if (watch) {
		await Promise.all([extCtx.watch(), cliCtx.watch(), mcpCtx.watch()]);
	} else {
		await Promise.all([extCtx.rebuild(), cliCtx.rebuild(), mcpCtx.rebuild()]);
		await Promise.all([extCtx.dispose(), cliCtx.dispose(), mcpCtx.dispose()]);
	}
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
