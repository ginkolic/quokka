// Minimal, dependency-free Model Context Protocol (MCP) JSON-RPC 2.0 client supporting both:
// 1. Local separate-process stdio servers (with minimal env allowlist and optional sandbox wrap).
// 2. Remote Streamable HTTP servers (JSON and SSE responses, Mcp-Session-Id, Bearer auth, 401 refresh).
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { shellEnvironment } from '../platform/process.ts';
import type { McpToolAnnotations } from './effects.ts';

export const MCP_PROTOCOL_VERSION = '2025-06-18';
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TOOL_PAGES = 20;

export interface McpToolDef {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: McpToolAnnotations;
}

export interface McpContentItem {
  type: string;
  text?: string;
  mimeType?: string;
  data?: string;
  [key: string]: unknown;
}

export interface McpCallResult {
  content: McpContentItem[];
  structuredContent?: unknown;
  isError?: boolean;
}

export interface McpServerInfo {
  name?: string;
  version?: string;
}

export class McpError extends Error {
  readonly code?: number;
  constructor(message: string, code?: number, options?: ErrorOptions) {
    super(message, options);
    this.name = 'McpError';
    if (code !== undefined) this.code = code;
  }
}

export class McpAuthError extends McpError {
  readonly wwwAuthenticate?: string;
  constructor(message: string, wwwAuthenticate?: string) {
    super(message, 401);
    this.name = 'McpAuthError';
    if (wwwAuthenticate !== undefined) this.wwwAuthenticate = wwwAuthenticate;
  }
}

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export type SpawnLike = (
  command: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; cwd?: string },
) => ChildProcess;

export interface StdioMcpOptions {
  transport: 'stdio';
  command: string;
  args?: string[];
  /** Only declared environment variables are added on top of the minimal shell allowlist. */
  env?: Record<string, string>;
  cwd?: string;
  timeoutMs?: number;
  /** Replaces child_process.spawn, for sandbox wrapping or tests. */
  spawn?: SpawnLike;
}

export interface HttpMcpOptions {
  transport: 'http';
  url: string;
  /** Returns the current bearer token, if any. */
  getToken?: () => string | undefined | Promise<string | undefined>;
  /** Called once on HTTP 401 to refresh an expired OAuth token; returns the new token if refreshed. */
  refreshToken?: () => Promise<string | undefined>;
  headers?: Record<string, string>;
  timeoutMs?: number;
  fetch?: FetchLike;
}

export type McpClientOptions = StdioMcpOptions | HttpMcpOptions;

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: number;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

/** Parse the JSON-RPC response matching `id` (or the first response) out of an SSE stream body. */
export function parseSseJsonRpc(body: string, id: number): JsonRpcResponse | undefined {
  let fallback: JsonRpcResponse | undefined;
  const events = body.split(/\r?\n\r?\n/);
  for (const event of events) {
    const dataLines: string[] = [];
    for (const line of event.split(/\r?\n/)) {
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    const payload = dataLines.join('\n').trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      const parsed = JSON.parse(payload) as JsonRpcResponse;
      if (parsed && typeof parsed === 'object' && ('result' in parsed || 'error' in parsed)) {
        if (parsed.id === id) return parsed;
        fallback ??= parsed;
      }
    } catch {
      // Ignore non-JSON SSE comments or keepalive frames.
    }
  }
  return fallback;
}

export class McpClient {
  private readonly options: McpClientOptions;
  private nextId = 1;
  private closed = false;
  private serverInfo: McpServerInfo | undefined;

  // HTTP state
  private sessionId: string | undefined;

  // Stdio state
  private child: ChildProcess | undefined;
  private stdoutBuf = '';
  private readonly pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
  >();

  constructor(options: McpClientOptions) {
    this.options = options;
  }

  info(): McpServerInfo | undefined {
    return this.serverInfo;
  }

