// Model Context Protocol (MCP) client adapter powered by `@earendil-works/pi-mcp`.
// Supports both:
// 1. Local separate-process stdio servers (cross-spawn, process-group cleanup, minimal env allowlist, stderr capture).
// 2. Remote Streamable HTTP servers (JSON & streaming SSE with Last-Event-ID resume, Mcp-Session-Id, Bearer auth, 401 refresh).
import type { ChildProcess } from 'node:child_process';
import {
  McpAuthRequiredError,
  McpClient as PiMcpClient,
  McpError as PiMcpError,
  PipeTransport,
  StdioTransport,
  StreamableHttpTransport,
  isMcpInputSchemaDeclarable,
  normalizeMcpInputSchema,
  type AuthProvider,
  type CallToolResult,
  type McpTransport,
  type Tool,
} from '@earendil-works/pi-mcp';
import { shellEnvironment } from '../platform/process.ts';
import { redact } from '../shared/redact.ts';
import type { McpToolAnnotations } from './effects.ts';

export { isMcpInputSchemaDeclarable, normalizeMcpInputSchema };
export const MCP_PROTOCOL_VERSION = '2025-06-18';
const DEFAULT_TIMEOUT_MS = 30_000;
const STDERR_SNIPPET_CHARS = 280;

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
  /** Open the unsolicited server-to-client GET SSE stream after initialize. Defaults to false. */
  openGetStream?: boolean;
  fetch?: FetchLike;
}

export type McpClientOptions = StdioMcpOptions | HttpMcpOptions;

function toStringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string') out[key] = value;
  }
  return out;
}

function createSpawnPipeTransport(
  opts: StdioMcpOptions,
  env: Record<string, string>,
): PipeTransport {
  const spawnFn = opts.spawn!;
  return new PipeTransport({
    open: async (handlers) => {
      const child = spawnFn(opts.command, opts.args ?? [], {
        env,
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
      });
      child.stdout?.on('data', (chunk: Buffer | string) => {
        handlers.onStdout(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      });
      child.stderr?.on('data', (chunk: Buffer | string) => {
        handlers.onStderr(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      });
      await new Promise<void>((resolve, reject) => {
        const onSpawn = () => {
          child.off('error', onError);
          resolve();
        };
        const onError = (err: Error) => {
          child.off('spawn', onSpawn);
          reject(err);
        };
        child.once('spawn', onSpawn);
        child.once('error', onError);
      });
      const exited = new Promise<void>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', () => resolve());
      });
      return {
        write(data) {
          child.stdin?.write(data);
        },
        closeStdin() {
          try {
            child.stdin?.end();
          } catch {
            // ignore
          }
        },
        close() {
          try {
            child.kill('SIGTERM');
          } catch {
            // ignore
          }
        },
        exited,
      };
    },
  });
}

function adaptTool(tool: Tool): McpToolDef {
  return {
    name: tool.name,
    ...(tool.description !== undefined ? { description: tool.description } : {}),
    inputSchema: normalizeMcpInputSchema(tool.inputSchema),
    ...(tool.annotations ? { annotations: tool.annotations as McpToolAnnotations } : {}),
  };
}

function adaptCallResult(result: CallToolResult): McpCallResult {
  return {
    content: (result.content ?? []) as unknown as McpContentItem[],
    ...(result.structuredContent !== undefined
      ? { structuredContent: result.structuredContent }
      : {}),
    ...(result.isError !== undefined ? { isError: result.isError } : {}),
  };
}

function stderrSnippet(stderr: string | undefined): string | undefined {
  if (!stderr) return undefined;
  const trimmed = stderr.trim();
  if (!trimmed) return undefined;
  return trimmed.length > STDERR_SNIPPET_CHARS
    ? `…${trimmed.slice(-STDERR_SNIPPET_CHARS)}`
    : trimmed;
}

