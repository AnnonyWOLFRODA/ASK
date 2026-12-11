#!/usr/bin/env node
import { CocrutvCore } from './core/daemon';

let started = false;

export function startMcpServerMain(): void {
	if (started) {
		return;
	}
	started = true;
	const core = new CocrutvCore();
	const stop = core.mcp.startStdio();

	const shutdown = () => {
		stop();
		core.dispose();
		process.exit(0);
	};

	process.on('SIGINT', shutdown);
	process.on('SIGTERM', shutdown);
	process.stdin.on('end', shutdown);
}

export function main(): void {
	startMcpServerMain();
}

if (require.main === module) {
	startMcpServerMain();
}
