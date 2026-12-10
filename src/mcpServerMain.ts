#!/usr/bin/env node
import { CocrutvCore } from './core/daemon';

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