export class McpClient {
  private readonly options: McpClientOptions;
  private readonly inner: PiMcpClient;
  private transport?: McpTransport;
  private stdioLike?: StdioTransport | PipeTransport;
  private closed = false;

  constructor(options: McpClientOptions) {
    this.options = options;
    this.inner = new PiMcpClient({
      name: 'quokka',
      version: '0.1.0',
      requestTimeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    });
    // Log unexpected transport errors without crashing the daemon.
    this.inner.onError((err) => {
      if (this.closed) return;
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[mcp:${options.transport}] transport error: ${redact(msg)}`);
    });
  }

  /** Subscribe to server-pushed `notifications/tools/list_changed` events. */
  onToolsChanged(listener: () => void): () => void {
    return this.inner.onNotification('notifications/tools/list_changed', () => listener());
  }

  /** Subscribe to connection close (including unexpected stdio process exit). */
  onClose(listener: () => void): () => void {
    return this.inner.onClose(listener);
  }

  /** Latest captured stderr tail for stdio servers, if any. */
  stderrTail(): string | undefined {
    return stderrSnippet(this.stdioLike?.stderr);
  }

  private wrapError(err: unknown): Error {
    if (err instanceof McpAuthError || err instanceof McpError) return err;
    if (err instanceof McpAuthRequiredError) {
      return new McpAuthError(err.message, err.wwwAuthenticate ?? undefined);
    }
    const base = err instanceof Error ? err.message : String(err);
    const tail = this.stderrTail();
    const message = tail && !base.includes(tail) ? `${base} (${tail})` : base;
    const code = err instanceof PiMcpError ? err.code : undefined;
    return new McpError(message, code, err instanceof Error ? { cause: err } : undefined);
  }

  async connect(): Promise<McpServerInfo> {
    if (this.closed) throw new McpError('MCP client is closed');
    if (this.options.transport === 'stdio') {
      const env = toStringEnv({
        ...shellEnvironment(),
        ...(this.options.env ?? {}),
      });
      const transport = this.options.spawn
        ? createSpawnPipeTransport(this.options, env)
        : new StdioTransport({
            command: this.options.command,
            ...(this.options.args ? { args: this.options.args } : {}),
            ...(this.options.cwd ? { cwd: this.options.cwd } : {}),
            env,
            inheritEnv: false,
          });
      this.transport = transport;
      this.stdioLike = transport;
    } else {
      const httpOpts = this.options;
      const authProvider: AuthProvider | undefined =
        httpOpts.getToken || httpOpts.refreshToken
          ? {
              token: async () => httpOpts.getToken?.(),
              ...(httpOpts.refreshToken
                ? {
                    onUnauthorized: async (ctx) => {
                      const refreshed = await httpOpts.refreshToken?.();
                      if (!refreshed) {
                        throw new McpAuthError(
                          'Unauthorized',
                          ctx.response.headers.get('www-authenticate') ?? undefined,
                        );
                      }
                    },
                  }
                : {}),
            }
          : undefined;
      this.transport = new StreamableHttpTransport({
        url: httpOpts.url,
        ...(httpOpts.headers ? { headers: httpOpts.headers } : {}),
        ...(httpOpts.fetch ? { fetch: httpOpts.fetch } : {}),
        ...(authProvider ? { authProvider } : {}),
        openGetStream: httpOpts.openGetStream ?? false,
      });
    }

    try {
      const result = await this.inner.connect(this.transport);
      return result.serverInfo ?? {};
    } catch (err) {
      throw this.wrapError(err);
    }
  }

  async listTools(): Promise<McpToolDef[]> {
    try {
      const tools = await this.inner.listTools();
      return tools.map(adaptTool);
    } catch (err) {
      throw this.wrapError(err);
    }
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<McpCallResult> {
    try {
      const result = await this.inner.callTool(name, args);
      return adaptCallResult(result);
    } catch (err) {
      throw this.wrapError(err);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.inner.close().catch(() => {});
  }
}