  /** Perform the MCP initialize handshake and send notifications/initialized. */
  async connect(): Promise<McpServerInfo> {
    if (this.closed) throw new McpError('MCP client is closed');
    if (this.options.transport === 'stdio' && !this.child) {
      this.startStdio(this.options);
    }
    const result = (await this.request('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'quokka', version: '0.1.0' },
    })) as { serverInfo?: McpServerInfo } | undefined;
    this.serverInfo = result?.serverInfo ?? {};
    await this.notify('notifications/initialized');
    return this.serverInfo;
  }

  /** List all tools exposed by the server, following cursor pagination. */
  async listTools(): Promise<McpToolDef[]> {
    const all: McpToolDef[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_TOOL_PAGES; page++) {
      const result = (await this.request('tools/list', cursor ? { cursor } : {})) as
        { tools?: unknown[]; nextCursor?: string } | undefined;
      for (const raw of result?.tools ?? []) {
        if (!raw || typeof raw !== 'object') continue;
        const entry = raw as Record<string, unknown>;
        if (typeof entry['name'] !== 'string' || !entry['name']) continue;
        const inputSchema =
          entry['inputSchema'] && typeof entry['inputSchema'] === 'object'
            ? (entry['inputSchema'] as Record<string, unknown>)
            : { type: 'object', properties: {} };
        const annotations =
          entry['annotations'] && typeof entry['annotations'] === 'object'
            ? (entry['annotations'] as McpToolAnnotations)
            : undefined;
        all.push({
          name: entry['name'],
          ...(typeof entry['description'] === 'string'
            ? { description: entry['description'] }
            : {}),
          inputSchema,
          ...(annotations ? { annotations } : {}),
        });
      }
      if (!result?.nextCursor) break;
      cursor = result.nextCursor;
    }
    return all;
  }

  /** Invoke a tool by name with JSON arguments. */
  async callTool(name: string, args: Record<string, unknown>): Promise<McpCallResult> {
    const result = (await this.request('tools/call', {
      name,
      arguments: args,
    })) as McpCallResult | undefined;
    return {
      content: Array.isArray(result?.content) ? result.content : [],
      ...(result?.structuredContent !== undefined
        ? { structuredContent: result.structuredContent }
        : {}),
      ...(result?.isError ? { isError: true } : {}),
    };
  }

  /** Close the transport cleanly. Safe to call multiple times. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const [, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      waiter.reject(new McpError('MCP client closed'));
    }
    this.pending.clear();

    if (this.options.transport === 'stdio') {
      const child = this.child;
      this.child = undefined;
      if (child && !child.killed) {
        try {
          child.stdin?.end();
        } catch {
          // ignore
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore
            }
            resolve();
          }, 1500);
          child.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
          try {
            child.kill('SIGTERM');
          } catch {
            clearTimeout(timer);
            resolve();
          }
        });
      }
      return;
    }

    if (this.sessionId) {
      const sessionId = this.sessionId;
      this.sessionId = undefined;
      try {
        const fetchImpl = this.options.fetch ?? globalThis.fetch;
        const token = await this.options.getToken?.();
        await fetchImpl(this.options.url, {
          method: 'DELETE',
          headers: {
            'Mcp-Session-Id': sessionId,
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          signal: AbortSignal.timeout(3000),
        });
      } catch {
        // Best-effort session teardown.
      }
    }
  }

  private async request(method: string, params?: Record<string, unknown>): Promise<unknown> {
    if (this.closed) throw new McpError('MCP client is closed');
    const id = this.nextId++;
    const payload: JsonRpcRequest = {
      jsonrpc: '2.0',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };
    if (this.options.transport === 'stdio') {
      return this.sendStdio(id, payload);
    }
    return this.sendHttp(this.options, id, payload, false);
  }

  private async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    if (this.closed) return;
    const payload: JsonRpcRequest = {
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    };
    if (this.options.transport === 'stdio') {
      this.child?.stdin?.write(`${JSON.stringify(payload)}\n`);
      return;
    }
    await this.sendHttp(this.options, undefined, payload, false).catch(() => {});
  }

  private startStdio(opts: StdioMcpOptions): void {
    const env: NodeJS.ProcessEnv = {
      ...shellEnvironment(),
      ...(opts.env ?? {}),
    };
    const spawnFn: SpawnLike =
      opts.spawn ??
      ((command, args, spawnOpts) =>
        nodeSpawn(command, args, {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          env: spawnOpts.env,
          ...(spawnOpts.cwd ? { cwd: spawnOpts.cwd } : {}),
        }));
    const child = spawnFn(opts.command, opts.args ?? [], {
      env,
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
    });
    this.child = child;
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      this.stdoutBuf += chunk;
      let idx: number;
      while ((idx = this.stdoutBuf.indexOf('\n')) !== -1) {
        const line = this.stdoutBuf.slice(0, idx).trim();
        this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line) as JsonRpcResponse;
          if (typeof msg.id === 'number') {
            const waiter = this.pending.get(msg.id);
            if (!waiter) continue;
            this.pending.delete(msg.id);
            clearTimeout(waiter.timer);
            if (msg.error) {
              waiter.reject(new McpError(msg.error.message ?? 'MCP error', msg.error.code));
            } else {
              waiter.resolve(msg.result);
            }
          }
        } catch {
          // Ignore non-JSON log lines printed to stdout.
        }
      }
    });
    const failAll = (reason: string) => {
      for (const [, waiter] of this.pending) {
        clearTimeout(waiter.timer);
        waiter.reject(new McpError(reason));
      }
      this.pending.clear();
      this.child = undefined;
    };
    child.on('error', (err) => failAll(err.message));
    child.on('exit', (code, signal) =>
      failAll(`MCP server exited (${code ?? signal ?? 'unknown'})`),
    );
  }

  private sendStdio(id: number, payload: JsonRpcRequest): Promise<unknown> {
    if (!this.child?.stdin) return Promise.reject(new McpError('MCP stdio process is not running'));
    const timeoutMs = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new McpError(`MCP request timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.child!.stdin!.write(`${JSON.stringify(payload)}\n`);
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new McpError((err as Error).message, undefined, { cause: err }));
      }
    });
  }

  private async sendHttp(
    opts: HttpMcpOptions,
    id: number | undefined,
    payload: JsonRpcRequest,
    retried: boolean,
  ): Promise<unknown> {
    const fetchImpl = opts.fetch ?? globalThis.fetch;
    const token = await opts.getToken?.();
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': MCP_PROTOCOL_VERSION,
      ...(opts.headers ?? {}),
      ...(this.sessionId ? { 'Mcp-Session-Id': this.sessionId } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const response = await fetchImpl(opts.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });

    const returnedSession = response.headers.get('mcp-session-id');
    if (returnedSession) this.sessionId = returnedSession;

    if (response.status === 401) {
      const wwwAuth = response.headers.get('www-authenticate') ?? undefined;
      if (!retried && opts.refreshToken) {
        const refreshed = await opts.refreshToken();
        if (refreshed) return this.sendHttp(opts, id, payload, true);
      }
      throw new McpAuthError('Unauthorized', wwwAuth);
    }

    if (response.status === 202 || response.status === 204 || id === undefined) {
      return undefined;
    }

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new McpError(
        `HTTP ${response.status}${text ? `: ${text.slice(0, 200)}` : ''}`,
        response.status,
      );
    }

    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    let rpc: JsonRpcResponse | undefined;
    if (contentType.includes('text/event-stream')) {
      const body = await response.text();
      rpc = parseSseJsonRpc(body, id);
    } else {
      rpc = (await response.json()) as JsonRpcResponse;
    }
    if (!rpc) throw new McpError('Empty MCP response');
    if (rpc.error) {
      throw new McpError(rpc.error.message ?? 'MCP error', rpc.error.code);
    }
    return rpc.result;
  }
}
