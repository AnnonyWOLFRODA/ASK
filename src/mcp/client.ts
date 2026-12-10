import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import * as http from 'http';
import * as https from 'https';
import type { JsonRpcResponse } from './server';

export interface ExternalMcpServerConfig {
	name: string;
	transport: 'stdio' | 'http';
	command?: string;
	args?: string[];
	env?: Record<string, string>;
	url?: string;
	headers?: Record<string, string>;
}

export interface RemoteMcpTool {
	name: string;
	description?: string;
	inputSchema?: Record<string, unknown>;
}

/**
 * Lightweight MCP Client capable of connecting to external stdio or HTTP MCP
 * servers (GitHub, Linear, Notion, PostgreSQL, etc.).
 */
export class McpClient {
	private child: ChildProcessWithoutNullStreams | null = null;
	private nextId = 1;
	private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
	private stdoutBuf = '';
	private initialized = false;

	constructor(private readonly config: ExternalMcpServerConfig) {}

	async connect(): Promise<void> {
		if (this.initialized) {
			return;
		}
		if (this.config.transport === 'stdio') {
			if (!this.config.command) {
				throw new Error(`MCP server ${this.config.name}: missing command`);
			}
			this.child = spawn(this.config.command, this.config.args ?? [], {
				stdio: ['pipe', 'pipe', 'pipe'],
				env: { ...process.env, ...(this.config.env ?? {}) },
			});
			this.child.stdout.on('data', (chunk: Buffer) => {
				this.stdoutBuf += chunk.toString();
				let nl: number;
				while ((nl = this.stdoutBuf.indexOf('\n')) >= 0) {
					const line = this.stdoutBuf.slice(0, nl).trim();
					this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
					if (!line) {
						continue;
					}
					try {
						const msg = JSON.parse(line) as JsonRpcResponse;
						if (typeof msg.id === 'number') {
							const waiter = this.pending.get(msg.id);
							if (waiter) {
								this.pending.delete(msg.id);
								if (msg.error) {
									waiter.reject(new Error(msg.error.message));
								} else {
									waiter.resolve(msg.result);
								}
							}
						}
					} catch {
						/* ignore log noise */
					}
				}
			});
			this.child.on('exit', () => {
				for (const [, waiter] of this.pending) {
					waiter.reject(new Error(`MCP server ${this.config.name} exited`));
				}
				this.pending.clear();
				this.initialized = false;
			});
		}

		await this.request('initialize', {
			protocolVersion: '2024-11-05',
			capabilities: {},
			clientInfo: { name: 'cocrutv-mcp-client', version: '3.1.0' },
		});
		await this.notify('notifications/initialized', {});
		this.initialized = true;
	}

	private async notify(method: string, params: Record<string, unknown>): Promise<void> {
		const msg = { jsonrpc: '2.0', method, params };
		if (this.config.transport === 'stdio' && this.child) {
			this.child.stdin.write(JSON.stringify(msg) + '\n');
		}
	}

	async request<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
		const id = this.nextId++;
		const payload = { jsonrpc: '2.0', id, method, params };

		if (this.config.transport === 'http') {
			if (!this.config.url) {
				throw new Error(`MCP HTTP server ${this.config.name}: missing url`);
			}
			const parsed = new URL(this.config.url);
			const transport = parsed.protocol === 'https:' ? https : http;
			const raw = JSON.stringify(payload);
			const res = await new Promise<JsonRpcResponse>((resolve, reject) => {
				const req = transport.request(
					parsed,
					{
						method: 'POST',
						headers: {
							'Content-Type': 'application/json',
							'Content-Length': Buffer.byteLength(raw),
							...(this.config.headers ?? {}),
						},
					},
					(r) => {
						let body = '';
						r.on('data', (c) => (body += c.toString()));
						r.on('end', () => {
							try {
								resolve(JSON.parse(body) as JsonRpcResponse);
							} catch (e) {
								reject(e);
							}
						});
					},
				);
				req.on('error', reject);
				req.setTimeout(10000, () => req.destroy(new Error('MCP HTTP request timed out')));
				req.write(raw);
				req.end();
			});
			if (res.error) {
				throw new Error(res.error.message);
			}
			return res.result as T;
		}

		if (!this.child) {
			throw new Error(`MCP server ${this.config.name} not connected`);
		}
		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`MCP request ${method} timed out`));
			}, 10000);
			this.pending.set(id, {
				resolve: (v) => {
					clearTimeout(timer);
					resolve(v as T);
				},
				reject: (e) => {
					clearTimeout(timer);
					reject(e);
				},
			});
			this.child!.stdin.write(JSON.stringify(payload) + '\n');
		});
	}

	async listTools(): Promise<RemoteMcpTool[]> {
		await this.connect();
		const res = await this.request<{ tools?: RemoteMcpTool[] }>('tools/list', {});
		return res.tools ?? [];
	}

	async callTool(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
		await this.connect();
		return this.request('tools/call', { name, arguments: args });
	}

	close(): void {
		if (this.child) {
			try {
				this.child.stdin.end();
				this.child.kill();
			} catch {
				/* ignore */
			}
			this.child = null;
		}
		this.initialized = false;
	}
}
